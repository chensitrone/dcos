import "server-only"

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import path from "node:path"

import { buildFinalReviewPrompt, type FinalReviewPromptContext } from "@/lib/final-review-prompt"
import { FIRST_DOCUMENT_PATHS } from "@/lib/review/document-verification"
import type { ReviewSnapshot } from "@/lib/review/types"
import type { CourtBoardItem } from "@/lib/types"

const DOCUMENT_CHECK = "dcos:first-document-diff-links-examples"
const FULL_HASH = /^[0-9a-f]{40}$/i

function git(snapshot: ReviewSnapshot, args: string[]): string {
  return execFileSync("git", ["-C", snapshot.repositoryRoot, ...args], {
    encoding: "utf8", timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
    windowsHide: true, shell: false,
  }).trimEnd()
}

/** Hunk positions/context may shrink; file headers and every changed line must remain identical. */
function changedContent(diff: string): { headers: string[]; changes: string[] } {
  const headers: string[] = []
  const changes: string[] = []
  let inHunk = false
  let previousChanged = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@ ")) {
      inHunk = true
      previousChanged = false
    } else if (!inHunk) {
      headers.push(line)
    } else if (line.startsWith("+") || line.startsWith("-")) {
      changes.push(line)
      previousChanged = true
    } else if (line === "\\ No newline at end of file") {
      if (previousChanged) changes.push(line)
      previousChanged = false
    } else if (line.startsWith(" ")) {
      previousChanged = false
    } else {
      throw new Error("文档审查差异不是可完整核对的 Git 文本 hunk。")
    }
  }
  return { headers, changes }
}

function compactDocumentDiff(snapshot: ReviewSnapshot): string {
  if (!path.isAbsolute(snapshot.repositoryRoot) || !FULL_HASH.test(snapshot.baseCommit) ||
    !FULL_HASH.test(snapshot.headCommit) || snapshot.projectId !== "digital-court-os" ||
    !snapshot.unifiedDiff || snapshot.warnings.some((warning) => warning.includes("截断"))) {
    throw new Error("文档审查需要完整、绑定固定提交范围的冻结证据。")
  }
  const frozenDigest = createHash("sha256").update([
    snapshot.baseCommit, snapshot.headCommit, snapshot.diffStat, snapshot.unifiedDiff,
  ].join("\n"), "utf8").digest("hex")
  if (frozenDigest !== snapshot.diffSha256) throw new Error("文档冻结证据 digest 不一致。")

  const fixedArgs = ["diff", "--no-ext-diff", "--no-textconv"]
  const raw = git(snapshot, [...fixedArgs, "--raw", "-z", "--no-renames", snapshot.baseCommit, snapshot.headCommit]).split("\0")
  const files: Array<{ path: string; status: string }> = []
  for (let index = 0; index < raw.length && raw[index]; index += 2) {
    const metadata = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(raw[index])
    const filePath = raw[index + 1]
    if (!metadata || !FIRST_DOCUMENT_PATHS.some((allowed) => allowed === filePath) ||
      !["A", "M"].includes(metadata[3]) || metadata[2] !== "100644" ||
      (metadata[3] === "M" ? metadata[1] !== "100644" : metadata[1] !== "000000")) {
      throw new Error("文档审查实际 Git 文件身份超出已检查的固定范围。")
    }
    files.push({ path: filePath, status: metadata[3] })
  }
  if (!files.length || files.length !== snapshot.changedFiles.length ||
    new Set(snapshot.changedFiles.map((file) => file.path)).size !== files.length || files.some((file) =>
      !snapshot.changedFiles.some((frozen) => frozen.path === file.path && frozen.status === file.status && frozen.safeToExpand && !frozen.reason))) {
    throw new Error("文档审查文件清单与冻结证据不一致。")
  }

  const full: string[] = []
  const compact: string[] = []
  for (const file of files) {
    const args = [snapshot.baseCommit, snapshot.headCommit, "--", file.path]
    const original = git(snapshot, [...fixedArgs, "--unified=80", ...args])
    const reduced = git(snapshot, [...fixedArgs, "--unified=3", ...args])
    if (!original || /^(?:GIT binary patch|Binary files )/m.test(original) ||
      JSON.stringify(changedContent(original)) !== JSON.stringify(changedContent(reduced))) {
      throw new Error("缩减上下文不能改变任何文档新增、删除行或文件身份。")
    }
    full.push(`### ${file.status} ${file.path}\n${original}`)
    compact.push(`### ${file.status} ${file.path}\n${reduced}`)
  }
  if (full.join("\n\n") !== snapshot.unifiedDiff ||
    git(snapshot, [...fixedArgs, "--stat", snapshot.baseCommit, snapshot.headCommit]) !== snapshot.diffStat) {
    throw new Error("文档冻结差异与真实固定 Git 提交范围不一致。")
  }
  return compact.join("\n\n")
}

function frozenPromptContext(snapshot: ReviewSnapshot, item: CourtBoardItem): FinalReviewPromptContext {
  const context: FinalReviewPromptContext = {
    taskId: snapshot.taskId, projectId: snapshot.projectId, projectName: item.project ?? snapshot.projectId,
    title: item.title, description: item.body,
    modifiedFiles: snapshot.changedFiles.map((file) => file.path),
    reportedModifiedFiles: snapshot.changedFiles.map((file) => file.path), riskLevel: "高",
    snapshotId: snapshot.snapshotId, verification: snapshot.verification,
    diff: {
      projectId: snapshot.projectId, baseCommit: snapshot.baseCommit, headCommit: snapshot.headCommit,
      changedFiles: snapshot.changedFiles, diffStat: snapshot.diffStat, unifiedDiff: snapshot.unifiedDiff,
      truncated: snapshot.warnings.some((warning) => warning.includes("截断")), warnings: snapshot.warnings,
    },
  }
  return context
}

/** Generic review reads only frozen evidence; no repository access or context reduction occurs here. */
export function buildCompleteCodeReviewPrompt(snapshot: ReviewSnapshot, item: CourtBoardItem): string {
  if (!FULL_HASH.test(snapshot.baseCommit) || !FULL_HASH.test(snapshot.headCommit) ||
    !snapshot.unifiedDiff || !snapshot.diffStat.trim() ||
    snapshot.verification.some((check) => check.commandId === DOCUMENT_CHECK)) {
    throw new Error("代码终审需要完整的冻结证据，不能使用固定文档检查范围。")
  }
  const digest = createHash("sha256").update([
    snapshot.baseCommit, snapshot.headCommit, snapshot.diffStat, snapshot.unifiedDiff,
  ].join("\n"), "utf8").digest("hex")
  if (digest !== snapshot.diffSha256) throw new Error("代码冻结证据 digest 不一致。")
  return buildFinalReviewPrompt(frozenPromptContext(snapshot, item), { requireCompleteDiff: true })
}

/** The fixed first-document profile keeps its existing U80 snapshot and checked U3 presentation. */
export function buildDocumentAwareReviewPrompt(snapshot: ReviewSnapshot, item: CourtBoardItem): string {
  if (!snapshot.verification.some((check) => check.commandId === DOCUMENT_CHECK)) return buildCompleteCodeReviewPrompt(snapshot, item)
  const context = frozenPromptContext(snapshot, item)
  if (snapshot.verification.length !== 1 || snapshot.verification[0].commandId !== DOCUMENT_CHECK || snapshot.verification[0].exitCode !== 0) {
    throw new Error("文档审查只能使用已通过的固定文档检查。")
  }
  const compact = compactDocumentDiff(snapshot)
  const prompt = buildFinalReviewPrompt({
    ...context,
    diff: {
      ...context.diff!, unifiedDiff: compact, truncated: false,
      warnings: [...snapshot.warnings, `文档审查使用同一固定提交范围的 Git unified=3 差异，仅缩减未改上下文；所有新增/删除行和文件身份已逐项核对。完整 unified=80 冻结快照保留，diffSha256=${snapshot.diffSha256}。`],
    },
  })
  const escaped = compact.trim().replace(/<\/untrusted_diff>/gi, "<\\/untrusted_diff>")
  if (!prompt.includes(`<untrusted_diff>\n${escaped}\n</untrusted_diff>`)) {
    throw new Error("完整文档改动仍超过审查 Prompt 上限，拒绝截断后开审。")
  }
  return prompt
}
