import { createHash } from "node:crypto"
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
} from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"

import { isPathInside, samePathString } from "@/lib/harness/session/binding"
import type {
  HarnessLifecycleCleanupFacts,
  HarnessLifecyclePhase,
  HarnessLifecycleProcessFacts,
  HarnessLifecycleSessionFacts,
  HarnessLifecycleSnapshot,
  HarnessLifecycleTarget,
} from "@/lib/harness/stability/types"

const MAX_SNAPSHOT_FILES = 32
const MAX_SNAPSHOT_DEPTH = 4
const MAX_SNAPSHOT_FILE_BYTES = 4 * 1024 * 1024
const MAX_SNAPSHOT_TOTAL_BYTES = 4 * 1024 * 1024

const HASH_PHASES = new Set<HarnessLifecyclePhase>([
  "after_exit",
  "before_parse",
  "after_discovery",
  "after_parse",
  "before_cleanup",
])

type CaptureOptions = {
  process?: HarnessLifecycleProcessFacts
  session?: HarnessLifecycleSessionFacts
  cleanup?: HarnessLifecycleCleanupFacts
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex")
}

function safeExists(path: string): boolean {
  try {
    return existsSync(path)
  } catch {
    return false
  }
}

function boundedStableRead(path: string, expectedSize: number, expectedMtimeMs: number): Buffer | undefined {
  if (expectedSize > MAX_SNAPSHOT_FILE_BYTES) return undefined
  let descriptor: number | undefined
  try {
    descriptor = openSync(path, "r")
    const before = fstatSync(descriptor)
    if (!before.isFile() || before.size !== expectedSize || before.mtimeMs !== expectedMtimeMs) {
      return undefined
    }
    const content = Buffer.alloc(expectedSize)
    let offset = 0
    while (offset < content.byteLength) {
      const bytesRead = readSync(descriptor, content, offset, content.byteLength - offset, offset)
      if (bytesRead === 0) return undefined
      offset += bytesRead
    }
    const after = fstatSync(descriptor)
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return undefined
    return content
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

export class HarnessLifecycleCollector {
  private readonly targets = new Map<string, HarnessLifecycleTarget>()
  private readonly startedAt = new Map<string, number>()
  private readonly snapshots = new Map<string, HarnessLifecycleSnapshot[]>()

  register(target: HarnessLifecycleTarget) {
    if (!this.targets.has(target.executionId)) {
      this.targets.set(target.executionId, target)
      this.startedAt.set(target.executionId, performance.now())
      this.snapshots.set(target.executionId, [])
    }
  }

  target(executionId: string): HarnessLifecycleTarget | undefined {
    return this.targets.get(executionId)
  }

  hasPhase(executionId: string, phase: HarnessLifecyclePhase): boolean {
    return this.snapshotsFor(executionId).some((snapshot) => snapshot.phase === phase)
  }

  capture(
    executionId: string,
    phase: HarnessLifecyclePhase,
    options: CaptureOptions = {},
  ): HarnessLifecycleSnapshot | undefined {
    const target = this.targets.get(executionId)
    const startedAt = this.startedAt.get(executionId)
    const series = this.snapshots.get(executionId)
    if (!target || startedAt === undefined || !series) return undefined

    const observationWarnings: string[] = []
    const executionRootExists = safeExists(target.executionRoot)
    const sessionRootExists = safeExists(target.sessionRoot)
    let sessionRootCanonicalPath: string | undefined
    if (sessionRootExists) {
      try {
        const fileInfo = lstatSync(target.sessionRoot)
        if (fileInfo.isSymbolicLink() || !fileInfo.isDirectory()) {
          observationWarnings.push("session_root_not_plain_directory")
        } else {
          const canonical = realpathSync.native(target.sessionRoot)
          if (!samePathString(canonical, target.sessionRoot)) {
            observationWarnings.push("session_root_canonical_drift")
          }
          sessionRootCanonicalPath = canonical
        }
      } catch {
        observationWarnings.push("session_root_stat_failed")
      }
    }

    const files: HarnessLifecycleSnapshot["artifacts"]["files"] = []
    let totalBytes = 0
    let truncated = false
    const includeHashes = HASH_PHASES.has(phase)
    if (sessionRootExists && sessionRootCanonicalPath) {
      const visit = (directory: string, depth: number) => {
        if (truncated) return
        if (depth > MAX_SNAPSHOT_DEPTH) {
          truncated = true
          observationWarnings.push("artifact_depth_limit")
          return
        }
        let entries: Array<{ name: string }>
        try {
          entries = readdirSync(directory, { withFileTypes: true })
        } catch {
          observationWarnings.push("artifact_directory_read_failed")
          return
        }
        for (const entry of entries) {
          if (files.length >= MAX_SNAPSHOT_FILES) {
            truncated = true
            observationWarnings.push("artifact_file_limit")
            return
          }
          const candidate = resolve(directory, entry.name)
          if (!isPathInside(sessionRootCanonicalPath!, candidate)) {
            observationWarnings.push("artifact_path_escape")
            continue
          }
          try {
            const fileInfo = lstatSync(candidate)
            if (fileInfo.isSymbolicLink()) {
              observationWarnings.push("artifact_link_rejected")
              continue
            }
            const canonical = realpathSync.native(candidate)
            if (!isPathInside(sessionRootCanonicalPath!, canonical)) {
              observationWarnings.push("artifact_canonical_escape")
              continue
            }
            if (fileInfo.isDirectory()) {
              visit(canonical, depth + 1)
              continue
            }
            if (!fileInfo.isFile()) {
              observationWarnings.push("artifact_not_plain_file")
              continue
            }
            totalBytes += fileInfo.size
            if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
              truncated = true
              observationWarnings.push("artifact_total_byte_limit")
              return
            }
            const item: HarnessLifecycleSnapshot["artifacts"]["files"][number] = {
              path: relative(sessionRootCanonicalPath!, canonical),
              size: fileInfo.size,
              mtimeMs: fileInfo.mtimeMs,
            }
            if (includeHashes && fileInfo.size <= MAX_SNAPSHOT_FILE_BYTES) {
              const content = boundedStableRead(canonical, fileInfo.size, fileInfo.mtimeMs)
              if (content) item.sha256 = sha256(content)
              else observationWarnings.push("artifact_changed_during_hash")
            }
            files.push(item)
          } catch {
            observationWarnings.push("artifact_stat_failed")
          }
        }
      }
      visit(sessionRootCanonicalPath, 0)
    }

    const snapshot: HarnessLifecycleSnapshot = {
      executionId,
      sequence: series.length,
      timestamp: new Date().toISOString(),
      elapsedMs: Math.max(0, performance.now() - startedAt),
      phase,
      process: { ...options.process },
      roots: {
        executionRootExists,
        sessionRootExists,
        sessionRootCanonicalPath,
        ownershipMarkerExists: safeExists(target.ownershipMarkerPath),
      },
      artifacts: {
        count: files.length,
        totalBytes,
        files,
        truncated,
      },
      session: options.session ? { ...options.session } : undefined,
      cleanup: options.cleanup ? { ...options.cleanup } : undefined,
      observationWarnings,
    }
    series.push(snapshot)
    return snapshot
  }

  snapshotsFor(executionId: string): HarnessLifecycleSnapshot[] {
    return [...(this.snapshots.get(executionId) ?? [])]
  }

  allSnapshots(): HarnessLifecycleSnapshot[] {
    return [...this.snapshots.values()].flatMap((series) => series)
  }
}

export function isAbsolutePathInside(root: string, candidate: string): boolean {
  return isAbsolute(root) && isAbsolute(candidate) && isPathInside(root, candidate)
}
