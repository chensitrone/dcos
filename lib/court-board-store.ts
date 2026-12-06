import "server-only"

import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

import { validateTransition } from "@/lib/court-board-state"
import { withFileLock } from "@/lib/mcp-bridge/governance"
import type { Comment, CourtBoardItem, CourtBoardStatus } from "@/lib/types"

function resolveDefaultBoardPath(): string {
  const configured = process.env.DCOS_BOARD_PATH?.trim()
  return configured ? path.resolve(configured) : path.join(process.cwd(), "data", "court_board.json")
}

function resolveDefaultBackupDir(boardPath: string): string {
  return path.join(path.dirname(boardPath), "backups")
}

const BACKUP_KEEP = 10

type CourtBoardMutation<T> = {
  next?: CourtBoardItem[]
  result: T
}

export class CourtBoardStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "CourtBoardStoreError"
  }
}

export type CourtBoardStore = {
  read(): Promise<CourtBoardItem[]>
  update<T>(
    mutate: (items: CourtBoardItem[]) => CourtBoardMutation<T> | Promise<CourtBoardMutation<T>>,
  ): Promise<T>
  appendReviewVerdictAndTransition(input: {
    taskId: string
    comment: Comment
    nextStatus: CourtBoardStatus
    idempotencyKey?: string
  }): Promise<{ item: CourtBoardItem; items: CourtBoardItem[]; reused: boolean }>
}

let transactionQueue: Promise<void> = Promise.resolve()

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const result = transactionQueue.then(work, work)
  transactionQueue = result.then(() => undefined, () => undefined)
  return result
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function parseItems(value: unknown): CourtBoardItem[] {
  if (!Array.isArray(value)) throw new CourtBoardStoreError("议事厅数据必须是数组。")
  return structuredClone(value as CourtBoardItem[])
}

async function readItems(filePath: string): Promise<CourtBoardItem[]> {
  try {
    return parseItems(JSON.parse(await fs.readFile(filePath, "utf8")) as unknown)
  } catch (cause) {
    if (errorCode(cause) === "ENOENT") return []
    if (cause instanceof CourtBoardStoreError) throw cause
    throw new CourtBoardStoreError("议事厅数据损坏或无法读取。", { cause })
  }
}

export function createCourtBoardStore(options?: {
  filePath?: string
  backupDir?: string
  backupKeep?: number
}): CourtBoardStore {
  const explicitFilePath = options?.filePath
  const explicitBackupDir = options?.backupDir
  const getFilePath = () => explicitFilePath ?? resolveDefaultBoardPath()
  const getBackupDir = (targetFilePath: string) => explicitBackupDir ?? resolveDefaultBackupDir(targetFilePath)
  const backupKeep = options?.backupKeep ?? BACKUP_KEEP
  if (!Number.isInteger(backupKeep) || backupKeep < 1) {
    throw new CourtBoardStoreError("backupKeep 必须是正整数。")
  }

  async function rotateBackup(filePath: string, backupDir: string): Promise<void> {
    try {
      await fs.access(filePath)
      await fs.mkdir(backupDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, "-")
      const backupName = `court_board-${stamp}-${randomUUID()}.json`
      await fs.copyFile(filePath, path.join(backupDir, backupName))
      const entries = (await fs.readdir(backupDir))
        .filter((name) => name.startsWith("court_board-") && name.endsWith(".json"))
        .sort()
      for (const stale of entries.slice(0, Math.max(0, entries.length - backupKeep))) {
        await fs.unlink(path.join(backupDir, stale))
      }
    } catch {
      // Backup remains best-effort; the atomic primary write is the authority.
    }
  }

  async function atomicWrite(filePath: string, items: CourtBoardItem[]): Promise<void> {
    const backupDir = getBackupDir(filePath)
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await rotateBackup(filePath, backupDir)
    const temporaryPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`)
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(items, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
      await fs.rename(temporaryPath, filePath)
    } finally {
      await fs.unlink(temporaryPath).catch(() => undefined)
    }
  }

  const store: CourtBoardStore = {
    async read() {
      return structuredClone(await readItems(getFilePath()))
    },

    async update<T>(mutate: (items: CourtBoardItem[]) => CourtBoardMutation<T> | Promise<CourtBoardMutation<T>>): Promise<T> {
      const filePath = getFilePath()
      return enqueue(() =>
        withFileLock(filePath, async () => {
          try {
            const current = await readItems(filePath)
            const mutation = await mutate(structuredClone(current))
            if (mutation.next) {
              const next = parseItems(mutation.next)
              await atomicWrite(filePath, next)
            }
            return mutation.result
          } catch (cause) {
            if (cause instanceof CourtBoardStoreError) throw cause
            throw new CourtBoardStoreError("议事厅事务执行失败。", { cause })
          }
        }),
      )
    },

    async appendReviewVerdictAndTransition({ taskId, comment, nextStatus, idempotencyKey }) {
      return store.update<{ item: CourtBoardItem; items: CourtBoardItem[]; reused: boolean }>((items) => {
        const index = items.findIndex((item) => item.id === taskId)
        if (index < 0) throw new CourtBoardStoreError("未找到对应议事厅任务。")
        const current = items[index]
        const idempotencyMarker = idempotencyKey ? `幂等键：${idempotencyKey}` : null
        if (idempotencyMarker) {
          const existing = (current.comments ?? []).find((entry) =>
            entry.type === "审核" && entry.body.split(/\r?\n/).includes(idempotencyMarker))
          if (existing) {
            if (existing.verdict === comment.verdict) {
              return { result: { item: current, items, reused: true } }
            }
            throw new CourtBoardStoreError("同一 taskId + headCommit 已存在相反审核结论。")
          }
          if (!comment.body.split(/\r?\n/).includes(idempotencyMarker)) {
            throw new CourtBoardStoreError("终审评论缺少与事务一致的幂等键。")
          }
        }
        if (!current || current.status !== "review_pending") {
          throw new CourtBoardStoreError("只有 review_pending 工单可以写入终审结论。")
        }
        if (comment.type !== "审核" || !comment.verdict) {
          throw new CourtBoardStoreError("终审事务必须包含结构化审核 verdict。")
        }

        const expectedStatus: Record<NonNullable<Comment["verdict"]>, CourtBoardStatus> = {
          通过: "done",
          打回: "review_pending",
          升级: "needs_human",
        }
        if (expectedStatus[comment.verdict] !== nextStatus) {
          throw new CourtBoardStoreError("审核 verdict 与目标状态不匹配。")
        }

        const comments = [...(current.comments ?? []), structuredClone(comment)]
        const transitionError = validateTransition(current.status, nextStatus, comments)
        if (transitionError) throw new CourtBoardStoreError(transitionError)
        const item = { ...current, status: nextStatus, comments, updatedAt: comment.ts }
        const nextItems = items.map((candidate, candidateIndex) => candidateIndex === index ? item : candidate)
        return { next: nextItems, result: { item, items: nextItems, reused: false } }
      })
    },
  }

  return store
}

export const courtBoardStore = createCourtBoardStore()

export function readCourtBoardItems(): Promise<CourtBoardItem[]> {
  return courtBoardStore.read()
}

export function writeCourtBoardItems(items: CourtBoardItem[]): Promise<void> {
  return courtBoardStore.update(() => ({ next: items, result: undefined }))
}
