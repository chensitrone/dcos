import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import path from "node:path"
import { sha256Hex } from "../protocol/canonicalize"
import type { ExecutionEvidence, ReleasePayload } from "../protocol/release-verifier"
import { resolveSandboxPath } from "../preconditions/file-sha256"
import type { ServiceStatus } from "../preconditions/registry"

export class StalePreconditionError extends Error {
  constructor(
    public readonly failedType: string,
    public readonly reason: string,
  ) {
    super(reason)
    this.name = "StalePreconditionError"
  }
}

export interface SideEffectRecord {
  releaseId: string
  actionType: string
  timestampMs: number
  filePath?: string
  fileSha256?: string
  mtimeMs?: number
  serviceName?: string
  serviceStatus?: ServiceStatus
}

export class SideEffectTracker {
  private readonly counts = new Map<string, number>()
  private readonly history: SideEffectRecord[] = []

  record(entry: SideEffectRecord): number {
    const nextCount = (this.counts.get(entry.releaseId) ?? 0) + 1
    this.counts.set(entry.releaseId, nextCount)
    this.history.push(entry)
    return nextCount
  }

  getCount(releaseId: string): number {
    return this.counts.get(releaseId) ?? 0
  }

  get totalExecutions(): number {
    return this.history.length
  }

  getRecords(): SideEffectRecord[] {
    return this.history.map((r) => ({ ...r }))
  }
}

async function withResourceFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 5_000
  let acquired = false
  while (!acquired) {
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      handle = await open(lockPath, "wx")
      await handle.writeFile(String(process.pid), "utf8")
      await handle.close()
      handle = null
      acquired = true
    } catch (err) {
      if (handle) await handle.close().catch(() => {})
      const code = (err as NodeJS.ErrnoException).code
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") throw err
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring resource lock: ${lockPath}`)
      }
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 10)))
    }
  }
  try {
    return await fn()
  } finally {
    await unlink(lockPath).catch(() => {})
  }
}

async function atomicWriteFile(fullPath: string, content: string): Promise<void> {
  const tmpPath = `${fullPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  await writeFile(tmpPath, content, "utf8")
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rename(tmpPath, fullPath)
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

export class SandboxExecutor {
  constructor(
    private readonly sandboxDir: string,
    private readonly serviceStates: Map<string, ServiceStatus>,
    public readonly tracker: SideEffectTracker,
  ) {}

  async execute(release: ReleasePayload): Promise<ExecutionEvidence> {
    const { action } = release

    if (action.type === "write_file" || action.type === "append_file") {
      if (typeof action.path !== "string" || typeof action.content !== "string") {
        throw new Error(`${action.type} requires string path and content`)
      }
      const actionPath = action.path
      const actionContent = action.content
      const fullPath = resolveSandboxPath(this.sandboxDir, actionPath)
      await mkdir(path.dirname(fullPath), { recursive: true })
      const resourceLockPath = `${fullPath}.dcos-exec.lock`

      return withResourceFileLock(resourceLockPath, async () => {
        // Re-verify any file_sha256 precondition on this target right inside the resource lock
        // to tighten the race window between precondition evaluation and atomic file write.
        let existingContent = ""
        let existingBytes: Buffer | null = null
        try {
          existingBytes = await readFile(fullPath)
          existingContent = existingBytes.toString("utf8")
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
        }

        for (const spec of release.preconditions) {
          if (spec.type !== "file_sha256") continue
          if (typeof spec.path !== "string" || typeof spec.expected_sha256 !== "string") continue
          const specFullPath = resolveSandboxPath(this.sandboxDir, spec.path)
          if (specFullPath !== fullPath) continue
          if (existingBytes === null) {
            throw new StalePreconditionError(
              "file_sha256",
              `file_sha256 target vanished before write: ${spec.path}`,
            )
          }
          const actualSha = sha256Hex(existingBytes)
          if (actualSha.toLowerCase() !== spec.expected_sha256.toLowerCase()) {
            throw new StalePreconditionError(
              "file_sha256",
              `file_sha256 drifted right before write on ${spec.path}: expected ${spec.expected_sha256}, actual ${actualSha}`,
            )
          }
        }

        const nextContent =
          action.type === "write_file" ? actionContent : `${existingContent}${actionContent}`
        await atomicWriteFile(fullPath, nextContent)

        const [bytes, fileStat] = await Promise.all([readFile(fullPath), stat(fullPath)])
        const digest = sha256Hex(bytes)
        const count = this.tracker.record({
          releaseId: release.release_id,
          actionType: action.type,
          timestampMs: Date.now(),
          filePath: actionPath,
          fileSha256: digest,
          mtimeMs: fileStat.mtimeMs,
        })
        return {
          execution_count: count,
          file_path: actionPath,
          file_sha256: digest,
          mtime_ms: fileStat.mtimeMs,
        }
      })
    }

    if (action.type === "set_service_status") {
      if (
        typeof action.service_name !== "string" ||
        (action.status !== "healthy" && action.status !== "degraded" && action.status !== "stopped")
      ) {
        throw new Error("set_service_status requires valid service_name and status")
      }
      this.serviceStates.set(action.service_name, action.status)
      const count = this.tracker.record({
        releaseId: release.release_id,
        actionType: action.type,
        timestampMs: Date.now(),
        serviceName: action.service_name,
        serviceStatus: action.status,
      })
      return {
        execution_count: count,
        service_name: action.service_name,
        service_status: action.status,
      }
    }

    throw new Error(`Unsupported sandbox action type: ${String((action as { type?: unknown }).type)}`)
  }
}
