import "server-only"

import { constants, promises as fs } from "node:fs"
import path from "node:path"

import type {
  PublishApproval,
  PublishApprovalStatus,
  PublishApprovalStoreFile,
  PublishAuthorization,
  PublishAuthorizationStatus,
  PublishGateEvent,
  PublishGateEventType,
  SauPublishSnapshot,
} from "@/lib/publish/approval-types"

const DEFAULT_BACKUP_KEEP = 10
const APPROVAL_STATUSES = new Set<PublishApprovalStatus>([
  "pending_review",
  "approved",
  "rejected",
  "superseded",
])
const AUTHORIZATION_STATUSES = new Set<PublishAuthorizationStatus>([
  "issued",
  "consumed",
  "expired",
  "revoked",
])
const EVENT_TYPES = new Set<PublishGateEventType>([
  "approval.requested",
  "approval.approved",
  "approval.rejected",
  "approval.superseded",
  "authorization.issued",
  "authorization.revoked",
  "authorization.expired",
  "authorization.consumed-noop",
  "authorization.consumed-executed",
])
const EVENT_ACTORS = new Set<PublishGateEvent["actor"]>([
  "dcos-operator",
  "censorate",
  "system",
])

export class PublishApprovalStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "PublishApprovalStoreError"
  }
}

export type PublishApprovalStoreMutation<T> = {
  next?: PublishApprovalStoreFile
  result: T
}

export type PublishApprovalStoreRepository = {
  read(): Promise<PublishApprovalStoreFile>
  update<T>(
    mutate: (current: PublishApprovalStoreFile) =>
      | PublishApprovalStoreMutation<T>
      | Promise<PublishApprovalStoreMutation<T>>,
  ): Promise<T>
}

type JsonObject = Record<string, unknown>

function fail(message: string): never {
  throw new PublishApprovalStoreError(message)
}

function objectAt(value: unknown, location: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${location} 必须是对象。`)
  }
  return value as JsonObject
}

function arrayAt(value: unknown, location: string): unknown[] {
  if (!Array.isArray(value)) fail(`${location} 必须是数组。`)
  return value
}

function stringAt(value: unknown, location: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    fail(`${location} 必须是${allowEmpty ? "" : "非空"}字符串。`)
  }
  return value
}

function optionalStringAt(value: unknown, location: string): string | undefined {
  if (value === undefined) return undefined
  return stringAt(value, location)
}

function enumAt<T extends string>(value: unknown, allowed: ReadonlySet<T>, location: string): T {
  if (typeof value !== "string" || !allowed.has(value as T)) {
    fail(`${location} 含有不支持的枚举值。`)
  }
  return value as T
}

function literalAt<T extends string>(value: unknown, expected: T, location: string): T {
  if (value !== expected) fail(`${location} 必须是 ${expected}。`)
  return expected
}

function finiteNonNegativeAt(value: unknown, location: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(`${location} 必须是有限的非负数。`)
  }
  return value
}

function exactKeysAt(
  value: JsonObject,
  required: readonly string[],
  optional: readonly string[],
  location: string,
) {
  const allowed = new Set([...required, ...optional])
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      fail(`${location}.${key} 是必填字段。`)
    }
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${location}.${key} 是未知字段。`)
  }
}

function stringArrayAt(value: unknown, location: string): string[] {
  return arrayAt(value, location).map((item, index) =>
    stringAt(item, `${location}[${index}]`),
  )
}

function parseExecution(value: unknown, location: string): SauPublishSnapshot {
  const execution = objectAt(value, location)
  exactKeysAt(
    execution,
    ["executable", "args", "exitCode", "stdout", "stderr", "startedAt", "completedAt"],
    [],
    location,
  )

  return {
    executable: stringAt(execution.executable, `${location}.executable`),
    args: stringArrayAt(execution.args, `${location}.args`),
    exitCode: finiteNonNegativeAt(execution.exitCode, `${location}.exitCode`),
    stdout: stringAt(execution.stdout, `${location}.stdout`, true),
    stderr: stringAt(execution.stderr, `${location}.stderr`, true),
    startedAt: stringAt(execution.startedAt, `${location}.startedAt`),
    completedAt: stringAt(execution.completedAt, `${location}.completedAt`),
  }
}

function parseApproval(value: unknown, index: number): PublishApproval {
  const location = `approvals[${index}]`
  const approval = objectAt(value, location)
  exactKeysAt(
    approval,
    [
      "id",
      "taskId",
      "status",
      "platform",
      "contentType",
      "accountAlias",
      "fingerprint",
      "snapshot",
      "requestedBy",
      "requestedAt",
    ],
    ["reviewedBy", "reviewedAt", "rejectionReason", "supersededAt"],
    location,
  )

  const snapshotLocation = `${location}.snapshot`
  const snapshot = objectAt(approval.snapshot, snapshotLocation)
  exactKeysAt(snapshot, ["title", "note", "images", "tags", "imageChecks"], [], snapshotLocation)
  const imageChecks = arrayAt(snapshot.imageChecks, `${snapshotLocation}.imageChecks`).map(
    (item, imageIndex) => {
      const imageLocation = `${snapshotLocation}.imageChecks[${imageIndex}]`
      const image = objectAt(item, imageLocation)
      exactKeysAt(image, ["path", "size", "modifiedAtMs"], [], imageLocation)
      return {
        path: stringAt(image.path, `${imageLocation}.path`),
        size: finiteNonNegativeAt(image.size, `${imageLocation}.size`),
        modifiedAtMs: finiteNonNegativeAt(image.modifiedAtMs, `${imageLocation}.modifiedAtMs`),
      }
    },
  )

  return {
    id: stringAt(approval.id, `${location}.id`),
    taskId: stringAt(approval.taskId, `${location}.taskId`),
    status: enumAt(approval.status, APPROVAL_STATUSES, `${location}.status`),
    platform: literalAt(approval.platform, "xiaohongshu", `${location}.platform`),
    contentType: literalAt(approval.contentType, "note", `${location}.contentType`),
    accountAlias: stringAt(approval.accountAlias, `${location}.accountAlias`),
    fingerprint: stringAt(approval.fingerprint, `${location}.fingerprint`),
    snapshot: {
      title: stringAt(snapshot.title, `${snapshotLocation}.title`),
      note: stringAt(snapshot.note, `${snapshotLocation}.note`),
      images: stringArrayAt(snapshot.images, `${snapshotLocation}.images`),
      tags: stringArrayAt(snapshot.tags, `${snapshotLocation}.tags`),
      imageChecks,
    },
    requestedBy: literalAt(approval.requestedBy, "dcos-operator", `${location}.requestedBy`),
    requestedAt: stringAt(approval.requestedAt, `${location}.requestedAt`),
    reviewedBy:
      approval.reviewedBy === undefined
        ? undefined
        : literalAt(approval.reviewedBy, "censorate", `${location}.reviewedBy`),
    reviewedAt: optionalStringAt(approval.reviewedAt, `${location}.reviewedAt`),
    rejectionReason: optionalStringAt(
      approval.rejectionReason,
      `${location}.rejectionReason`,
    ),
    supersededAt: optionalStringAt(approval.supersededAt, `${location}.supersededAt`),
  }
}

function parseAuthorization(value: unknown, index: number): PublishAuthorization {
  const location = `authorizations[${index}]`
  const authorization = objectAt(value, location)
  exactKeysAt(
    authorization,
    [
      "id",
      "approvalId",
      "fingerprint",
      "platform",
      "accountAlias",
      "action",
      "tokenHash",
      "status",
      "issuedAt",
      "expiresAt",
    ],
    ["consumedAt", "revokedAt", "revokeReason", "execution"],
    location,
  )

  return {
    id: stringAt(authorization.id, `${location}.id`),
    approvalId: stringAt(authorization.approvalId, `${location}.approvalId`),
    fingerprint: stringAt(authorization.fingerprint, `${location}.fingerprint`),
    platform: literalAt(authorization.platform, "xiaohongshu", `${location}.platform`),
    accountAlias: stringAt(authorization.accountAlias, `${location}.accountAlias`),
    action: literalAt(authorization.action, "gate-noop-consume", `${location}.action`),
    tokenHash: stringAt(authorization.tokenHash, `${location}.tokenHash`),
    status: enumAt(authorization.status, AUTHORIZATION_STATUSES, `${location}.status`),
    issuedAt: stringAt(authorization.issuedAt, `${location}.issuedAt`),
    expiresAt: stringAt(authorization.expiresAt, `${location}.expiresAt`),
    consumedAt: optionalStringAt(authorization.consumedAt, `${location}.consumedAt`),
    revokedAt: optionalStringAt(authorization.revokedAt, `${location}.revokedAt`),
    revokeReason: optionalStringAt(authorization.revokeReason, `${location}.revokeReason`),
    execution:
      authorization.execution === undefined
        ? undefined
        : parseExecution(authorization.execution, `${location}.execution`),
  }
}

function parseEvent(value: unknown, index: number): PublishGateEvent {
  const location = `events[${index}]`
  const event = objectAt(value, location)
  exactKeysAt(
    event,
    ["id", "approvalId", "type", "actor", "at"],
    ["authorizationId", "detail"],
    location,
  )

  return {
    id: stringAt(event.id, `${location}.id`),
    approvalId: stringAt(event.approvalId, `${location}.approvalId`),
    authorizationId: optionalStringAt(event.authorizationId, `${location}.authorizationId`),
    type: enumAt(event.type, EVENT_TYPES, `${location}.type`),
    actor: enumAt(event.actor, EVENT_ACTORS, `${location}.actor`),
    at: stringAt(event.at, `${location}.at`),
    detail:
      event.detail === undefined ? undefined : stringAt(event.detail, `${location}.detail`, true),
  }
}

function parseStore(value: unknown): PublishApprovalStoreFile {
  const store = objectAt(value, "Store")
  exactKeysAt(store, ["schemaVersion", "approvals", "authorizations", "events"], [], "Store")
  if (store.schemaVersion !== 1) fail("Store.schemaVersion 只支持 1。")

  return {
    schemaVersion: 1,
    approvals: arrayAt(store.approvals, "Store.approvals").map(parseApproval),
    authorizations: arrayAt(store.authorizations, "Store.authorizations").map(parseAuthorization),
    events: arrayAt(store.events, "Store.events").map(parseEvent),
  }
}

function cloneStore(store: PublishApprovalStoreFile): PublishApprovalStoreFile {
  return structuredClone(store)
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined
}

export function createPublishApprovalStore(options?: {
  filePath?: string
  backupDir?: string
  backupKeep?: number
}): PublishApprovalStoreRepository {
  const filePath = options?.filePath ?? path.join(process.cwd(), "data", "publish_approvals.json")
  const backupDir = options?.backupDir ?? path.join(process.cwd(), "data", "backups")
  const backupKeep = options?.backupKeep ?? DEFAULT_BACKUP_KEEP
  if (!Number.isInteger(backupKeep) || backupKeep < 1) {
    throw new PublishApprovalStoreError("backupKeep 必须是正整数。")
  }

  async function read(): Promise<PublishApprovalStoreFile> {
    try {
      const raw = await fs.readFile(filePath, "utf8")
      return parseStore(JSON.parse(raw) as unknown)
    } catch (cause) {
      if (cause instanceof PublishApprovalStoreError) throw cause
      throw new PublishApprovalStoreError("无法读取发布审批 Store。", { cause })
    }
  }

  async function createBackup(): Promise<void> {
    try {
      await fs.mkdir(backupDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, "-")
      let suffix = 0
      let currentBackupName = ""
      while (true) {
        const suffixPart = suffix === 0 ? "" : `-${suffix}`
        const backupName = `publish-approvals-${stamp}${suffixPart}.json`
        const backupPath = path.join(backupDir, backupName)
        try {
          await fs.copyFile(filePath, backupPath, constants.COPYFILE_EXCL)
          currentBackupName = backupName
          break
        } catch (cause) {
          if (errorCode(cause) !== "EEXIST") throw cause
          suffix += 1
        }
      }

      const backups = (await fs.readdir(backupDir))
        .filter((name) => name.startsWith("publish-approvals-") && name.endsWith(".json"))
      if (!backups.includes(currentBackupName)) {
        throw new Error("本次发布审批 Store 备份在轮转前丢失。")
      }

      const rankedPreviousBackups = await Promise.all(
        backups
          .filter((name) => name !== currentBackupName)
          .map(async (name) => ({
            name,
            mtimeMs: (await fs.stat(path.join(backupDir, name))).mtimeMs,
          })),
      )
      rankedPreviousBackups.sort((left, right) => {
        if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs
        return right.name.localeCompare(left.name, "en")
      })
      const retainedPreviousBackups = new Set(
        rankedPreviousBackups.slice(0, backupKeep - 1).map(({ name }) => name),
      )
      const staleBackups = rankedPreviousBackups
        .filter(({ name }) => !retainedPreviousBackups.has(name))
        .map(({ name }) => name)
      for (const staleBackup of staleBackups) {
        await fs.unlink(path.join(backupDir, staleBackup))
      }
    } catch (cause) {
      throw new PublishApprovalStoreError("无法创建或轮转发布审批 Store 备份。", { cause })
    }
  }

  async function replace(next: PublishApprovalStoreFile): Promise<void> {
    const tmpPath = `${filePath}.tmp`
    try {
      await fs.writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8")
      await fs.rename(tmpPath, filePath)
    } catch (cause) {
      try {
        await fs.unlink(tmpPath)
      } catch (cleanupError) {
        if (errorCode(cleanupError) !== "ENOENT") {
          throw new PublishApprovalStoreError("写入失败，且无法清理临时文件。", {
            cause: cleanupError,
          })
        }
      }
      throw new PublishApprovalStoreError("无法原子替换发布审批 Store。", { cause })
    }
  }

  let writeQueue: Promise<void> = Promise.resolve()

  function update<T>(
    mutate: (current: PublishApprovalStoreFile) =>
      | PublishApprovalStoreMutation<T>
      | Promise<PublishApprovalStoreMutation<T>>,
  ): Promise<T> {
    const run = async () => {
      const current = await read()
      const mutation = await mutate(cloneStore(current))
      if (mutation.next === undefined) return mutation.result

      const next = parseStore(mutation.next)
      await createBackup()
      await replace(next)
      return mutation.result
    }

    const pending = writeQueue.then(run, run)
    writeQueue = pending.then(
      () => undefined,
      () => undefined,
    )
    return pending
  }

  return { read, update }
}
