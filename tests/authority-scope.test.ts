import { describe, expect, it } from "vitest"
import { authorityScopeCovers, canonicalScopeKey, parseAuthorityScope } from "@/lib/authority/path"
import { cpath } from "./helpers/authority-fixtures"

function parseScope(input: string) {
  const parsed = parseAuthorityScope(input)
  if (!parsed.ok) throw new Error(parsed.detail)
  return parsed.scope
}

const SCOPE_PASS: Array<{ input: string; kind: string }> = [
  { input: "@repository", kind: "repository-wide" },
  { input: "docs/a.ts", kind: "file" },
  { input: "docs/a/b.ts", kind: "file" },
  { input: "docs", kind: "file" },
  { input: "docs/**", kind: "directory" },
]

const SCOPE_DENY: Array<{ input: string; code: string }> = [
  { input: "", code: "EMPTY_SCOPE" },
  { input: "   ", code: "EMPTY_SCOPE" },
  { input: "/docs/a.ts", code: "ABSOLUTE_SCOPE" },
  { input: "C:/docs/a.ts", code: "WINDOWS_DRIVE_SCOPE" },
  { input: "C:\\docs\\a.ts", code: "WINDOWS_DRIVE_SCOPE" },
  { input: "\\\\server\\share", code: "UNC_SCOPE" },
  { input: "docs\\a.ts", code: "BACKSLASH_IN_SCOPE" },
  { input: "docs/./a.ts", code: "DOT_SEGMENT" },
  { input: "docs/../a.ts", code: "DOTDOT_SEGMENT" },
  { input: "../docs/a.ts", code: "DOTDOT_SEGMENT" },
  { input: "docs//a.ts", code: "EMPTY_SEGMENT" },
  { input: "docs/", code: "EMPTY_SEGMENT" },
  { input: "**", code: "INVALID_GLOB" },
  { input: "docs/*", code: "INVALID_GLOB" },
  { input: "docs/*.ts", code: "INVALID_GLOB" },
  { input: "docs/**/a.ts", code: "INVALID_GLOB" },
  { input: "docs/**.ts", code: "INVALID_GLOB" },
  { input: "@repository/**", code: "INVALID_SCOPE" },
  { input: "@repo", code: "INVALID_SCOPE" },
]

describe("DCOS-AUTHORITY-PRIMITIVES-1 — TASK 2 scope grammar", () => {
  it("TEST-SCOPE-1:合法 scope 解析为 typed representation", () => {
    for (const { input, kind } of SCOPE_PASS) {
      const parsed = parseAuthorityScope(input)
      expect(parsed.ok, input).toBe(true)
      if (parsed.ok) {
        expect(parsed.scope.kind).toBe(kind)
        if (kind === "file" && parsed.scope.kind === "file") expect(parsed.scope.path).toBe(input)
        if (kind === "directory" && parsed.scope.kind === "directory") expect(parsed.scope.prefix).toBe("docs")
      }
    }
  })

  it("TEST-SCOPE-2:非法/歧义 scope 全部拒绝", () => {
    for (const { input, code } of SCOPE_DENY) {
      const parsed = parseAuthorityScope(input)
      expect(parsed.ok, input).toBe(false)
      if (!parsed.ok) expect(parsed.code, input).toBe(code)
    }
  })

  it("TEST-SCOPE-3:canonicalScopeKey 确定且可排序", () => {
    expect(canonicalScopeKey(parseScope("@repository"))).toBe("@repository")
    expect(canonicalScopeKey(parseScope("docs/a.ts"))).toBe("docs/a.ts")
    expect(canonicalScopeKey(parseScope("docs/**"))).toBe("docs/**")
    const keys = ["docs/**", "docs/a.ts", "@repository"].sort()
    expect(keys).toEqual(["@repository", "docs/**", "docs/a.ts"])
  })
})

describe("DCOS-AUTHORITY-PRIMITIVES-1 — TASK 3 segment containment", () => {
  const docsDir = parseScope("docs/**")

  it("TEST-CONTAIN-1:directory scope docs/** 允许 docs/a.ts 与 docs/a/b.ts", () => {
    expect(authorityScopeCovers(docsDir, cpath("docs/a.ts"))).toBe(true)
    expect(authorityScopeCovers(docsDir, cpath("docs/a/b.ts"))).toBe(true)
    expect(authorityScopeCovers(docsDir, cpath("docs/a/b/c.ts"))).toBe(true)
  })

  it("TEST-CONTAIN-2:directory scope 基于 segments,拒绝前缀字符串攻击", () => {
    expect(authorityScopeCovers(docsDir, cpath("docs-evil/a.ts"))).toBe(false)
    expect(authorityScopeCovers(docsDir, cpath("docs2/a.ts"))).toBe(false)
    expect(authorityScopeCovers(docsDir, cpath("documentation/a.ts"))).toBe(false)
    expect(authorityScopeCovers(docsDir, cpath("doc/a.ts"))).toBe(false)
    expect(authorityScopeCovers(docsDir, cpath("docs-evil"))).toBe(false)
  })

  it("TEST-CONTAIN-3:traversal 输入在 canonicalize 层拒绝,containment 永不看到非 canonical path", () => {
    const traversal = ["../docs/a.ts", "docs/../secret.ts", "docs\\..\\secret.ts", "docs/..\\secret.ts", "C:\\repo\\x", "\\\\server\\share\\x"]
    for (const input of traversal) {
      const parsed = parseAuthorityScope(input)
      expect(parsed.ok, input).toBe(false)
    }
  })

  it("TEST-CONTAIN-4:file scope 精确匹配,directory 覆盖自身与后代,repository-wide 覆盖一切", () => {
    const file = parseScope("docs/a.ts")
    expect(authorityScopeCovers(file, cpath("docs/a.ts"))).toBe(true)
    expect(authorityScopeCovers(file, cpath("docs/a.tsx"))).toBe(false)
    expect(authorityScopeCovers(file, cpath("docs/a/b.ts"))).toBe(false)

    const nestedDir = parseScope("docs/b/**")
    expect(authorityScopeCovers(nestedDir, cpath("docs/b/x.ts"))).toBe(true)
    expect(authorityScopeCovers(nestedDir, cpath("docs/a.ts"))).toBe(false)
    expect(authorityScopeCovers(docsDir, cpath("docs"))).toBe(true)

    const repoWide = parseScope("@repository")
    expect(authorityScopeCovers(repoWide, cpath("anything/at/all.ts"))).toBe(true)
  })
});
