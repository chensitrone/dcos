import {
  lstatSync,
  readdirSync,
  realpathSync,
} from "node:fs"
import { basename, relative, resolve } from "node:path"

import {
  isPathInside,
  validateHarnessSessionBindingRoot,
} from "@/lib/harness/session/binding"
import type {
  HarnessSessionBinding,
  HarnessSessionLimits,
} from "@/lib/harness/session/types"

export type HarnessSessionDiscovery = {
  artifactPaths: string[]
  relativeArtifactPaths: string[]
  fileCount: number
  totalCompressedBytes: number
}

export class HarnessSessionDiscoveryError extends Error {
  constructor(
    readonly code: "path_escape" | "resource_limit" | "missing_artifact" | "ambiguous_artifacts" | "unsupported_format",
    message: string,
  ) {
    super(message)
    this.name = "HarnessSessionDiscoveryError"
  }
}

function ensureBeforeDeadline(deadline: number) {
  if (Date.now() > deadline) {
    throw new HarnessSessionDiscoveryError("resource_limit", "Session discovery 超出处理时限。")
  }
}

export function discoverHarnessSessionArtifacts(
  binding: HarnessSessionBinding,
  limits: HarnessSessionLimits,
): HarnessSessionDiscovery {
  let canonicalRoot: string
  try {
    canonicalRoot = validateHarnessSessionBindingRoot(binding)
  } catch (error) {
    throw new HarnessSessionDiscoveryError(
      "path_escape",
      error instanceof Error ? error.message : String(error),
    )
  }
  const deadline = Date.now() + limits.parseDeadlineMs
  const artifacts: string[] = []
  let fileCount = 0
  let totalCompressedBytes = 0

  const visit = (directory: string, depth: number) => {
    ensureBeforeDeadline(deadline)
    if (depth > limits.maxDepth) {
      throw new HarnessSessionDiscoveryError("resource_limit", "Session artifact 目录深度超出上限。")
    }

    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      ensureBeforeDeadline(deadline)
      const candidate = resolve(directory, entry.name)
      if (!isPathInside(canonicalRoot, candidate)) {
        throw new HarnessSessionDiscoveryError("path_escape", "Session entry 路径在 metadata 读取前已逃出 root。")
      }
      const fileInfo = lstatSync(candidate)
      if (fileInfo.isSymbolicLink()) {
        throw new HarnessSessionDiscoveryError("path_escape", "拒绝 Session root 内的 symlink/junction。")
      }
      const canonicalCandidate = realpathSync.native(candidate)
      if (!isPathInside(canonicalRoot, canonicalCandidate)) {
        throw new HarnessSessionDiscoveryError("path_escape", "Session artifact canonical path 逃出批准 root。")
      }

      if (fileInfo.isDirectory()) {
        visit(canonicalCandidate, depth + 1)
        continue
      }
      if (!fileInfo.isFile()) {
        throw new HarnessSessionDiscoveryError("path_escape", "Session root 内出现非普通文件。")
      }

      fileCount += 1
      if (fileCount > limits.maxFiles) {
        throw new HarnessSessionDiscoveryError("resource_limit", "Session artifact 文件数量超出上限。")
      }
      if (fileInfo.size > limits.maxFileBytes) {
        throw new HarnessSessionDiscoveryError("resource_limit", "Session artifact 单文件大小超出上限。")
      }
      totalCompressedBytes += fileInfo.size
      if (totalCompressedBytes > limits.maxTotalCompressedBytes) {
        throw new HarnessSessionDiscoveryError("resource_limit", "Session artifact 总压缩字节超出上限。")
      }
      if (basename(canonicalCandidate) !== "session.jsonl.zstd") {
        throw new HarnessSessionDiscoveryError("unsupported_format", `未知 Session artifact：${entry.name}。`)
      }
      artifacts.push(canonicalCandidate)
    }
  }

  visit(canonicalRoot, 0)
  if (artifacts.length === 0) {
    throw new HarnessSessionDiscoveryError("missing_artifact", "本次 Session root 内没有 transcript artifact。")
  }
  if (artifacts.length !== 1) {
    throw new HarnessSessionDiscoveryError("ambiguous_artifacts", "本次 Session root 内存在多个 transcript，无法唯一绑定。")
  }

  return {
    artifactPaths: artifacts,
    relativeArtifactPaths: artifacts.map((artifact) => relative(canonicalRoot, artifact)),
    fileCount,
    totalCompressedBytes,
  }
}
