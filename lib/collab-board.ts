import { execFile as execFileCallback } from "node:child_process"
import { existsSync, promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

import { listRegisteredAgents } from "@/lib/agent-hub"
import type { AgentHarnessMode, RegisteredAgent } from "@/lib/agent-hub-config"
import { buildThinContextIndex, formatThinContextIndexMarkdown } from "@/lib/context-index"
import { getUnresolvedBlockers, isReadyToClaim, toIsoSecondsBeijing } from "@/lib/court-board"
import type { ReworkMeterReading } from "@/lib/review/rework-meter"
import { hasApprovedReview, validateTransition } from "@/lib/court-board-state"
import type { CourtBoardStore } from "@/lib/court-board-store"
import { readBoardItems } from "@/lib/mcp-bridge/bridge"
import {
  computeTaskResourceHash,
  readBridgeHolds,
  resolveHoldsPath,
  type BridgeHoldRecord,
} from "@/lib/mcp-bridge/governance"
import type { Comment, CourtBoardItem, CourtBoardStatus } from "@/lib/types"

const execFileAsync = promisify(execFileCallback)

const MAX_DIFF_FILES = 20
const MAX_LINES_PER_FILE = 120
const MAX_TOTAL_DIFF_CHARS = 24_000

export type CodexEngineStatus = {
  available: boolean
  resolvedPath: string | null
  source: "env" | "path" | "windows_fallback" | "missing"
}

export type MemoryInboxDraftSummary = {
  fileName: string
  title: string
  source?: string
  suggestedApprovedFile?: string
  authorRole?: string
  authorId?: string
  date?: string
  preview: string
  byteLength: number
  modifiedAt: string
}

export type CollabBoardSnapshot = {
  generatedAt: string
  codexEngine: CodexEngineStatus
  agents: RegisteredAgent[]
  taskHashes: Record<string, string>
  inbox: {
    humanSignoffItems: CourtBoardItem[]
    memoryDrafts: MemoryInboxDraftSummary[]
    bridgeHolds: BridgeHoldRecord[]
    totalCount: number
  }
  terminals: {
    gemini: {
      readyCount: number
    }
    antigravity: {
      activeCount: number
      latestClaimedAt: string | null
    }
    codex: {
      pendingCount: number
      reviewedCount: number
      engine: CodexEngineStatus
    }
    hermes: {
      inboxCount: number
      status: "attention" | "idle"
    }
  }
  columns: {
    ready: CourtBoardItem[]
    inProgress: CourtBoardItem[]
    reviewAndSignoff: CourtBoardItem[]
    done: CourtBoardItem[]
  }
  blockedCount: number
  allTasks: Array<{
    id: string
    title: string
    status: CourtBoardStatus
    projectId: string
    claimedBy?: string
  }>
}

export type ReadOnlyDiffFile = {
  path: string
  patch: string
  truncated: boolean
  lineCount: number
}

export type ReadOnlyGitDiffResult = {
  baseRef: string
  stat: string
  statusShort: string
  files: ReadOnlyDiffFile[]
  truncatedFilesCount: number
  totalFilesCount: number
  empty: boolean
}

export class HumanSignoffError extends Error {
  readonly status: number
  readonly code: string

  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = "HumanSignoffError"
    this.code = code
    this.status = status
  }
}

/**
 * Reuses the exact same resolution order as scripts/run-codex-review.mjs resolveCodexBin()
 * without spawning any child process.
 */
export function detectCodexEngineStatus(): CodexEngineStatus {
  const envBin = process.env.DCOS_CODEX_BIN?.trim()
  if (envBin) {
    if (existsSync(envBin)) {
      return { available: true, resolvedPath: envBin, source: "env" }
    }
    return { available: false, resolvedPath: envBin, source: "missing" }
  }

  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean)
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `codex${ext}`)
      if (existsSync(candidate)) {
        return { available: true, resolvedPath: candidate, source: "path" }
      }
    }
  }

  if (process.platform === "win32") {
    const fallback = path.join(os.homedir(), ".codex", ".sandbox-bin", "codex.exe")
    if (existsSync(fallback)) {
      return { available: true, resolvedPath: fallback, source: "windows_fallback" }
    }
  }

  return { available: false, resolvedPath: null, source: "missing" }
}

function parseFrontmatter(markdown: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(markdown)
  if (!match) return { meta: {}, body: markdown }
  const meta: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const sep = line.indexOf(":")
    if (sep <= 0) continue
    const key = line.slice(0, sep).trim()
    const rawVal = line.slice(sep + 1).trim()
    meta[key] = rawVal.replace(/^["']|["']$/g, "")
  }
  return { meta, body: match[2] }
}

export async function readMemoryInboxDrafts(inboxDir?: string): Promise<MemoryInboxDraftSummary[]> {
  const resolvedDir = path.resolve(
    inboxDir ?? process.env.DCOS_MEMORY_INBOX_DIR ?? path.join(process.cwd(), "memory", "inbox"),
  )

  let entries
  try {
    entries = await fs.readdir(resolvedDir, { withFileTypes: true })
  } catch {
    return []
  }

  const mdFiles = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, "zh-CN"))

  const drafts: MemoryInboxDraftSummary[] = []
  for (const fileName of mdFiles) {
    const fullPath = path.join(resolvedDir, fileName)
    try {
      const [content, stat] = await Promise.all([fs.readFile(fullPath, "utf8"), fs.stat(fullPath)])
      const { meta, body } = parseFrontmatter(content)
      const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      const heading = lines.find((l) => /^#\s+/.test(l))
      const title = heading ? heading.replace(/^#\s+/, "").trim() : fileName.replace(/\.md$/i, "")
      const bodyWithoutHeading = lines.filter((l) => l !== heading).join(" ")
      const preview =
        bodyWithoutHeading.length > 160 ? `${bodyWithoutHeading.slice(0, 159)}…` : bodyWithoutHeading || "（无正文预览）"

      drafts.push({
        fileName,
        title,
        source: meta["来源"],
        suggestedApprovedFile: meta["建议归入"],
        authorRole: meta["写入角色"],
        authorId: meta["写入者"],
        date: meta["生成日期"],
        preview,
        byteLength: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      })
    } catch {
      // Skip unreadable draft without mutating filesystem.
    }
  }

  return drafts
}

export function buildDispatchPackPrompt(
  item: Pick<CourtBoardItem, "id" | "projectId" | "title" | "body" | "nextAction" | "comments">,
  options?: {
    harnessMode?: AgentHarnessMode
    meter?: ReworkMeterReading
    boardFile?: string
  },
): string {
  if (options?.harnessMode === "thin") {
    const index = buildThinContextIndex({
      taskId: item.id,
      projectId: item.projectId,
      boardFile: options.boardFile,
      commentsCount: item.comments?.length ?? 0,
      body: item.body,
    })
    return [
      "DCOS_TASK_CONTEXT_V1",
      `taskId: ${item.id}`,
      `projectId: ${item.projectId}`,
      `title: ${item.title}`,
      "harnessMode: thin",
      "",
      formatThinContextIndexMarkdown(index, options.meter),
      "",
      "出入口门禁：先调用 dcos_claim_task（role=executor）领单，按需读取工单与红线文件；完成实跑验证后仅提交交审，严禁自审或自动标为 DONE。",
      ...(item.nextAction ? ["", `下一步提示：${item.nextAction}`] : []),
    ].join("\n")
  }

  return [
    "DCOS_TASK_CONTEXT_V1",
    `taskId: ${item.id}`,
    `projectId: ${item.projectId}`,
    `title: ${item.title}`,
    "",
    "请先通过 dcos_claim_task（role=executor）领取任务，严格在任务范围内完成实现与验证后提交交审；严禁自我审查通过或自动标为 DONE。",
    "",
    "验收标准：",
    item.body || "(请参考工单说明)",
    ...(item.nextAction ? ["", `下一步提示：${item.nextAction}`] : []),
  ].join("\n")
}

export async function buildCollabBoardSnapshot(options?: {
  boardPath?: string
  memoryInboxDir?: string
  holdsPath?: string
  agentsPath?: string
  now?: () => Date
}): Promise<CollabBoardSnapshot> {
  const boardPath = path.resolve(
    options?.boardPath ?? process.env.DCOS_BOARD_PATH ?? path.join(process.cwd(), "data", "court_board.json"),
  )
  const holdsPath = resolveHoldsPath(boardPath, options?.holdsPath)
  const agentsPath = options?.agentsPath ?? path.join(path.dirname(boardPath), "agents.json")
  const now = options?.now ?? (() => new Date())
  const [items, memoryDrafts, allHolds, agents] = await Promise.all([
    readBoardItems(boardPath),
    readMemoryInboxDrafts(options?.memoryInboxDir),
    readBridgeHolds(holdsPath).catch(() => []),
    listRegisteredAgents({ agentsPath }).catch(() => []),
  ])
  const taskHashes: Record<string, string> = Object.fromEntries(
    items.map((item) => [item.id, computeTaskResourceHash(item)]),
  )
  const bridgeHolds = allHolds.filter((hold) => hold.status === "pending_human")
  const codexEngine = detectCodexEngineStatus()

  const ready = items
    .filter((item) => isReadyToClaim(item, items) && !item.claimedBy)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const inProgress = items
    .filter((item) => item.status === "in_progress")
    .sort((a, b) => (b.claimedAt ?? b.updatedAt).localeCompare(a.claimedAt ?? a.updatedAt))

  const reviewAndSignoff = items
    .filter((item) => item.status === "review_pending" || item.status === "needs_human")
    .sort((a, b) => {
      const aHuman = a.status === "needs_human" || a.lastReview?.requiresHumanConfirmation ? 1 : 0
      const bHuman = b.status === "needs_human" || b.lastReview?.requiresHumanConfirmation ? 1 : 0
      if (aHuman !== bHuman) return bHuman - aHuman
      return b.updatedAt.localeCompare(a.updatedAt)
    })

  const done = items
    .filter((item) => item.status === "done")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const blockedCount = items.filter(
    (item) => item.status === "blocked" || (item.status === "open" && getUnresolvedBlockers(item, items).length > 0),
  ).length

  const humanSignoffItems = reviewAndSignoff.filter(
    (item) => item.status === "needs_human" || item.lastReview?.requiresHumanConfirmation === true,
  )

  const claimedActive = inProgress.filter((item) => Boolean(item.claimedBy))
  const latestClaimedAt =
    claimedActive
      .map((item) => item.claimedAt ?? item.updatedAt)
      .sort((a, b) => b.localeCompare(a))[0] ?? null

  const reviewedCount = items.filter((item) => Boolean(item.lastReview)).length
  const pendingReviewCount = items.filter((item) => item.status === "review_pending").length

  return {
    generatedAt: now().toISOString(),
    codexEngine,
    agents,
    taskHashes,
    inbox: {
      humanSignoffItems,
      memoryDrafts,
      bridgeHolds,
      totalCount: humanSignoffItems.length + memoryDrafts.length + bridgeHolds.length,
    },
    terminals: {
      gemini: {
        readyCount: ready.length,
      },
      antigravity: {
        activeCount: claimedActive.length,
        latestClaimedAt,
      },
      codex: {
        pendingCount: pendingReviewCount,
        reviewedCount,
        engine: codexEngine,
      },
      hermes: {
        inboxCount: memoryDrafts.length,
        status: memoryDrafts.length > 0 ? "attention" : "idle",
      },
    },
    columns: {
      ready,
      inProgress,
      reviewAndSignoff,
      done,
    },
    blockedCount,
    allTasks: items.map((item) => ({
      id: item.id,
      title: item.title,
      status: item.status,
      projectId: item.projectId,
      claimedBy: item.claimedBy,
    })),
  }
}

export async function collectReadOnlyTaskDiff(options?: {
  cwd?: string
  baseRef?: string
}): Promise<ReadOnlyGitDiffResult> {
  const cwd = path.resolve(options?.cwd ?? process.env.DCOS_REPO_ROOT ?? process.cwd())
  const requestedBase = (options?.baseRef || "master").trim()
  if (!/^[A-Za-z0-9._/~^-]{1,80}$/.test(requestedBase)) {
    throw new Error("非法 baseRef 格式。")
  }

  let effectiveBase = requestedBase
  try {
    await execFileAsync("git", ["rev-parse", "--verify", requestedBase], { cwd, maxBuffer: 1024 * 1024 })
  } catch {
    effectiveBase = "HEAD"
  }

  const [statRes, statusRes, diffRes] = await Promise.all([
    execFileAsync("git", ["diff", "--stat", effectiveBase], { cwd, maxBuffer: 2 * 1024 * 1024 }).catch(() => ({ stdout: "" })),
    execFileAsync("git", ["status", "--short"], { cwd, maxBuffer: 2 * 1024 * 1024 }).catch(() => ({ stdout: "" })),
    execFileAsync("git", ["diff", "--no-color", effectiveBase], { cwd, maxBuffer: 16 * 1024 * 1024 }).catch(() => ({ stdout: "" })),
  ])

  const rawDiff = String(diffRes.stdout ?? "")
  const chunks = rawDiff.split(/^diff --git /m).filter(Boolean)
  const totalFilesCount = chunks.length
  const files: ReadOnlyDiffFile[] = []
  let totalChars = 0

  for (const chunk of chunks.slice(0, MAX_DIFF_FILES)) {
    const fullChunk = `diff --git ${chunk}`
    const firstLine = fullChunk.split(/\r?\n/, 1)[0] ?? ""
    const pathMatch = /diff --git a\/(.+?) b\/(.+)$/.exec(firstLine)
    const filePath = pathMatch ? pathMatch[2] : firstLine.replace(/^diff --git\s+/, "").trim() || "(unknown)"
    const lines = fullChunk.split(/\r?\n/)
    let truncated = false
    let sliceLines = lines
    if (lines.length > MAX_LINES_PER_FILE) {
      sliceLines = lines.slice(0, MAX_LINES_PER_FILE)
      truncated = true
    }
    let patch = sliceLines.join("\n")
    if (totalChars + patch.length > MAX_TOTAL_DIFF_CHARS) {
      const remaining = Math.max(0, MAX_TOTAL_DIFF_CHARS - totalChars)
      patch = patch.slice(0, remaining)
      truncated = true
    }
    totalChars += patch.length
    files.push({
      path: filePath,
      patch,
      truncated,
      lineCount: lines.length,
    })
    if (totalChars >= MAX_TOTAL_DIFF_CHARS) break
  }

  const stat = String(statRes.stdout ?? "").trim()
  const statusShort = String(statusRes.stdout ?? "").trim()

  return {
    baseRef: effectiveBase,
    stat,
    statusShort,
    files,
    truncatedFilesCount: Math.max(0, totalFilesCount - files.length),
    totalFilesCount,
    empty: files.length === 0 && !stat,
  }
}

export const VERIFIED_HUMAN_SIGNOFF_PROOF = Symbol("dcos.verified.human.signoff")

export type VerifiedHumanSignoffAuth = {
  readonly proof: typeof VERIFIED_HUMAN_SIGNOFF_PROOF
  readonly operatorLabel?: string
}

export type HumanSignoffInput = {
  taskId: string
  action: "approve_done" | "return_in_progress"
  note?: string
}

export async function executeHumanSignoff(
  input: HumanSignoffInput,
  auth: VerifiedHumanSignoffAuth | null | undefined,
  store: CourtBoardStore,
  now: () => Date = () => new Date(),
): Promise<{ item: CourtBoardItem; previousStatus: CourtBoardStatus; nextStatus: CourtBoardStatus }> {
  if (!auth || auth.proof !== VERIFIED_HUMAN_SIGNOFF_PROOF) {
    throw new HumanSignoffError(
      "HUMAN_SIGNOFF_FORBIDDEN",
      "终审结案必须通过服务端独立的人类终审凭据校验，严禁凭请求体字段或通用写令牌放行。",
      403,
    )
  }

  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : ""
  if (!taskId) {
    throw new HumanSignoffError("INVALID_ARGUMENT", "缺少 taskId。", 400)
  }
  if (input.action !== "approve_done" && input.action !== "return_in_progress") {
    throw new HumanSignoffError("INVALID_ARGUMENT", "action 必须是 approve_done 或 return_in_progress。", 400)
  }

  const operatorId = (auth.operatorLabel?.trim() || "中书令").slice(0, 60)
  const note = (input.note?.trim() || "").slice(0, 1000)

  try {
    return await store.update<{
      item: CourtBoardItem
      previousStatus: CourtBoardStatus
      nextStatus: CourtBoardStatus
    }>((items) => {
    const index = items.findIndex((candidate) => candidate.id === taskId)
    if (index < 0) {
      throw new HumanSignoffError("TASK_NOT_FOUND", `未找到工单「${taskId}」。`, 404)
    }

    const current = items[index]
    if (current.status === "done") {
      throw new HumanSignoffError("ALREADY_DONE", `工单「${taskId}」已结案（done）。`, 409)
    }

    const ts = toIsoSecondsBeijing(now())

    if (input.action === "approve_done") {
      const hasReviewGate =
        current.lastReview?.verdict === "PASS" && current.lastReview.requiresHumanConfirmation === true
      const hasBoardApproval = current.status === "needs_human" && hasApprovedReview(current.comments)
      if (!hasReviewGate && !hasBoardApproval) {
        throw new HumanSignoffError(
          "REVIEW_REQUIRED",
          "仅允许对御史台审查通过（PASS / requiresHumanConfirmation=true）的待拍板工单执行人工终审结案，禁止绕过审查直接标为 Done。",
          409,
        )
      }

      const comment: Comment = {
        ts,
        role: `中书令/${operatorId}`,
        type: "审核",
        verdict: "通过",
        body: [
          "【人工终审拍板：Approve → Done】",
          `确认人：${operatorId}`,
          ...(note ? [`批注：${note}`] : []),
          "已核验御史台只读审查结论与变更摘要，准予结案。",
        ].join("\n"),
      }

      const nextComments = [...(current.comments ?? []), comment]
      const transitionError = validateTransition(current.status, "done", nextComments)
      if (transitionError) {
        throw new HumanSignoffError("INVALID_TRANSITION", transitionError, 409)
      }

      const updated: CourtBoardItem = {
        ...current,
        status: "done",
        updatedAt: ts,
        nextAction: "已由人工终审拍板结案（Done）。",
        comments: nextComments,
      }
      const nextItems = items.map((item, idx) => (idx === index ? updated : item))
      return {
        next: nextItems,
        result: { item: updated, previousStatus: current.status, nextStatus: "done" as const },
      }
    }

    // action === "return_in_progress"
    if (current.status !== "review_pending" && current.status !== "needs_human") {
      throw new HumanSignoffError(
        "INVALID_STATE",
        `只有 review_pending 或 needs_human 状态的工单可以打回重做（当前：${current.status}）。`,
        409,
      )
    }

    // Respect court-board-state.ts LEGAL_TRANSITIONS:
    // review_pending -> in_progress; needs_human -> open (re-queued for execution).
    const nextStatus: CourtBoardStatus = current.status === "review_pending" ? "in_progress" : "open"
    const comment: Comment = {
      ts,
      role: `中书令/${operatorId}`,
      type: "审核",
      verdict: "打回",
      body: [
        `【人工拍板打回重做 → ${nextStatus}】`,
        `确认人：${operatorId}`,
        `打回说明：${note || "请对照御史台 findings 整改后重新提审。"}`,
      ].join("\n"),
    }

    const nextComments = [...(current.comments ?? []), comment]
    const transitionError = validateTransition(current.status, nextStatus, nextComments)
    if (transitionError) {
      throw new HumanSignoffError("INVALID_TRANSITION", transitionError, 409)
    }

    const updated: CourtBoardItem = {
      ...current,
      status: nextStatus,
      updatedAt: ts,
      claimedBy: nextStatus === "open" ? undefined : current.claimedBy,
      nextAction: note ? `人工打回重做：${note}` : "人工打回重做，请整改后重新提审。",
      comments: nextComments,
    }
    const nextItems = items.map((item, idx) => (idx === index ? updated : item))
    return {
      next: nextItems,
      result: { item: updated, previousStatus: current.status, nextStatus },
    }
  })
  } catch (error) {
    if (error instanceof HumanSignoffError) throw error
    if (error instanceof Error && "cause" in error && error.cause instanceof HumanSignoffError) {
      throw error.cause
    }
    throw error
  }
}
