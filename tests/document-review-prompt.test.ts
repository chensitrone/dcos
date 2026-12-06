import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { buildFinalReviewPrompt, COMPLETE_FINAL_REVIEW_PROMPT_LIMITS } from "@/lib/final-review-prompt"
import { collectCompleteFinalReviewDiffFromRoot, collectFinalReviewDiffFromRoot } from "@/lib/git-diff"
import { buildDocumentAwareReviewPrompt } from "@/lib/review/document-prompt"
import { runFirstDocumentVerification } from "@/lib/review/document-verification"
import type { ReviewSnapshot } from "@/lib/review/types"
import type { CourtBoardItem } from "@/lib/types"

const TASK = "TASK-DOCUMENT-PROMPT-TEST"
const item: CourtBoardItem = {
  id: TASK, threadId: "thread-doc", projectId: "digital-court-os", project: "DCOS", type: "task", status: "review_pending",
  fromOfficialId: "secretariat", toOfficialId: "works", title: "Read-session guide", body: "Only the guide and an appended status record.",
  createdAt: "2026-10-10T01:00:00.000Z", updatedAt: "2026-10-10T02:00:00.000Z", comments: [],
}

function digest(snapshot: ReviewSnapshot): string {
  return createHash("sha256").update([snapshot.baseCommit, snapshot.headCommit, snapshot.diffStat, snapshot.unifiedDiff ?? ""].join("\n"), "utf8").digest("hex")
}

describe("frozen document review prompt", { timeout: 30_000 }, () => {
  let root: string
  function git(...args: string[]): string {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true, shell: false, timeout: 10_000 }).trimEnd()
  }
  function commit(): string {
    git("add", "--all")
    git("-c", "user.name=Document prompt test", "-c", "user.email=doc-test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", `docs: fixture [${TASK}]`)
    return git("rev-parse", "HEAD")
  }
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "dcos-document-prompt-"))
    await mkdir(path.join(root, "docs"))
    git("init")
  })
  afterEach(async () => {
    const relative = path.relative(tmpdir(), root)
    if (path.isAbsolute(relative) || relative.startsWith("..") || !relative.startsWith("dcos-document-prompt-")) throw new Error("Unexpected temporary repository path")
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })

  async function freeze(options: { history?: string; append?: string; previousGuide?: string; guide?: string; outside?: boolean } = {}): Promise<ReviewSnapshot> {
    const history = options.history ?? "# Status\n\nExisting record.\n"
    await writeFile(path.join(root, "docs/status.md"), history)
    await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: {} }))
    if (options.previousGuide !== undefined) await writeFile(path.join(root, "docs/dcos-read-session-quickstart.md"), options.previousGuide)
    const baseCommit = commit()
    await writeFile(path.join(root, "docs/status.md"), `${history}\n${options.append ?? `Task ${TASK}: EOF-APPEND-MUST-BE-REVIEWED.\n`}`)
    await writeFile(path.join(root, "docs/dcos-read-session-quickstart.md"), options.guide ?? "# Read session\n\nNew guide line must be reviewed.\n")
    if (options.outside) await writeFile(path.join(root, "outside.md"), "Unauthorized extra path.\n")
    const headCommit = commit()
    const evidence = await collectFinalReviewDiffFromRoot({ projectId: "digital-court-os", root, range: { baseCommit, headCommit } })
    expect(evidence.truncated).toBe(false)
    const verification = await runFirstDocumentVerification({ root, baseCommit, headCommit, taskId: TASK, evidence })
    const snapshot: ReviewSnapshot = {
      schemaVersion: 1, snapshotId: `${TASK}-${headCommit}`, taskId: TASK, projectId: "digital-court-os", sessionId: "doc-session",
      repositoryRoot: root, branch: "fixture", baseCommit, headCommit, commits: [], changedFiles: evidence.changedFiles,
      diffStat: evidence.diffStat, unifiedDiff: evidence.unifiedDiff, diffSha256: "", verification, warnings: [], createdAt: "2026-10-10T03:00:00.000Z",
    }
    snapshot.diffSha256 = digest(snapshot)
    return snapshot
  }

  it("keeps every actual change including the last append when old context exceeds the prompt budget", async () => {
    const history = Array.from({ length: 120 }, (_, index) => `Historical line ${index}: ${"unchanged history ".repeat(18)}\n`).join("")
    const snapshot = await freeze({ history })
    expect(snapshot.verification[0].exitCode).toBe(0)
    expect(snapshot.unifiedDiff!.length).toBeGreaterThan(24_000)
    const frozen = JSON.stringify(snapshot)
    const prompt = buildDocumentAwareReviewPrompt(snapshot, item)
    expect(prompt.length).toBeLessThan(24_000)
    expect(prompt).toContain("+New guide line must be reviewed.")
    expect(prompt).toContain(`+Task ${TASK}: EOF-APPEND-MUST-BE-REVIEWED.`)
    expect(prompt).toContain("所有新增/删除行和文件身份已逐项核对")
    expect(prompt).toContain(snapshot.diffSha256)
    expect(prompt).not.toContain("[unified diff truncated by DCOS]")
    expect(JSON.stringify(snapshot)).toBe(frozen)
  })

  it("preserves deletions, additions, file headers and no-newline evidence from real commits", async () => {
    const snapshot = await freeze({ previousGuide: "# Guide\n\nOld instruction.\n", guide: "# Guide\n\nReplacement instruction." })
    expect(snapshot.verification[0].exitCode).toBe(0)
    const prompt = buildDocumentAwareReviewPrompt(snapshot, item)
    expect(prompt).toContain("-Old instruction.")
    expect(prompt).toContain("+Replacement instruction.")
    expect(prompt).toContain("\\ No newline at end of file")
    expect(prompt).toContain("--- a/docs/dcos-read-session-quickstart.md")
    expect(prompt).toContain("+++ b/docs/dcos-read-session-quickstart.md")
  })

  it("rejects frozen digest, diff, stat and file-identity mismatches", async () => {
    const original = await freeze()
    expect(() => buildDocumentAwareReviewPrompt({ ...original, diffSha256: "0".repeat(64) }, item)).toThrow("digest")
    for (const patch of [
      { unifiedDiff: original.unifiedDiff!.replace("+New guide", "+Forged guide") },
      { diffStat: `${original.diffStat}\nForged stat` },
      { changedFiles: original.changedFiles.map((file) => ({ ...file, status: "D" })) },
      { changedFiles: original.changedFiles.map((file) => ({ ...file, safeToExpand: false })) },
    ]) {
      const altered = { ...original, ...patch }
      altered.diffSha256 = digest(altered)
      expect(() => buildDocumentAwareReviewPrompt(altered, item)).toThrow(/冻结|文件清单/)
    }
    expect(() => buildDocumentAwareReviewPrompt({ ...original, warnings: ["diff 已截断"] }, item)).toThrow("完整")
  })

  it("rejects a forged document-check success that includes an out-of-scope Git file", async () => {
    const snapshot = await freeze({ outside: true })
    expect(snapshot.verification[0].exitCode).not.toBe(0)
    snapshot.verification[0].exitCode = 0 // Untrusted success claim cannot replace the actual Git scope check.
    expect(() => buildDocumentAwareReviewPrompt(snapshot, item)).toThrow("固定范围")
  })

  it("fails closed when the actual changed lines themselves exceed the prompt budget", async () => {
    const snapshot = await freeze({ guide: `# Guide\n\n${"Complete new evidence. ".repeat(1150)}\n` })
    expect(snapshot.verification[0].exitCode).toBe(0)
    expect(() => buildDocumentAwareReviewPrompt(snapshot, item)).toThrow("拒绝截断后开审")
  })

  it("does not fall back to a truncating prompt for a failed or mixed document profile", async () => {
    const snapshot = await freeze()
    expect(() => buildDocumentAwareReviewPrompt({ ...snapshot, verification: [{ ...snapshot.verification[0], exitCode: 1 }] }, item)).toThrow("已通过")
    expect(() => buildDocumentAwareReviewPrompt({ ...snapshot, verification: [...snapshot.verification, { ...snapshot.verification[0], commandId: "test" }] }, item)).toThrow("已通过")
  })

  it("keeps the full generic prompt without repository reads or mutation", async () => {
    const snapshot = await freeze()
    snapshot.repositoryRoot = "missing-repository"
    snapshot.verification = [{ ...snapshot.verification[0], commandId: "typecheck" }]
    snapshot.unifiedDiff = "ordinary code evidence ".repeat(1400)
    snapshot.diffSha256 = digest(snapshot)
    const frozen = JSON.stringify(snapshot)
    const expected = buildFinalReviewPrompt({
      taskId: snapshot.taskId, projectId: snapshot.projectId, projectName: item.project ?? snapshot.projectId,
      title: item.title, description: item.body, modifiedFiles: snapshot.changedFiles.map((file) => file.path),
      reportedModifiedFiles: snapshot.changedFiles.map((file) => file.path), riskLevel: "高",
      snapshotId: snapshot.snapshotId, verification: snapshot.verification,
      diff: { projectId: snapshot.projectId, baseCommit: snapshot.baseCommit, headCommit: snapshot.headCommit,
        changedFiles: snapshot.changedFiles, diffStat: snapshot.diffStat, unifiedDiff: snapshot.unifiedDiff,
        truncated: false, warnings: snapshot.warnings },
    }, { requireCompleteDiff: true })
    expect(buildDocumentAwareReviewPrompt(snapshot, item)).toBe(expected)
    expect(expected.length).toBeGreaterThan(24_000)
    expect(expected).toContain(snapshot.unifiedDiff)
    expect(expected).not.toContain("[unified diff truncated by DCOS]")
    expect(JSON.stringify(snapshot)).toBe(frozen)
    expect(() => buildDocumentAwareReviewPrompt({ ...snapshot, diffSha256: "0".repeat(64) }, item)).toThrow("digest")
    expect(() => buildDocumentAwareReviewPrompt({ ...snapshot, warnings: ["diff 已截断"] }, item)).toThrow("完整")
    const tooLarge = { ...snapshot, unifiedDiff: "x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters) }
    tooLarge.diffSha256 = digest(tooLarge)
    expect(() => buildDocumentAwareReviewPrompt(tooLarge, item)).toThrow("拒绝截断后开审")
  })

  it("builds a complete generic prompt from real U3 evidence after the repository disappears", async () => {
    const snapshot = await freeze()
    const evidence = await collectCompleteFinalReviewDiffFromRoot({ projectId: snapshot.projectId, root, range: { baseCommit: snapshot.baseCommit, headCommit: snapshot.headCommit } })
    snapshot.changedFiles = evidence.changedFiles
    snapshot.diffStat = evidence.diffStat
    snapshot.unifiedDiff = evidence.unifiedDiff
    snapshot.warnings = evidence.warnings
    snapshot.diffSha256 = digest(snapshot)
    snapshot.verification = [{ ...snapshot.verification[0], commandId: "typecheck" }]
    const first = buildDocumentAwareReviewPrompt(snapshot, item)
    const frozen = JSON.stringify(snapshot)
    await rm(path.join(root, ".git"), { recursive: true, force: true })
    expect(buildDocumentAwareReviewPrompt(snapshot, item)).toBe(first)
    expect(first).toContain(snapshot.unifiedDiff)
    expect(first).toContain("+New guide line must be reviewed.")
    expect(JSON.stringify(snapshot)).toBe(frozen)
  })
})
