/**
 * Durable Authority Grant issuance state.
 *
 * One versioned state file is intentional: renewal must commit the new active
 * grant and the old superseded lifecycle in one atomic rename.
 */
import { resolve, join } from "node:path"
import { TaskBudgetLock } from "@/lib/budget/budget-lock"
import { atomicWriteJson, readJsonFile } from "@/lib/harness/callback/durable/atomic-write"
import { isWellFormedDigest } from "./digest"
import { authorityReplayNamespaceDigest } from "./issuance-canonical"
import {
  AUTHORITY_ISSUANCE_RECORD_VERSION,
  AUTHORITY_ISSUANCE_STORE_VERSION,
  type AuthorityIssuanceErrorCode,
  type AuthorityIssuanceState,
  type DurableAuthorityIssuanceRecord,
} from "./issuance-types"
import { isValidTimestamp, validateGrantLifecycle, validateWorkspaceAuthorityGrant } from "./validators"

export const AUTHORITY_ISSUANCE_STATE_FILE = "authority-grants-v1.json"
export const AUTHORITY_ISSUANCE_LOCK_KEY = "authority-grant-issuance-store/v1"

type AtomicWriter = (filePath: string, data: unknown) => Promise<void>

export class AuthorityIssuanceStoreError extends Error {
  constructor(
    readonly code: Extract<
      AuthorityIssuanceErrorCode,
      "INVALID_EXISTING_GRANT" | "PERSISTENCE_FAILURE" | "LOCK_TIMEOUT" | "RENEWAL_ATOMICITY_FAILURE"
    >,
    message: string,
  ) {
    super(message)
    this.name = "AuthorityIssuanceStoreError"
  }
}

const processTails = new Map<string, Promise<void>>()

async function withProcessSerial<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = processTails.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate
  })
  const tail = previous.then(() => gate)
  processTails.set(key, tail)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (processTails.get(key) === tail) processTails.delete(key)
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort()
  return keys.length === expected.length && keys.every((key, index) => key === [...expected].sort()[index])
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function invalidExisting(message: string): never {
  throw new AuthorityIssuanceStoreError("INVALID_EXISTING_GRANT", message)
}

function validateRecord(value: unknown): DurableAuthorityIssuanceRecord {
  if (!isObject(value)) invalidExisting("authority issuance record 不是对象")
  if (!exactKeys(value, [
    "version", "replayNamespace", "replayNamespaceDigest", "issuanceRequestDigest",
    "grant", "lifecycle", "metadata", "revision",
  ])) invalidExisting("authority issuance record 字段集合非法")
  if (value.version !== AUTHORITY_ISSUANCE_RECORD_VERSION) invalidExisting("authority issuance record version 非法")
  if (!isObject(value.replayNamespace) || !exactKeys(value.replayNamespace, [
    "principalId", "repositoryId", "repositoryPath", "worktreeId", "worktreePath", "baseCommit", "requestKey",
  ])) invalidExisting("replay namespace 非法")
  for (const key of ["principalId", "repositoryId", "repositoryPath", "worktreeId", "worktreePath", "baseCommit", "requestKey"]) {
    if (!nonEmpty(value.replayNamespace[key])) invalidExisting("replay namespace 缺少 " + key)
  }
  if (!isWellFormedDigest(value.replayNamespaceDigest)
    || authorityReplayNamespaceDigest(value.replayNamespace as DurableAuthorityIssuanceRecord["replayNamespace"]) !== value.replayNamespaceDigest) {
    invalidExisting("replay namespace digest 不一致")
  }
  if (!isWellFormedDigest(value.issuanceRequestDigest)) invalidExisting("issuanceRequestDigest 非法")
  const grantCheck = validateWorkspaceAuthorityGrant(value.grant)
  if (!grantCheck.ok) invalidExisting("grant 校验失败: " + grantCheck.code)
  const lifecycleCheck = validateGrantLifecycle(value.lifecycle)
  if (!lifecycleCheck.ok) invalidExisting("lifecycle 校验失败: " + lifecycleCheck.code)
  const record = value as unknown as DurableAuthorityIssuanceRecord
  if (record.lifecycle.grantId !== record.grant.grantId) invalidExisting("grant/lifecycle identity 不一致")
  if (record.grant.requestKey !== record.replayNamespace.requestKey) invalidExisting("grant/replay requestKey 不一致")
  if (record.grant.authority.principal.principalId !== record.replayNamespace.principalId) invalidExisting("grant/replay principal 不一致")
  if (record.grant.authority.repository.repositoryId !== record.replayNamespace.repositoryId
    || record.grant.authority.repository.repositoryPath !== record.replayNamespace.repositoryPath) {
    invalidExisting("grant/replay repository 不一致")
  }
  if (record.grant.authority.worktree.worktreeId !== record.replayNamespace.worktreeId
    || record.grant.authority.worktree.worktreePath !== record.replayNamespace.worktreePath
    || record.grant.authority.worktree.baseCommit !== record.replayNamespace.baseCommit) {
    invalidExisting("grant/replay worktree 不一致")
  }
  if (!isObject(value.metadata)) invalidExisting("issuance metadata 非法")
  const expectedMetadata = value.metadata.kind === "renewal"
    ? ["kind", "actorId", "policyProvenance", "createdAt", "renewalOfGrantId"]
    : ["kind", "actorId", "policyProvenance", "createdAt"]
  if (!exactKeys(value.metadata, expectedMetadata)) invalidExisting("issuance metadata 字段集合非法")
  if (value.metadata.kind !== "new" && value.metadata.kind !== "renewal") invalidExisting("issuance kind 非法")
  for (const key of ["actorId", "policyProvenance", "createdAt"]) {
    if (!nonEmpty(value.metadata[key])) invalidExisting("issuance metadata 缺少 " + key)
  }
  if (value.metadata.kind === "renewal" && !nonEmpty(value.metadata.renewalOfGrantId)) {
    invalidExisting("renewal metadata 缺少 renewalOfGrantId")
  }
  if (!isValidTimestamp(value.metadata.createdAt)) invalidExisting("issuance metadata.createdAt 非法")
  if (record.metadata.actorId !== record.grant.authority.actorId
    || record.metadata.policyProvenance !== record.grant.authority.policyProvenance
    || record.metadata.createdAt !== record.grant.authority.issuedAt) {
    invalidExisting("issuance metadata 与 immutable grant 不一致")
  }
  if (record.metadata.kind === "renewal" && record.metadata.renewalOfGrantId === record.grant.grantId) {
    invalidExisting("renewal target 不得等于新 grantId")
  }
  if (record.lifecycle.state === "active" && record.lifecycle.updatedAt !== record.grant.authority.issuedAt) {
    invalidExisting("active lifecycle 与 grant issuedAt 不一致")
  }
  if (!Number.isInteger(value.revision) || (value.revision as number) < 1) invalidExisting("record revision 非法")
  return record
}

export function validateAuthorityIssuanceState(value: unknown): AuthorityIssuanceState {
  if (!isObject(value) || !exactKeys(value, ["version", "revision", "records"])) {
    invalidExisting("authority issuance state 字段集合非法")
  }
  if (value.version !== AUTHORITY_ISSUANCE_STORE_VERSION) invalidExisting("authority issuance state version 非法")
  if (!Number.isInteger(value.revision) || (value.revision as number) < 0) invalidExisting("authority issuance state revision 非法")
  if (!Array.isArray(value.records)) invalidExisting("authority issuance records 非法")
  const records = value.records.map(validateRecord)
  const grantIds = new Set<string>()
  const namespaces = new Set<string>()
  for (const record of records) {
    if (record.revision > (value.revision as number)) invalidExisting("record revision 超过 state revision")
    if (grantIds.has(record.grant.grantId)) invalidExisting("duplicate grantId")
    if (namespaces.has(record.replayNamespaceDigest)) invalidExisting("duplicate replay namespace")
    grantIds.add(record.grant.grantId)
    namespaces.add(record.replayNamespaceDigest)
  }
  for (const record of records) {
    if (record.lifecycle.state === "superseded") {
      const next = records.find((candidate) => candidate.grant.grantId === record.lifecycle.supersededByGrantId)
      if (!next || next.metadata.kind !== "renewal" || next.metadata.renewalOfGrantId !== record.grant.grantId) {
        invalidExisting("superseded lifecycle 没有一致的 renewal record")
      }
      if (record.lifecycle.updatedAt !== next.grant.authority.issuedAt) {
        invalidExisting("superseded lifecycle 与 renewal issuedAt 不一致")
      }
    }
    if (record.metadata.kind === "renewal") {
      const old = records.find((candidate) => candidate.grant.grantId === record.metadata.renewalOfGrantId)
      if (!old || old.lifecycle.state !== "superseded" || old.lifecycle.supersededByGrantId !== record.grant.grantId) {
        invalidExisting("renewal record 没有一致的旧 grant supersede")
      }
    }
  }
  return { version: AUTHORITY_ISSUANCE_STORE_VERSION, revision: value.revision as number, records }
}

export class AuthorityGrantIssuanceStore {
  private readonly lock: TaskBudgetLock
  private readonly processKey: string
  private readonly filePath: string

  constructor(
    root: string,
    private readonly options: { atomicWriter?: AtomicWriter; lockTimeoutMs?: number } = {},
  ) {
    const absoluteRoot = resolve(root)
    this.processKey = absoluteRoot
    this.filePath = join(absoluteRoot, AUTHORITY_ISSUANCE_STATE_FILE)
    this.lock = new TaskBudgetLock(join(absoluteRoot, "locks"))
  }

  async loadState(): Promise<AuthorityIssuanceState> {
    let value: unknown
    try {
      value = await readJsonFile<unknown>(this.filePath)
    } catch (error) {
      throw new AuthorityIssuanceStoreError("PERSISTENCE_FAILURE", "authority state 读取失败: " + String((error as Error).message))
    }
    if (value === null) return { version: AUTHORITY_ISSUANCE_STORE_VERSION, revision: 0, records: [] }
    return validateAuthorityIssuanceState(value)
  }

  async transaction<T>(
    mutate: (state: AuthorityIssuanceState) => Promise<{ value: T; nextState?: AuthorityIssuanceState }>,
  ): Promise<T> {
    return withProcessSerial(this.processKey, async () => {
      const lock = this.lock.acquire(AUTHORITY_ISSUANCE_LOCK_KEY, { timeoutMs: this.options.lockTimeoutMs })
      if (!lock.ok) {
        throw new AuthorityIssuanceStoreError(
          lock.reason === "budget_reservation_busy" ? "LOCK_TIMEOUT" : "PERSISTENCE_FAILURE",
          "authority issuance lock 获取失败",
        )
      }
      try {
        const current = await this.loadState()
        const mutation = await mutate(current)
        if (mutation.nextState !== undefined) {
          if (mutation.nextState.revision !== current.revision + 1) {
            throw new AuthorityIssuanceStoreError("RENEWAL_ATOMICITY_FAILURE", "authority state revision 必须单调 +1")
          }
          validateAuthorityIssuanceState(mutation.nextState)
          try {
            await (this.options.atomicWriter ?? atomicWriteJson)(this.filePath, mutation.nextState)
          } catch (error) {
            throw new AuthorityIssuanceStoreError("PERSISTENCE_FAILURE", "authority state 原子提交失败: " + String((error as Error).message))
          }
        }
        return mutation.value
      } finally {
        lock.release()
      }
    })
  }
}
