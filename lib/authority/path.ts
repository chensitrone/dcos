/**
 * DCOS-AUTHORITY-PRIMITIVES-1 — TASKS 1/2/3.
 * Lexical canonical resource paths, minimal scope grammar, segment containment.
 * PURE LEXICAL CONTRACT: never touches the real filesystem.
 */
import {
  DIRECTORY_SCOPE_SUFFIX,
  REPOSITORY_WIDE_SCOPE_TOKEN,
  type AuthorityScope,
  type AuthorityScopeErrorCode,
  type AuthorityPathErrorCode,
  type CanonicalizePathResult,
  type CanonicalRelativePath,
  type ParseAuthorityScopeResult,
} from "./types"

const WINDOWS_DRIVE = /^[A-Za-z]:/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

function pathDeny(code: AuthorityPathErrorCode, detail: string): CanonicalizePathResult {
  return { ok: false, code, detail }
}

/**
 * TASK 1 — canonical repository-relative resource path.
 * Contract:
 * - repository/worktree-relative only; POSIX '/' is the sole separator.
 * - rejects: absolute paths, Windows drive paths, UNC paths, any backslash
 *   (separator ambiguity), '.'/'..' segments, empty segments, glob characters
 *   (resources are concrete paths), control characters.
 * - idempotent: canonicalize(canonicalize(x)) === canonicalize(x).
 */
export function canonicalizeResourcePath(input: string): CanonicalizePathResult {
  if (typeof input !== "string" || input.length === 0 || input.trim() === "") {
    return pathDeny("EMPTY_PATH", "resource path 为空")
  }
  if (input.startsWith("/")) {
    return pathDeny("ABSOLUTE_PATH", "absolute path 拒绝(repository-relative 必须无前导 /): " + input)
  }
  if (WINDOWS_DRIVE.test(input)) {
    return pathDeny("WINDOWS_DRIVE_PATH", "Windows drive path 拒绝: " + input)
  }
  if (input.startsWith("\\\\")) {
    return pathDeny("UNC_PATH", "UNC path 拒绝: " + input)
  }
  if (input.includes("\\")) {
    return pathDeny("BACKSLASH_IN_PATH", "反斜杠分隔符拒绝(POSIX / 是唯一 canonical 分隔符): " + input)
  }
  if (CONTROL_CHARS.test(input)) {
    return pathDeny("CONTROL_CHARACTER_IN_PATH", "控制字符拒绝: " + JSON.stringify(input))
  }
  const segments = input.split("/")
  for (const seg of segments) {
    if (seg === "") return pathDeny("EMPTY_SEGMENT", "空 path segment 拒绝(连续 / 或尾斜杠): " + input)
    if (seg === ".") return pathDeny("DOT_SEGMENT", "`.` segment 拒绝: " + input)
    if (seg === "..") return pathDeny("DOTDOT_SEGMENT", "`..` segment 拒绝(禁止 traversal): " + input)
    if (seg.includes("*") || seg.includes("?")) {
      return pathDeny("GLOB_IN_RESOURCE", "resource path 不允许 glob 字符: " + input)
    }
  }
  return { ok: true, path: segments.join("/") as CanonicalRelativePath }
}

export function isCanonicalRelativePath(value: string): value is CanonicalRelativePath {
  const result = canonicalizeResourcePath(value)
  return result.ok && result.path === value
}

function scopeCodeFromPath(code: AuthorityPathErrorCode): AuthorityScopeErrorCode {
  switch (code) {
    case "EMPTY_PATH": return "EMPTY_SCOPE"
    case "ABSOLUTE_PATH": return "ABSOLUTE_SCOPE"
    case "WINDOWS_DRIVE_PATH": return "WINDOWS_DRIVE_SCOPE"
    case "UNC_PATH": return "UNC_SCOPE"
    case "BACKSLASH_IN_PATH": return "BACKSLASH_IN_SCOPE"
    case "DOT_SEGMENT": return "DOT_SEGMENT"
    case "DOTDOT_SEGMENT": return "DOTDOT_SEGMENT"
    case "EMPTY_SEGMENT": return "EMPTY_SEGMENT"
    case "GLOB_IN_RESOURCE": return "INVALID_GLOB"
    case "CONTROL_CHARACTER_IN_PATH": return "CONTROL_CHARACTER_IN_SCOPE"
  }
}

function scopeDeny(code: AuthorityScopeErrorCode, detail: string): ParseAuthorityScopeResult {
  return { ok: false, code, detail }
}

/**
 * TASK 2 — minimal scope grammar:
 *   @repository         → repository-wide
 *   path/to/file.ts     → exact file
 *   path/to/dir/**      → directory prefix (recursive)
 * No general glob engine. Internally stored as typed AuthorityScope.
 */
export function parseAuthorityScope(input: string): ParseAuthorityScopeResult {
  if (input === REPOSITORY_WIDE_SCOPE_TOKEN) return { ok: true, scope: { kind: "repository-wide" } }
  if (typeof input !== "string" || input.length === 0 || input.trim() === "") {
    return scopeDeny("EMPTY_SCOPE", "scope 为空")
  }
  if (input.startsWith("@")) {
    return scopeDeny("INVALID_SCOPE", "只有精确 `@repository` 是合法仓库级 scope: " + input)
  }
  if (input.startsWith("/")) return scopeDeny("ABSOLUTE_SCOPE", "scope 必须以 repository-relative 形式给出: " + input)
  if (WINDOWS_DRIVE.test(input)) return scopeDeny("WINDOWS_DRIVE_SCOPE", "Windows drive scope 拒绝: " + input)
  if (input.startsWith("\\\\")) return scopeDeny("UNC_SCOPE", "UNC scope 拒绝: " + input)
  if (input.includes("\\")) return scopeDeny("BACKSLASH_IN_SCOPE", "scope 不允许反斜杠(歧义分隔符): " + input)
  if (CONTROL_CHARS.test(input)) return scopeDeny("CONTROL_CHARACTER_IN_SCOPE", "scope 不允许控制字符: " + JSON.stringify(input))

  if (input.includes("*") || input.includes("?")) {
    if (!input.endsWith(DIRECTORY_SCOPE_SUFFIX) || input.indexOf("**") !== input.length - 2) {
      return scopeDeny("INVALID_GLOB", "只允许尾部 /** 目录递归;非法 glob: " + input)
    }
    const prefix = input.slice(0, -DIRECTORY_SCOPE_SUFFIX.length)
    const canonical = canonicalizeResourcePath(prefix)
    if (!canonical.ok) return scopeDeny(scopeCodeFromPath(canonical.code), canonical.detail)
    return { ok: true, scope: { kind: "directory", prefix: canonical.path } }
  }

  const canonical = canonicalizeResourcePath(input)
  if (!canonical.ok) return scopeDeny(scopeCodeFromPath(canonical.code), canonical.detail)
  return { ok: true, scope: { kind: "file", path: canonical.path } }
}

/** Deterministic canonical string form of a scope (for sorting/dedup/digest). */
export function canonicalScopeKey(scope: AuthorityScope): string {
  if (scope.kind === "repository-wide") return REPOSITORY_WIDE_SCOPE_TOKEN
  if (scope.kind === "file") return scope.path
  return scope.prefix + DIRECTORY_SCOPE_SUFFIX
}

/**
 * TASK 3 — segment-based containment.
 * Directory scope `docs/**` covers `docs` itself and every canonical path whose
 * segments start with the prefix segments. File scope = exact segment equality.
 * Repository-wide covers every canonical path.
 * Comparison is segment-based, never a string startsWith heuristic.
 */
export function authorityScopeCovers(scope: AuthorityScope, resource: CanonicalRelativePath): boolean {
  if (scope.kind === "repository-wide") return true
  const fileSegments = resource.split("/")
  if (scope.kind === "file") return resource === scope.path
  const prefixSegments = scope.prefix.split("/")
  if (fileSegments.length < prefixSegments.length) return false
  return prefixSegments.every((segment, index) => fileSegments[index] === segment)
}
