/**
 * WorkspaceLeaseStore:严格 allowlist schema + 原子写 + 独立 namespace。
 * unknown field / unknown version / corrupt → store-corrupt(fail closed)。
 */
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { promises as fs } from "node:fs"
import { WORKSPACE_LEASE_SCHEMA_VERSION, type WorkspaceLease, type WorkspaceLeaseAuditEvent, type WorkspaceLeaseIntent } from "@/lib/workspace-lease/types"

const ALLOWED_LEASE_KEYS = [
  "schemaVersion", "leaseId", "ticketId", "actorId", "workspace", "writeScopes", "readScopes",
  "acquiredAt", "expiresAt", "status", "release", "reconciliation", "policyVersion",
] as const
const ALLOWED_WORKSPACE_KEYS = ["repositoryId", "repositoryPath", "baseCommit", "branch", "worktreePath"] as const
const ALLOWED_RELEASE_KEYS = ["requestedAt", "releasedAt", "finalCommit"] as const
const ALLOWED_RECONCILIATION_KEYS = ["requiredReason", "detectedAt"] as const
const ALLOWED_AUDIT_KEYS = ["version", "seq", "leaseId", "ticketId", "actorId", "repositoryId", "kind", "reason", "conflictingLeaseId", "scopeViolations", "timestamp"] as const

const STATUSES: ReadonlySet<string> = new Set(["active", "release_pending", "released", "reconciliation_required", "revoked"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("workspace lease store schema 校验失败: " + label, "store-corrupt")
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!(allowed as readonly string[]).includes(key)) fail(label + " 含未授权字段: " + key)
  }
}

function requireString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

function requireOptionalString(record: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

function requireStringArray(record: Record<string, unknown>, key: string, label: string): string[] {
  const value = record[key]
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) fail(label + "." + key + " 必须是字符串数组")
  return value as string[]
}

export function validateWorkspaceLeaseStrict(value: unknown): WorkspaceLease {
  if (!isPlainObject(value)) fail("lease 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_LEASE_KEYS, "lease")
  if (record.schemaVersion !== WORKSPACE_LEASE_SCHEMA_VERSION) fail("lease schemaVersion 未知: " + String(record.schemaVersion))
  requireString(record, "leaseId", "lease")
  requireString(record, "ticketId", "lease")
  requireString(record, "actorId", "lease")
  const workspace = record["workspace"]
  if (!isPlainObject(workspace)) fail("lease.workspace 必须是对象")
  rejectUnknownKeys(workspace, ALLOWED_WORKSPACE_KEYS, "lease.workspace")
  requireString(workspace, "repositoryId", "lease.workspace")
  requireString(workspace, "repositoryPath", "lease.workspace")
  requireString(workspace, "baseCommit", "lease.workspace")
  requireOptionalString(workspace, "branch", "lease.workspace")
  requireOptionalString(workspace, "worktreePath", "lease.workspace")
  requireStringArray(record, "writeScopes", "lease")
  const readScopes = record["readScopes"]
  if (readScopes !== undefined && (!Array.isArray(readScopes) || readScopes.some((v) => typeof v !== "string"))) fail("lease.readScopes 必须是字符串数组")
  requireString(record, "acquiredAt", "lease")
  requireOptionalString(record, "expiresAt", "lease")
  const status = requireString(record, "status", "lease")
  if (!STATUSES.has(status)) fail("lease.status 非法: " + status)
  const release = record["release"]
  if (release !== undefined) {
    if (!isPlainObject(release)) fail("lease.release 必须是对象")
    rejectUnknownKeys(release, ALLOWED_RELEASE_KEYS, "lease.release")
    requireOptionalString(release, "requestedAt", "lease.release")
    requireOptionalString(release, "releasedAt", "lease.release")
    requireOptionalString(release, "finalCommit", "lease.release")
  }
  const reconciliation = record["reconciliation"]
  if (reconciliation !== undefined) {
    if (!isPlainObject(reconciliation)) fail("lease.reconciliation 必须是对象")
    rejectUnknownKeys(reconciliation, ALLOWED_RECONCILIATION_KEYS, "lease.reconciliation")
    requireOptionalString(reconciliation, "requiredReason", "lease.reconciliation")
    requireOptionalString(reconciliation, "detectedAt", "lease.reconciliation")
  }
  if (record.policyVersion !== "v1") fail("lease.policyVersion 未知")
  return record as unknown as WorkspaceLease
}

export function validateWorkspaceLeaseAuditStrict(value: unknown): WorkspaceLeaseAuditEvent {
  if (!isPlainObject(value)) fail("audit 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_AUDIT_KEYS, "audit")
  if (record.version !== WORKSPACE_LEASE_SCHEMA_VERSION) fail("audit version 未知")
  requireString(record, "leaseId", "audit")
  requireString(record, "ticketId", "audit")
  requireString(record, "actorId", "audit")
  requireString(record, "repositoryId", "audit")
  requireString(record, "kind", "audit")
  requireOptionalString(record, "reason", "audit")
  requireOptionalString(record, "conflictingLeaseId", "audit")
  const violations = record["scopeViolations"]
  if (violations !== undefined && (!Array.isArray(violations) || violations.some((v) => typeof v !== "string"))) fail("audit.scopeViolations 必须是字符串数组")
  requireString(record, "timestamp", "audit")
  return record as unknown as WorkspaceLeaseAuditEvent
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class WorkspaceLeaseStore {
  constructor(private readonly root: string) {}

  private pathFor(leaseId: string): string {
    return safeJoin(this.root, "leases", leaseId + ".json")
  }

  async saveLease(lease: WorkspaceLease): Promise<void> {
    await atomicWriteJson(this.pathFor(lease.leaseId), lease)
  }

  async loadLease(leaseId: string): Promise<WorkspaceLease | null> {
    const value = await readJsonFile<unknown>(this.pathFor(leaseId))
    if (value === null) return null
    return validateWorkspaceLeaseStrict(value)
  }

  async listLeases(): Promise<WorkspaceLease[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "leases")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("workspace leases 目录读取失败", "store-io")
    }
    const leases: WorkspaceLease[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const value = await readJsonFile<unknown>(safeJoin(dir, name))
      if (value !== null) leases.push(validateWorkspaceLeaseStrict(value))
    }
    return leases
  }

  async listLeasesByRepository(repositoryId: string): Promise<WorkspaceLease[]> {
    const all = await this.listLeases()
    return all.filter((l) => l.workspace.repositoryId === repositoryId)
  }

  async listLeasesByActor(actorId: string): Promise<WorkspaceLease[]> {
    const all = await this.listLeases()
    return all.filter((l) => l.actorId === actorId)
  }

  async nextAuditSeq(actorId: string): Promise<number> {
    return (await this.loadAudit(actorId)).length + 1
  }

  async appendAudit(event: WorkspaceLeaseAuditEvent): Promise<void> {
    const filePath = safeJoin(this.root, "audit", event.actorId + ".json")
    const existing = await readJsonFile<unknown>(filePath)
    const events: WorkspaceLeaseAuditEvent[] = Array.isArray(existing) ? (existing as unknown[]).map((v) => validateWorkspaceLeaseAuditStrict(v)) : []
    events.push(event)
    await atomicWriteJson(filePath, events)
  }

  async loadAudit(actorId: string): Promise<WorkspaceLeaseAuditEvent[]> {
    const value = await readJsonFile<unknown>(safeJoin(this.root, "audit", actorId + ".json"))
    if (value === null) return []
    if (!Array.isArray(value)) throw new DurableStoreError("workspace lease audit 文件损坏", "store-corrupt")
    return value.map((v) => validateWorkspaceLeaseAuditStrict(v))
  }

  private intentDir(): string {
    return safeJoin(this.root, "intents")
  }

  private intentPathFor(intentId: string): string {
    return safeJoin(this.intentDir(), intentId + ".json")
  }

  async saveIntent(intent: WorkspaceLeaseIntent): Promise<void> {
    await atomicWriteJson(this.intentPathFor(intent.intentId), intent)
  }

  async loadIntent(intentId: string): Promise<WorkspaceLeaseIntent | null> {
    const value = await readJsonFile<unknown>(this.intentPathFor(intentId))
    if (value === null) return null
    return value as WorkspaceLeaseIntent
  }

  async listIntentsByRepository(repositoryId: string): Promise<WorkspaceLeaseIntent[]> {
    const dir = this.intentDir()
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("workspace lease intents 目录读取失败", "store-io")
    }
    const intents: WorkspaceLeaseIntent[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const value = await readJsonFile<unknown>(safeJoin(dir, name))
      if (value !== null) {
        const intent = value as WorkspaceLeaseIntent
        if (intent.repositoryId === repositoryId) intents.push(intent)
      }
    }
    return intents
  }

  async removeIntent(intentId: string): Promise<void> {
    const path = this.intentPathFor(intentId)
    try {
      await fs.unlink(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw new DurableStoreError("workspace lease intent 删除失败: " + String((error as Error).message), "store-io")
    }
  }

  async cleanupStaleIntents(maxAgeMs: number): Promise<string[]> {
    const dir = this.intentDir()
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("workspace lease intents 目录读取失败", "store-io")
    }
    const cutoff = Date.now() - maxAgeMs
    const removed: string[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const path = safeJoin(dir, name)
      const value = await readJsonFile<unknown>(path)
      if (value !== null) {
        const intent = value as WorkspaceLeaseIntent
        const ts = new Date(intent.timestamp).getTime()
        if (!Number.isFinite(ts) || ts < cutoff) {
          await fs.unlink(path).catch(() => undefined)
          removed.push(intent.intentId)
        }
      }
    }
    return removed
  }
}
