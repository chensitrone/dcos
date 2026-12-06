import { createHash } from "node:crypto"
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"

import type { HarnessSessionBinding } from "@/lib/harness/session/types"

const PATCH_FILE = "session.patch.json"
const SESSION_DIRECTORY = "sessions"
export const HARNESS_EXECUTION_MARKER_FILE = ".dcos-execution.json"

export type HarnessSessionBindingPaths = {
  executionIdHash: string
  executionRoot: string
  sessionRoot: string
  patchPath: string
  ownershipMarkerPath: string
}

export function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root
  const normalizedCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate
  const pathFromRoot = relative(normalizedRoot, normalizedCandidate)
  return pathFromRoot === "" || (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot))
}

export function samePathString(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

function stableCanonicalDirectory(path: string, label: string): string {
  const fileInfo = lstatSync(path)
  if (fileInfo.isSymbolicLink() || !fileInfo.isDirectory()) {
    throw new Error(`${label} 已被替换为 link 或非目录。`)
  }
  const canonical = realpathSync.native(path)
  if (!samePathString(path, canonical)) {
    throw new Error(`${label} canonical path 已变化。`)
  }
  return canonical
}

export function validateHarnessSessionBindingRoot(binding: HarnessSessionBinding): string {
  const approvedRoot = stableCanonicalDirectory(binding.approvedRoot, "Session approvedRoot")
  const executionRoot = stableCanonicalDirectory(binding.executionRoot, "Session executionRoot")
  const sessionRoot = stableCanonicalDirectory(binding.sessionRoot, "Session root")
  if (!isPathInside(approvedRoot, executionRoot) || !isPathInside(executionRoot, sessionRoot)) {
    throw new Error("Session binding root 层级已逃出批准边界。")
  }
  return sessionRoot
}

export function canonicalPathInside(root: string, candidate: string): string {
  const canonicalRoot = realpathSync.native(root)
  const canonicalCandidate = realpathSync.native(candidate)
  if (!isPathInside(canonicalRoot, canonicalCandidate)) {
    throw new Error("Session artifact 路径超出本次 execution 的授权 Session root。")
  }
  return canonicalCandidate
}

export function resolveHarnessSessionBindingPaths(input: {
  approvedRoot: string
  dcosExecutionId: string
}): HarnessSessionBindingPaths {
  if (!input.dcosExecutionId.trim()) throw new Error("Session binding 需要 DCOS executionId。")
  const approvedRoot = realpathSync.native(input.approvedRoot)
  const executionIdHash = createHash("sha256").update(input.dcosExecutionId).digest("hex")
  const executionRoot = resolve(approvedRoot, `exec-${executionIdHash}`)
  if (!isPathInside(approvedRoot, executionRoot)) {
    throw new Error("Session execution root 超出批准的临时根目录。")
  }
  return {
    executionIdHash,
    executionRoot,
    sessionRoot: resolve(executionRoot, SESSION_DIRECTORY),
    patchPath: resolve(executionRoot, PATCH_FILE),
    ownershipMarkerPath: resolve(executionRoot, HARNESS_EXECUTION_MARKER_FILE),
  }
}

export function createHarnessSessionBinding(input: {
  approvedRoot: string
  dcosExecutionId: string
  dshVersion: string
  workspace: string
  createdAt?: string
  ownershipPilot?: string
}): HarnessSessionBinding {
  if (!input.dcosExecutionId.trim()) throw new Error("Session binding 需要 DCOS executionId。")
  if (!input.dshVersion.trim()) throw new Error("Session binding 需要 dsh version。")

  const approvedRoot = realpathSync.native(input.approvedRoot)
  const workspace = realpathSync.native(input.workspace)
  const paths = resolveHarnessSessionBindingPaths({
    approvedRoot,
    dcosExecutionId: input.dcosExecutionId,
  })
  const executionRoot = paths.executionRoot

  mkdirSync(executionRoot, { recursive: false })
  const canonicalExecutionRoot = canonicalPathInside(approvedRoot, executionRoot)
  let ownershipMarkerPath: string | undefined
  if (input.ownershipPilot !== undefined) {
    if (!input.ownershipPilot.trim()) throw new Error("Session ownership pilot 不能为空。")
    writeFileSync(paths.ownershipMarkerPath, `${JSON.stringify({
      schemaVersion: 1,
      executionIdHash: paths.executionIdHash,
      pilot: input.ownershipPilot,
    }, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    })
    ownershipMarkerPath = canonicalPathInside(canonicalExecutionRoot, paths.ownershipMarkerPath)
  }
  const sessionRoot = resolve(canonicalExecutionRoot, SESSION_DIRECTORY)
  mkdirSync(sessionRoot, { recursive: false })
  const canonicalSessionRoot = canonicalPathInside(canonicalExecutionRoot, sessionRoot)
  const patchPath = resolve(canonicalExecutionRoot, PATCH_FILE)
  const patch = [{
    id: "session-persistence-jsonl",
    name: "@deepseek-ai/dsh-session-persistence-jsonl",
    config: {
      root: canonicalSessionRoot,
      packChunks: false,
      compression: "zstd",
    },
  }]
  writeFileSync(patchPath, `${JSON.stringify(patch, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  })

  return {
    dcosExecutionId: input.dcosExecutionId,
    approvedRoot,
    executionRoot: canonicalExecutionRoot,
    sessionRoot: canonicalSessionRoot,
    patchPath: canonicalPathInside(canonicalExecutionRoot, patchPath),
    ownershipMarkerPath,
    workspace,
    dshVersion: input.dshVersion,
    createdAt: input.createdAt ?? new Date().toISOString(),
  }
}
