import { readFile } from "node:fs/promises"
import path from "node:path"
import { sha256Hex } from "../protocol/canonicalize"
import type { PreconditionSpec } from "../protocol/release-verifier"
import type { PreconditionCheckResult, PreconditionContext } from "./registry"

export function resolveSandboxPath(sandboxDir: string, relativePath: string): string {
  const resolvedRoot = path.resolve(sandboxDir)
  const resolvedTarget = path.resolve(resolvedRoot, relativePath)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes sandbox boundary: ${relativePath}`)
  }
  return resolvedTarget
}

export async function checkFileSha256Precondition(
  spec: PreconditionSpec,
  ctx: PreconditionContext,
): Promise<PreconditionCheckResult> {
  const filePath = spec.path
  const expected = spec.expected_sha256
  if (typeof filePath !== "string" || typeof expected !== "string") {
    return { ok: false, reason: "file_sha256 precondition requires string path and expected_sha256" }
  }

  let fullPath: string
  try {
    fullPath = resolveSandboxPath(ctx.sandboxDir, filePath)
  } catch (err) {
    return { ok: false, reason: (err as Error).message }
  }

  try {
    const content = await readFile(fullPath)
    const actual = sha256Hex(content)
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      return {
        ok: false,
        reason: `file_sha256 drift on ${filePath}: expected ${expected}, actual ${actual}`,
      }
    }
    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      reason: `file_sha256 read failed for ${filePath}: ${(err as Error).message}`,
    }
  }
}
