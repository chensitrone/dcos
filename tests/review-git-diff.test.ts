import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"

import { assertReviewDiffContentEquivalent, collectCompleteFinalReviewDiffFromRoot, collectFinalReviewDiffFromRoot, COMPLETE_REVIEW_DIFF_LIMITS } from "@/lib/git-diff"

const execFileAsync = promisify(execFile)

async function git(root: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", root, ...args], { windowsHide: true })
  return String(stdout).trim()
}

async function write(root: string, relativePath: string, content: string): Promise<void> {
  const target = path.join(root, relativePath)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content, "utf8")
}

async function commit(root: string, message: string): Promise<string> {
  await git(root, "add", "--all")
  await git(root, "commit", "-m", message)
  return git(root, "rev-parse", "HEAD")
}

describe("commit-range final review diff", { timeout: 30_000 }, () => {
  const created: string[] = []

  afterEach(async () => {
    await Promise.all(created.map((root) => rm(root, { recursive: true, force: true })))
    created.length = 0
  })

  async function createRepository(): Promise<{ root: string; baseCommit: string; headCommit: string }> {
    const root = await mkdtemp(path.join(tmpdir(), "dcos-review-git-"))
    created.push(root)
    await git(root, "init")
    await git(root, "config", "user.email", "codex@example.invalid")
    await git(root, "config", "user.name", "Codex Fixture")
    await write(root, "src/value.ts", "export const value = 1\n")
    const baseCommit = await commit(root, "base")
    await write(root, "src/value.ts", "export const value = 2\n")
    const headCommit = await commit(root, "[DCOS-AUTO-REVIEW-1B] change value")
    return { root, baseCommit, headCommit }
  }

  it("collects only the explicit commit range", async () => {
    const { root, baseCommit, headCommit } = await createRepository()
    const result = await collectFinalReviewDiffFromRoot({
      projectId: "fixture",
      root,
      range: { baseCommit, headCommit },
      reportedModifiedFiles: ["src/value.ts"],
    })

    expect(result.baseCommit).toBe(baseCommit)
    expect(result.headCommit).toBe(headCommit)
    expect(result.changedFiles.map((item) => item.path)).toEqual(["src/value.ts"])
    expect(result.diffStat).toContain("1 file changed")
    expect(result.unifiedDiff).toContain("export const value = 2")
  })

  it("fails closed when a commit object is missing", async () => {
    const { root, baseCommit } = await createRepository()
    const missing = "f".repeat(40)
    const result = await collectFinalReviewDiffFromRoot({
      projectId: "fixture",
      root,
      range: { baseCommit, headCommit: missing },
    })

    expect(result.changedFiles).toEqual([])
    expect(result.diffStat).toBe("Git diff 读取失败。")
    expect(result.warnings.join(" ")).toContain("commit")
  })

  it("fails closed when base is not an ancestor of head", async () => {
    const { root, baseCommit, headCommit } = await createRepository()
    await git(root, "checkout", "--detach", baseCommit)
    await write(root, "src/other.ts", "export const other = true\n")
    const otherCommit = await commit(root, "other branch")
    const result = await collectFinalReviewDiffFromRoot({
      projectId: "fixture",
      root,
      range: { baseCommit: headCommit, headCommit: otherCommit },
    })

    expect(result.changedFiles).toEqual([])
    expect(result.diffStat).toBe("Git diff 读取失败。")
    expect(result.warnings.join(" ")).toContain("祖先")
  })

  it("does not expand secret-like paths", async () => {
    const { root, headCommit } = await createRepository()
    await write(root, ".env.review", "API_KEY=do-not-expose\n")
    const secretCommit = await commit(root, "[DCOS-AUTO-REVIEW-1B] secret fixture")
    const result = await collectFinalReviewDiffFromRoot({
      projectId: "fixture",
      root,
      range: { baseCommit: headCommit, headCommit: secretCommit },
    })

    expect(result.changedFiles).toMatchObject([{ path: ".env.review", safeToExpand: false }])
    expect(result.unifiedDiff).toBeUndefined()
    expect(result.warnings.join(" ")).not.toContain("do-not-expose")
  })

  it("does not include later working-tree changes", async () => {
    const { root, baseCommit, headCommit } = await createRepository()
    await write(root, "src/value.ts", "export const value = 3\n")
    const result = await collectFinalReviewDiffFromRoot({
      projectId: "fixture",
      root,
      range: { baseCommit, headCommit },
    })

    expect(result.unifiedDiff).toContain("export const value = 2")
    expect(result.unifiedDiff).not.toContain("export const value = 3")
  })

  it("freezes full U3 beyond the old budgets with every extra path and last changed line", async () => {
    const { root } = await createRepository()
    const lines = Array.from({ length: 120 }, (_, index) => `${index}: ${"unchanged ".repeat(45)}`)
    await write(root, "src/context.ts", lines.join("\n") + "\n")
    const baseCommit = await commit(root, "context base")
    lines[60] = "CONTEXT-CHANGE-MUST-STAY"
    await write(root, "src/context.ts", lines.join("\n") + "\n")
    for (let index = 0; index < 8; index++) await write(root, `extra-${index}.ts`, `${"new evidence ".repeat(320)}\nLAST-${index}\n`)
    const headCommit = await commit(root, "complete review")
    const input = { projectId: "fixture", root, range: { baseCommit, headCommit } }
    const preview = await collectFinalReviewDiffFromRoot(input)
    expect(preview.truncated).toBe(true)
    const result = await collectCompleteFinalReviewDiffFromRoot(input)
    expect(result.truncated).toBe(false)
    expect(result.changedFiles).toHaveLength(9)
    expect(result.unifiedDiff!.length).toBeGreaterThan(30 * 1024)
    for (let index = 0; index < 8; index++) {
      expect(result.diffStat).toContain(`extra-${index}.ts`)
      expect(result.unifiedDiff).toContain(`+LAST-${index}`)
    }
    expect(result.unifiedDiff).toContain("+CONTEXT-CHANGE-MUST-STAY")
    expect(result.unifiedDiff).not.toContain("\n 0: unchanged")
    expect(result.warnings.join(" ")).toMatch(/U80 chars=\d+; utf8Bytes=\d+; sha256=[0-9a-f]{64}/)
    await write(root, "src/context.ts", "later dirty content\n")
    expect(await collectCompleteFinalReviewDiffFromRoot(input)).toEqual(result)
  })

  it("preserves deletion, addition, no-newline and mode-only file evidence", async () => {
    const { root, headCommit: baseCommit } = await createRepository()
    await rm(path.join(root, "src/value.ts"))
    await write(root, "src/added.ts", "ADDED-WITHOUT-NEWLINE")
    const headCommit = await commit(root, "delete and add")
    const result = await collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root, range: { baseCommit, headCommit } })
    expect(result.changedFiles.map((file) => [file.status, file.path])).toEqual([["A", "src/added.ts"], ["D", "src/value.ts"]])
    expect(result.unifiedDiff).toContain("-export const value = 2")
    expect(result.unifiedDiff).toContain("+ADDED-WITHOUT-NEWLINE\n\\ No newline at end of file")
    await git(root, "update-index", "--chmod=+x", "src/added.ts")
    await git(root, "commit", "-m", "mode only")
    const modeCommit = await git(root, "rev-parse", "HEAD")
    const mode = await collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root, range: { baseCommit: headCommit, headCommit: modeCommit } })
    expect(mode.diffStat).toContain("+0\t-0")
    expect(mode.unifiedDiff).toContain("new mode 100755")
  })

  it("checks exact headers, ordered changes and complete hunk counts before compacting", async () => {
    const { root, baseCommit } = await createRepository()
    await write(root, "src/value.ts", "REPLACED-NO-NEWLINE")
    const headCommit = await commit(root, "no newline")
    const full = await git(root, "diff", "--unified=80", baseCommit, headCommit, "--", "src/value.ts")
    const compact = await git(root, "diff", "--unified=3", baseCommit, headCommit, "--", "src/value.ts")
    expect(assertReviewDiffContentEquivalent(full, compact)).toEqual({ additions: 1, deletions: 1 })
    for (const altered of [
      compact.replace("+REPLACED", "+FORGED"),
      compact.replace("--- a/src/value.ts", "--- a/src/other.ts"),
      compact.replace("\\ No newline at end of file", " "),
      compact.replace("+REPLACED-NO-NEWLINE\n", ""),
    ]) expect(() => assertReviewDiffContentEquivalent(full, altered)).toThrow()
  })

  it.each(["secret", "skipped", "binary", "invalid-utf8", "oversize-blob", "file-count"] as const)(
    "rejects incomplete %s evidence instead of filtering or truncating", async (kind) => {
      const { root, headCommit: baseCommit } = await createRepository()
      if (kind === "secret") await write(root, ".env.review", "VALUE=MUST-NOT-LEAK\n")
      if (kind === "skipped") await write(root, "dist/generated.txt", "generated\n")
      if (kind === "binary") await write(root, "binary.dat", "binary\0content")
      if (kind === "invalid-utf8") await writeFile(path.join(root, "invalid.dat"), Buffer.from([0xff, 0xfe, 0x41]))
      if (kind === "oversize-blob") await write(root, "large.txt", "x".repeat(512 * 1024 + 1))
      if (kind === "file-count") for (let index = 0; index < 51; index++) await write(root, `many/${index}.txt`, "line\n")
      const headCommit = await commit(root, "negative fixture")
      await expect(collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root, range: { baseCommit, headCommit } })).rejects.toThrow()
    },
  )

  it("rejects symlink identities without relying on Windows symlink creation", async () => {
    const { root, headCommit: baseCommit } = await createRepository()
    const blob = await git(root, "rev-parse", `${baseCommit}:src/value.ts`)
    await git(root, "update-index", "--add", "--cacheinfo", `120000,${blob},linked.txt`)
    await git(root, "commit", "-m", "symlink identity")
    const headCommit = await git(root, "rev-parse", "HEAD")
    await expect(collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root, range: { baseCommit, headCommit } })).rejects.toThrow("blob")
  })

  it.each(["U80", "U3"] as const)("rejects the complete %s budget rather than slicing the last file", async (kind) => {
    const { root } = await createRepository()
    if (kind === "U80") {
      for (const file of ["large-context-a.txt", "large-context-b.txt"]) await write(root, file, Array.from({ length: 100 }, () => "x".repeat(3000)).join("\n") + "\n")
    }
    else await write(root, "anchor.txt", "budget fixture\n")
    const baseCommit = await commit(root, "budget base")
    if (kind === "U80") {
      for (const file of ["large-context-a.txt", "large-context-b.txt"]) await write(root, file, Array.from({ length: 100 }, (_, index) => index === 50 ? "CHANGED" : "x".repeat(3000)).join("\n") + "\n")
    }
    else await write(root, "large-addition.txt", "x".repeat(COMPLETE_REVIEW_DIFF_LIMITS.compactChars) + "\n")
    const headCommit = await commit(root, "budget change")
    await expect(collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root, range: { baseCommit, headCommit } })).rejects.toThrow(kind)
  })

  it("accepts every character at the exact complete U3 limit and rejects the next character", async () => {
    const { root, headCommit: baseCommit } = await createRepository()
    const file = "boundary.txt"
    await write(root, file, "x\n")
    const measuredCommit = await commit(root, "measure complete U3 boundary")
    const measured = await collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root, range: { baseCommit, headCommit: measuredCommit } })
    const content = "x".repeat(COMPLETE_REVIEW_DIFF_LIMITS.compactChars - measured.unifiedDiff!.length + 1)
    await write(root, file, `${content}\n`)
    const exactCommit = await commit(root, "exact complete U3 boundary")
    const exact = await collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root, range: { baseCommit, headCommit: exactCommit } })
    expect(exact.unifiedDiff!.length).toBe(288 * 1024)
    expect(exact.truncated).toBe(false)
    expect(exact.changedFiles).toEqual([{ path: file, status: "A", safeToExpand: true }])
    expect(exact.unifiedDiff).toContain(`+${content}`)
    await write(root, file, `${content}x\n`)
    const overflowCommit = await commit(root, "complete U3 boundary plus one")
    await expect(collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root, range: { baseCommit, headCommit: overflowCommit } })).rejects.toThrow("U3")
  })

  it("strict capture rejects a missing range or commit instead of returning empty success", async () => {
    const { root, baseCommit } = await createRepository()
    await expect(collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root })).rejects.toThrow("固定")
    await expect(collectCompleteFinalReviewDiffFromRoot({ projectId: "fixture", root, range: { baseCommit, headCommit: "f".repeat(40) } })).rejects.toThrow("commit")
  })
})
