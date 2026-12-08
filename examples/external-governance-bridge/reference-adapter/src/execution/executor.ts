import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { sha256Hex } from "../protocol/canonicalize"
import type { ExecutionEvidence, ReleasePayload } from "../protocol/release-verifier"
import { resolveSandboxPath } from "../preconditions/file-sha256"
import type { ServiceStatus } from "../preconditions/registry"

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
      const fullPath = resolveSandboxPath(this.sandboxDir, action.path)
      await mkdir(path.dirname(fullPath), { recursive: true })
      if (action.type === "write_file") {
        await writeFile(fullPath, action.content, "utf8")
      } else {
        await appendFile(fullPath, action.content, "utf8")
      }
      const [bytes, fileStat] = await Promise.all([readFile(fullPath), stat(fullPath)])
      const digest = sha256Hex(bytes)
      const count = this.tracker.record({
        releaseId: release.release_id,
        actionType: action.type,
        timestampMs: Date.now(),
        filePath: action.path,
        fileSha256: digest,
        mtimeMs: fileStat.mtimeMs,
      })
      return {
        execution_count: count,
        file_path: action.path,
        file_sha256: digest,
        mtime_ms: fileStat.mtimeMs,
      }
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
