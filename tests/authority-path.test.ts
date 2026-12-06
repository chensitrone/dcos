import { describe, expect, it } from "vitest"
import { canonicalizeResourcePath, isCanonicalRelativePath } from "@/lib/authority/path"

const PASS_PATHS = [
  "docs/a.ts",
  "docs/a/b.ts",
  "docs-evil/a.ts",
  "docs2/a.ts",
  "documentation/a.ts",
  "a",
  "docs/a b.ts",
  "docs/.hidden",
  "docs/子目录/文件.ts",
]

const DENY_CASES: Array<{ input: string; code: string }> = [
  { input: "", code: "EMPTY_PATH" },
  { input: "   ", code: "EMPTY_PATH" },
  { input: "/docs/a.ts", code: "ABSOLUTE_PATH" },
  { input: "//server/share/x", code: "ABSOLUTE_PATH" },
  { input: "C:/repo/x", code: "WINDOWS_DRIVE_PATH" },
  { input: "C:\\repo\\x", code: "WINDOWS_DRIVE_PATH" },
  { input: "c:/repo/x", code: "WINDOWS_DRIVE_PATH" },
  { input: "\\\\server\\share\\x", code: "UNC_PATH" },
  { input: "docs\\a.ts", code: "BACKSLASH_IN_PATH" },
  { input: "docs/a\\b.ts", code: "BACKSLASH_IN_PATH" },
  { input: "docs/./a.ts", code: "DOT_SEGMENT" },
  { input: "./docs/a.ts", code: "DOT_SEGMENT" },
  { input: "docs/../secret.ts", code: "DOTDOT_SEGMENT" },
  { input: "../secret.ts", code: "DOTDOT_SEGMENT" },
  { input: "docs/..\\secret.ts", code: "BACKSLASH_IN_PATH" },
  { input: "docs\\..\\secret.ts", code: "BACKSLASH_IN_PATH" },
  { input: "a//b.ts", code: "EMPTY_SEGMENT" },
  { input: "a/", code: "EMPTY_SEGMENT" },
  { input: "/a", code: "ABSOLUTE_PATH" },
  { input: "docs/**", code: "GLOB_IN_RESOURCE" },
  { input: "docs/*.ts", code: "GLOB_IN_RESOURCE" },
  { input: "docs/?x", code: "GLOB_IN_RESOURCE" },
  { input: "docs/a\u0000b.ts", code: "CONTROL_CHARACTER_IN_PATH" },
]

function assertNoTraversalSemantics(path: string): void {
  const segments = path.split("/")
  expect(segments.every((segment) => segment !== "." && segment !== ".." && segment !== "")).toBe(true)
  expect(path.includes("\\")).toBe(false)
  expect(path.startsWith("/")).toBe(false)
  expect(/^[A-Za-z]:/.test(path)).toBe(false)
  expect(("repo/" + path).split("/").includes("..")).toBe(false)
}

describe("DCOS-AUTHORITY-PRIMITIVES-1 — TASK 1 canonical resource path", () => {
  it("TEST-PATH-1:合法 repository-relative 路径 canonicalize 通过且保持原样", () => {
    for (const input of PASS_PATHS) {
      const result = canonicalizeResourcePath(input)
      expect(result.ok, input).toBe(true)
      if (result.ok) {
        expect(result.path).toBe(input)
        expect(isCanonicalRelativePath(input)).toBe(true)
      }
    }
  })

  it("TEST-PATH-2:TASK 12 安全回归表——traversal/absolute/drive/UNC/backslash 全部拒绝", () => {
    for (const { input, code } of DENY_CASES) {
      const result = canonicalizeResourcePath(input)
      expect(result.ok, input).toBe(false)
      if (!result.ok) expect(result.code, input).toBe(code)
      expect(isCanonicalRelativePath(input)).toBe(false)
    }
  })

  it("TEST-PATH-3:幂等性 canonicalize(canonicalize(x)) === canonicalize(x)", () => {
    for (const input of PASS_PATHS) {
      const first = canonicalizeResourcePath(input)
      expect(first.ok).toBe(true)
      if (!first.ok) continue
      const second = canonicalizeResourcePath(first.path)
      expect(second.ok).toBe(true)
      if (second.ok) expect(second.path).toBe(first.path)
    }
  })

  it("TEST-PATH-4:canonical resource 不可能携带 traversal 语义", () => {
    for (const input of PASS_PATHS) {
      const result = canonicalizeResourcePath(input)
      if (result.ok) assertNoTraversalSemantics(result.path)
    }
  })
});
