import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import path from "node:path"
import type {
  ExecutionLedgerEntry,
  ReceiptPayload,
  ReleaseRecord,
} from "../protocol/release-verifier"
import type { AtomicAcceptResult, IdempotencyStore, NonceEntry } from "./store"

interface LockFilePayload {
  lockId: string
  pid: number
  createdAtMs: number
}

export interface FileIdempotencyStoreOptions {
  lockTimeoutMs?: number
  staleLockMs?: number
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

function diffAuthorizationBinding(existing: ReleaseRecord, incoming: ReleaseRecord): string[] {
  const fields: Array<keyof Pick<
    ReleaseRecord,
    "proposal_id" | "action_digest" | "system_id" | "audience" | "target_resource" | "hold_id"
  >> = [
    "proposal_id",
    "action_digest",
    "system_id",
    "audience",
    "target_resource",
    "hold_id",
  ]
  const mismatched: string[] = []
  for (const field of fields) {
    if (existing[field] !== incoming[field]) {
      mismatched.push(field)
    }
  }
  return mismatched
}

/**
 * Pure-file atomic persistence for nonces.json, releases.json, and executions.json
 * guarded by a cross-process O_EXCL (wx) file lock.
 */
export class FileIdempotencyStore implements IdempotencyStore {
  private readonly noncesPath: string
  private readonly releasesPath: string
  private readonly executionsPath: string
  private readonly lockPath: string
  private readonly reclaimLockPath: string
  private readonly lockTimeoutMs: number
  private readonly staleLockMs: number

  constructor(
    private readonly stateDir: string,
    options?: FileIdempotencyStoreOptions,
  ) {
    this.noncesPath = path.join(stateDir, "nonces.json")
    this.releasesPath = path.join(stateDir, "releases.json")
    this.executionsPath = path.join(stateDir, "executions.json")
    this.lockPath = path.join(stateDir, ".store.lock")
    this.reclaimLockPath = path.join(stateDir, ".store.lock.reclaim")
    this.lockTimeoutMs = options?.lockTimeoutMs ?? 10_000
    this.staleLockMs = options?.staleLockMs ?? 15_000
  }

  private async tryReclaimStaleLock(): Promise<void> {
    let reclaimHandle: Awaited<ReturnType<typeof open>> | null = null
    try {
      reclaimHandle = await open(this.reclaimLockPath, "wx")
      await reclaimHandle.writeFile(
        JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }),
        "utf8",
      )
    } catch {
      return
    } finally {
      if (reclaimHandle) {
        await reclaimHandle.close().catch(() => {})
      }
    }

    try {
      const lockStat = await stat(this.lockPath)
      const ageMs = Date.now() - lockStat.mtimeMs
      if (ageMs < this.staleLockMs) return

      let ownerDead = false
      try {
        const raw = await readFile(this.lockPath, "utf8")
        const parsed = JSON.parse(raw) as Partial<LockFilePayload>
        if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
          ownerDead = true
        }
      } catch {
        ownerDead = ageMs >= this.staleLockMs * 2
      }

      if (ownerDead || ageMs >= this.staleLockMs * 2) {
        await unlink(this.lockPath).catch(() => {})
      }
    } catch {
      // Lock already released
    } finally {
      await unlink(this.reclaimLockPath).catch(() => {})
    }
  }

  private async withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.stateDir, { recursive: true })
    const lockId = `${process.pid}-${randomBytes(8).toString("hex")}`
    const deadline = Date.now() + this.lockTimeoutMs
    let acquired = false

    while (!acquired) {
      let handle: Awaited<ReturnType<typeof open>> | null = null
      try {
        handle = await open(this.lockPath, "wx")
        const payload: LockFilePayload = {
          lockId,
          pid: process.pid,
          createdAtMs: Date.now(),
        }
        await handle.writeFile(JSON.stringify(payload), "utf8")
        await handle.close()
        handle = null
        acquired = true
      } catch (err) {
        if (handle) {
          await handle.close().catch(() => {})
        }
        const code = (err as NodeJS.ErrnoException).code
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") {
          throw err
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring cross-process file lock: ${this.lockPath}`)
        }
        await this.tryReclaimStaleLock()
        const jitterMs = 4 + Math.floor(Math.random() * 12)
        await new Promise((r) => setTimeout(r, jitterMs))
      }
    }

    try {
      return await fn()
    } finally {
      await unlink(this.lockPath).catch(() => {})
    }
  }

  private async readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
    try {
      const raw = await readFile(filePath, "utf8")
      return JSON.parse(raw) as T
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return fallback
      }
      throw err
    }
  }

  private async writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    await mkdir(this.stateDir, { recursive: true })
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf8")
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await rename(tmpPath, filePath)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if ((code === "EPERM" || code === "EBUSY") && attempt < 5) {
          await new Promise((r) => setTimeout(r, 10 * (attempt + 1)))
          continue
        }
        await unlink(tmpPath).catch(() => {})
        throw err
      }
    }
  }

  async hasNonce(nonce: string): Promise<boolean> {
    return this.withFileLock(async () => {
      const nonces = await this.readJsonFile<Record<string, NonceEntry>>(this.noncesPath, {})
      return Object.prototype.hasOwnProperty.call(nonces, nonce)
    })
  }

  async acceptReleaseWithNonce(
    nonce: string,
    meta: NonceEntry,
    record: ReleaseRecord,
  ): Promise<AtomicAcceptResult> {
    return this.withFileLock(async () => {
      const nonces = await this.readJsonFile<Record<string, NonceEntry>>(this.noncesPath, {})
      if (Object.prototype.hasOwnProperty.call(nonces, nonce)) {
        return { kind: "nonce_replay" }
      }

      const releases = await this.readJsonFile<Record<string, ReleaseRecord>>(this.releasesPath, {})
      const existingByRelease = releases[record.release_id]
      if (existingByRelease) {
        const mismatchedFields = diffAuthorizationBinding(existingByRelease, record)
        if (mismatchedFields.length > 0) {
          return {
            kind: "release_conflict",
            existing: existingByRelease,
            mismatchedFields,
          }
        }
        // Identical authorization with a fresh Nonce -> record Nonce and return existing release idempotently
        nonces[nonce] = meta
        await this.writeJsonAtomic(this.noncesPath, nonces)
        return { kind: "idempotent_replay", record: existingByRelease }
      }

      // Reject a different release_id attempting to bind to an already-accepted proposal_id
      for (const existing of Object.values(releases)) {
        if (existing.proposal_id === record.proposal_id && existing.release_id !== record.release_id) {
          return { kind: "proposal_conflict", existing }
        }
      }

      // Fresh valid release: commit releases.json and nonces.json inside the same cross-process lock
      releases[record.release_id] = record
      nonces[nonce] = meta
      await this.writeJsonAtomic(this.releasesPath, releases)
      await this.writeJsonAtomic(this.noncesPath, nonces)
      return { kind: "accepted", record }
    })
  }

  async getRelease(releaseId: string): Promise<ReleaseRecord | null> {
    return this.withFileLock(async () => {
      const releases = await this.readJsonFile<Record<string, ReleaseRecord>>(this.releasesPath, {})
      return releases[releaseId] ?? null
    })
  }

  async updateRelease(
    releaseId: string,
    updater: (current: ReleaseRecord) => ReleaseRecord,
  ): Promise<ReleaseRecord> {
    return this.withFileLock(async () => {
      const releases = await this.readJsonFile<Record<string, ReleaseRecord>>(this.releasesPath, {})
      const current = releases[releaseId]
      if (!current) {
        throw new Error(`Release not found in store: ${releaseId}`)
      }
      const next = updater(current)
      releases[releaseId] = next
      await this.writeJsonAtomic(this.releasesPath, releases)
      return next
    })
  }

  async recordExecutionEvidence(entry: ExecutionLedgerEntry): Promise<void> {
    await this.withFileLock(async () => {
      const executions = await this.readJsonFile<Record<string, ExecutionLedgerEntry>>(
        this.executionsPath,
        {},
      )
      executions[entry.release_id] = entry
      await this.writeJsonAtomic(this.executionsPath, executions)
    })
  }

  async recoverStaleReleases(options: {
    nowMs: number
    staleThresholdMs: number
  }): Promise<ReleaseRecord[]> {
    return this.withFileLock(async () => {
      const releases = await this.readJsonFile<Record<string, ReleaseRecord>>(this.releasesPath, {})
      const executions = await this.readJsonFile<Record<string, ExecutionLedgerEntry>>(
        this.executionsPath,
        {},
      )
      const recovered: ReleaseRecord[] = []
      let dirty = false

      for (const [releaseId, rec] of Object.entries(releases)) {
        if (rec.state !== "RELEASED" && rec.state !== "EXECUTING") continue
        const updatedAtMs = Date.parse(rec.updated_at)
        if (!Number.isFinite(updatedAtMs)) continue
        if (options.nowMs - updatedAtMs < options.staleThresholdMs) continue

        const ledgerEntry = executions[releaseId]
        const nowIso = new Date(options.nowMs).toISOString()

        if (ledgerEntry) {
          // Side effect already completed before crash; attach authoritative receipt so reconciliation converges to EXECUTED without re-executing
          const recoveredReceipt: ReceiptPayload = {
            release_id: rec.release_id,
            proposal_id: rec.proposal_id,
            hold_id: rec.hold_id,
            system_id: rec.system_id,
            state: "EXECUTED",
            action_digest: rec.action_digest,
            executed_at: ledgerEntry.executed_at,
            error_code: null,
            error_message: null,
            evidence: ledgerEntry.evidence,
          }
          const updated: ReleaseRecord = {
            ...rec,
            state: "EXECUTED",
            updated_at: nowIso,
            reconciliation_required: true,
            recovered_from_crash: true,
            receipt: recoveredReceipt,
          }
          releases[releaseId] = updated
          recovered.push(updated)
          dirty = true
        } else {
          // No durable execution evidence -> freeze in RECONCILIATION_REQUIRED to block duplicate side effects
          const updated: ReleaseRecord = {
            ...rec,
            state: "RECONCILIATION_REQUIRED",
            updated_at: nowIso,
            reconciliation_required: true,
            recovered_from_crash: true,
          }
          releases[releaseId] = updated
          recovered.push(updated)
          dirty = true
        }
      }

      if (dirty) {
        await this.writeJsonAtomic(this.releasesPath, releases)
      }
      return recovered
    })
  }

  async readNoncesSnapshot(): Promise<Record<string, NonceEntry>> {
    return this.withFileLock(async () => {
      return this.readJsonFile<Record<string, NonceEntry>>(this.noncesPath, {})
    })
  }

  async readReleasesSnapshot(): Promise<Record<string, ReleaseRecord>> {
    return this.withFileLock(async () => {
      return this.readJsonFile<Record<string, ReleaseRecord>>(this.releasesPath, {})
    })
  }

  async readExecutionsSnapshot(): Promise<Record<string, ExecutionLedgerEntry>> {
    return this.withFileLock(async () => {
      return this.readJsonFile<Record<string, ExecutionLedgerEntry>>(this.executionsPath, {})
    })
  }
}
