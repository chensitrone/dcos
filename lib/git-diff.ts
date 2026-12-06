import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import projects from "@/data/projects.json"
import { COMPLETE_REVIEW_DIFF_LIMITS } from "@/lib/review/input-limits"
import type { FinalReviewChangedFile, FinalReviewDiffInput, Project } from "@/lib/types"

export { COMPLETE_REVIEW_DIFF_LIMITS } from "@/lib/review/input-limits"

const execFileAsync = promisify(execFile)

const MAX_CHANGED_FILES = 50
const MAX_SINGLE_FILE_BYTES = 512 * 1024
const MAX_TOTAL_DIFF_CHARS = 30 * 1024
const GIT_TIMEOUT_MS = 8000
const GIT_MAX_BUFFER = 1024 * 1024
const SKIPPED_DIRS = [".git", "node_modules", ".next", "dist", "build"]
const SECRET_FILE_PATTERNS = [
  /^\.env($|\.)/i,
  /(^|[\\/])\.env($|\.)/i,
  /secret/i,
  /token/i,
  /credential/i,
  /private[-_]?key/i,
  /api[-_]?key/i,
]

type CollectFinalReviewDiffInput = {
  projectId: string
  reportedModifiedFiles?: string[]
}

type CollectFinalReviewDiffFromRootInput = CollectFinalReviewDiffInput & {
  root: string
  range?: { baseCommit: string; headCommit: string }
}

function getRegisteredProject(projectId: string): Project | undefined {
  return (projects as Project[]).find((project) => project.id === projectId)
}

function getProjectRoot(project: Project) {
  const possiblePath = "projectLocalPath" in project && typeof project.projectLocalPath === "string" ? project.projectLocalPath : project.path
  return path.resolve(possiblePath)
}

function isInside(root: string, target: string) {
  const relative = path.relative(root, target)
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative))
}

function normalizeGitPath(filePath: string) {
  return filePath.replace(/\\/g, "/").trim()
}

function isSkippedPath(filePath: string) {
  const normalized = normalizeGitPath(filePath)
  const segments = normalized.split("/")
  return segments.some((segment) => SKIPPED_DIRS.includes(segment))
}

function isSecretLikePath(filePath: string) {
  const normalized = normalizeGitPath(filePath)
  return SECRET_FILE_PATTERNS.some((pattern) => pattern.test(normalized))
}

function safeRelativePath(root: string, filePath: string) {
  const normalized = normalizeGitPath(filePath)
  if (!normalized || normalized.includes("\0") || normalized.startsWith("/") || normalized.startsWith("../") || normalized.includes("/../")) {
    return null
  }

  const absolute = path.resolve(root, normalized)
  if (!isInside(root, absolute)) {
    return null
  }

  return normalized
}

async function runGit(root: string, args: string[]) {
  const { stdout } = await execFileAsync("git", ["-C", root, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  })
  return String(stdout ?? "").trimEnd()
}

function parsePorcelain(output: string): FinalReviewChangedFile[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const status = line.slice(0, 2).trim() || "changed"
      const rawPath = line.slice(3).trim()
      const renameTarget = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop() ?? rawPath : rawPath
      return { status, path: normalizeGitPath(renameTarget), safeToExpand: true }
    })
}

function parseNameStatus(output: string): Map<string, string> {
  const map = new Map<string, string>()
  output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .forEach((line) => {
      const parts = line.split(/\t+/)
      const status = parts[0] || "changed"
      const filePath = parts[parts.length - 1] || ""
      if (filePath) map.set(normalizeGitPath(filePath), status)
    })
  return map
}

async function canExpandFile(root: string, filePath: string) {
  const relative = safeRelativePath(root, filePath)
  if (!relative) return { ok: false, reason: "路径越界或非法，已跳过 diff 正文" }
  if (isSkippedPath(relative)) return { ok: false, reason: "构建产物或依赖目录，已跳过 diff 正文" }
  if (isSecretLikePath(relative)) return { ok: false, reason: "疑似密钥或环境配置文件，已跳过 diff 正文" }

  try {
    const stat = await fs.stat(path.join(root, relative))
    if (stat.size > MAX_SINGLE_FILE_BYTES) {
      return { ok: false, reason: "单文件超过 512KB，已跳过 diff 正文" }
    }
  } catch {
    // Deleted files may not exist on disk. Git can still provide a safe diff for them.
  }

  return { ok: true, reason: undefined }
}

function mergeChangedFiles(porcelainFiles: FinalReviewChangedFile[], nameStatus: Map<string, string>) {
  const byPath = new Map<string, FinalReviewChangedFile>()
  porcelainFiles.forEach((file) => {
    byPath.set(file.path, { ...file, status: nameStatus.get(file.path) ?? file.status })
  })
  nameStatus.forEach((status, filePath) => {
    if (!byPath.has(filePath)) byPath.set(filePath, { path: filePath, status, safeToExpand: true })
  })
  return Array.from(byPath.values())
}

function emptyDiff(
  input: CollectFinalReviewDiffFromRootInput,
  diffStat: string,
  warnings: string[],
): FinalReviewDiffInput {
  return {
    projectId: input.projectId,
    baseCommit: input.range?.baseCommit,
    headCommit: input.range?.headCommit,
    changedFiles: [],
    diffStat,
    truncated: false,
    warnings,
  }
}

function assertFullCommitHash(value: string, label: "baseCommit" | "headCommit"): void {
  if (!/^[0-9a-f]{40}$/i.test(value)) {
    throw new Error(`${label} 必须是完整 40 位 Git commit hash。`)
  }
}

async function assertCommitExists(root: string, commit: string, label: "baseCommit" | "headCommit"): Promise<void> {
  try {
    await runGit(root, ["cat-file", "-e", `${commit}^{commit}`])
  } catch {
    throw new Error(`${label} 不存在或不是 commit。`)
  }
}

async function assertAncestor(root: string, baseCommit: string, headCommit: string): Promise<void> {
  try {
    await runGit(root, ["merge-base", "--is-ancestor", baseCommit, headCommit])
  } catch {
    throw new Error("baseCommit 不是 headCommit 的祖先。")
  }
}

type CompleteChangedFile = FinalReviewChangedFile & { oldHash: string; newHash: string }
const ZERO_HASH = "0".repeat(40)

async function runCompleteGit(root: string, args: string[]): Promise<string> {
  let stdout: Buffer
  try {
    const result = await execFileAsync("git", ["-C", root, ...args], {
      encoding: "buffer", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true, shell: false,
    })
    stdout = result.stdout
  } catch {
    throw new Error("完整 Git 证据读取失败或超过字节上限，拒绝交审。")
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(stdout)
  } catch {
    throw new Error("Git 证据不是完整 UTF-8 文本，拒绝交审。")
  }
}

function parseCompleteFiles(root: string, raw: string): CompleteChangedFile[] {
  const records = raw.split("\0")
  if (records.pop() !== "" || records.length % 2 !== 0) throw new Error("Git 文件身份记录不完整。")
  const files: CompleteChangedFile[] = []
  for (let index = 0; index < records.length; index += 2) {
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AMD])$/.exec(records[index])
    const filePath = records[index + 1]
    if (!match || !filePath || /[\u0000-\u001f\u007f\\]/.test(filePath) ||
      safeRelativePath(root, filePath) !== filePath || isSkippedPath(filePath) || isSecretLikePath(filePath)) {
      throw new Error("Git 变更含无法完整展开的路径或文件身份，拒绝交审。")
    }
    const [, oldMode, newMode, oldHash, newHash, status] = match
    const oldRegular = ["100644", "100755"].includes(oldMode) && oldHash !== ZERO_HASH
    const newRegular = ["100644", "100755"].includes(newMode) && newHash !== ZERO_HASH
    if (!(status === "A" ? oldMode === "000000" && oldHash === ZERO_HASH && newRegular
      : status === "D" ? newMode === "000000" && newHash === ZERO_HASH && oldRegular
        : oldRegular && newRegular) || files.some((file) => file.path === filePath)) {
      throw new Error("Git 变更不是唯一的普通文本 blob A/M/D 身份，拒绝交审。")
    }
    files.push({ path: filePath, status, safeToExpand: true, oldHash, newHash })
  }
  if (!files.length || files.length > MAX_CHANGED_FILES) throw new Error("完整审查需要 1 至 50 个变更文件。")
  return files
}

function patchContent(diff: string): { headers: string[]; changes: string[]; additions: number; deletions: number } {
  const headers: string[] = []
  const changes: string[] = []
  let inHunk = false
  let oldRemaining = 0
  let newRemaining = 0
  let previousChanged = false
  let additions = 0
  let deletions = 0
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?:.*)$/.exec(line)
    if (hunk) {
      if (oldRemaining || newRemaining) throw new Error("Git 文本 hunk 缺少行。")
      inHunk = true
      oldRemaining = hunk[1] === undefined ? 1 : Number(hunk[1])
      newRemaining = hunk[2] === undefined ? 1 : Number(hunk[2])
      previousChanged = false
    } else if (!inHunk) {
      headers.push(line)
    } else if (line.startsWith("+") || line.startsWith("-")) {
      changes.push(line)
      if (line[0] === "+") { newRemaining--; additions++ } else { oldRemaining--; deletions++ }
      previousChanged = true
    } else if (line === "\\ No newline at end of file") {
      if (previousChanged) changes.push(line)
      previousChanged = false
    } else if (line.startsWith(" ")) {
      oldRemaining--
      newRemaining--
      previousChanged = false
    } else {
      throw new Error("Git 差异不是可完整核对的文本 hunk。")
    }
    if (oldRemaining < 0 || newRemaining < 0) throw new Error("Git 文本 hunk 行数不一致。")
  }
  if (oldRemaining || newRemaining || headers.filter((line) => line.startsWith("diff --git ")).length !== 1 ||
    /^(?:GIT binary patch|Binary files )/m.test(diff)) throw new Error("Git 差异含二进制或不完整文件正文。")
  return { headers, changes, additions, deletions }
}

/** Only unchanged context/hunk locations may differ; headers and ordered changed lines stay exact. */
export function assertReviewDiffContentEquivalent(full: string, compact: string): { additions: number; deletions: number } {
  const original = patchContent(full)
  const reduced = patchContent(compact)
  if (JSON.stringify(original) !== JSON.stringify(reduced)) {
    throw new Error("缩减上下文改变了 Git 文件身份或新增、删除行，拒绝交审。")
  }
  return { additions: original.additions, deletions: original.deletions }
}

function assertDiffBudget(value: string, chars: number, bytes: number, label: string): void {
  if (value.length > chars || Buffer.byteLength(value, "utf8") > bytes) {
    throw new Error(`${label} 完整证据超过字符或 UTF-8 字节上限，拒绝交审。`)
  }
}

/** Formal code review freezes complete U3 after checking it against complete U80 from the same commits. */
export async function collectCompleteFinalReviewDiffFromRoot(
  input: CollectFinalReviewDiffFromRootInput,
): Promise<FinalReviewDiffInput> {
  if (!input.range) throw new Error("完整审查必须绑定固定 Git 提交范围。")
  const root = path.resolve(input.root)
  const { baseCommit, headCommit } = input.range
  assertFullCommitHash(baseCommit, "baseCommit")
  assertFullCommitHash(headCommit, "headCommit")
  await assertCommitExists(root, baseCommit, "baseCommit")
  await assertCommitExists(root, headCommit, "headCommit")
  await assertAncestor(root, baseCommit, headCommit)
  const fixed = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--full-index", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/"]
  const range = [baseCommit, headCommit]
  const files = parseCompleteFiles(root, await runCompleteGit(root, [...fixed, "--raw", "-z", "--abbrev=40", ...range]))
  const numstat = (await runCompleteGit(root, [...fixed, "--numstat", "-z", ...range])).split("\0")
  if (numstat.pop() !== "" || numstat.length !== files.length) throw new Error("Git numstat 文件清单不完整。")
  const counts = new Map<string, { additions: number; deletions: number }>()
  for (const record of numstat) {
    const match = /^(\d+)\t(\d+)\t(.+)$/.exec(record)
    if (!match || counts.has(match[3]) || !files.some((file) => file.path === match[3])) {
      throw new Error("Git numstat 含二进制或不同文件身份，拒绝交审。")
    }
    counts.set(match[3], { additions: Number(match[1]), deletions: Number(match[2]) })
  }
  const fullParts: string[] = []
  const compactParts: string[] = []
  for (const file of files) {
    for (const hash of new Set([file.oldHash, file.newHash].filter((value) => value !== ZERO_HASH))) {
      const size = (await runCompleteGit(root, ["cat-file", "-s", hash])).trim()
      if (!/^\d+$/.test(size) || Number(size) > MAX_SINGLE_FILE_BYTES) throw new Error("受审 blob 超过 512KiB，拒绝交审。")
      const content = await runCompleteGit(root, ["cat-file", "blob", hash])
      if (content.includes("\0")) throw new Error("受审 blob 含二进制正文，拒绝交审。")
    }
    const args = [...range, "--", `:(literal)${file.path}`]
    const full = (await runCompleteGit(root, [...fixed, "--unified=80", ...args])).replace(/\n$/, "")
    const compact = (await runCompleteGit(root, [...fixed, "--unified=3", ...args])).replace(/\n$/, "")
    const lineCounts = assertReviewDiffContentEquivalent(full, compact)
    if (JSON.stringify(lineCounts) !== JSON.stringify(counts.get(file.path))) throw new Error("Git 文本新增、删除行与 numstat 不一致。")
    fullParts.push(`### ${file.status} ${file.path}\n${full}`)
    compactParts.push(`### ${file.status} ${file.path}\n${compact}`)
    assertDiffBudget(fullParts.join("\n\n"), COMPLETE_REVIEW_DIFF_LIMITS.fullChars, COMPLETE_REVIEW_DIFF_LIMITS.fullBytes, "U80")
    assertDiffBudget(compactParts.join("\n\n"), COMPLETE_REVIEW_DIFF_LIMITS.compactChars, COMPLETE_REVIEW_DIFF_LIMITS.compactBytes, "U3")
  }
  const full = fullParts.join("\n\n")
  const compact = compactParts.join("\n\n")
  // An exact per-path stat keeps long/Unicode paths visible instead of Git's display abbreviation.
  const diffStat = files.map((file) => {
    const count = counts.get(file.path)!
    return `${file.status}\t${file.path}\t+${count.additions}\t-${count.deletions}`
  }).join("\n")
  return {
    projectId: input.projectId, baseCommit, headCommit,
    changedFiles: files.map(({ path: filePath, status, safeToExpand }) => ({ path: filePath, status, safeToExpand })),
    diffStat, unifiedDiff: compact, truncated: false,
    warnings: [`完整 U80 与 U3 的全部文件身份、路径统计和有序新增/删除行已逐项核对；仅缩减未改上下文。U80 chars=${full.length}; utf8Bytes=${Buffer.byteLength(full, "utf8")}; sha256=${createHash("sha256").update(full, "utf8").digest("hex")}。冻结正文为完整 U3。`],
  }
}

export async function collectFinalReviewDiffFromRoot(
  input: CollectFinalReviewDiffFromRootInput,
): Promise<FinalReviewDiffInput> {
  const root = path.resolve(input.root)
  const normalizedInput = { ...input, root }
  const warnings: string[] = []

  try {
    const rootStat = await fs.stat(root)
    if (!rootStat.isDirectory()) throw new Error("项目根路径不是目录。")
  } catch {
    return emptyDiff(normalizedInput, "注册项目路径不可访问。", ["注册项目路径不可访问，未读取 Git diff。"])
  }

  try {
    if (input.range) {
      assertFullCommitHash(input.range.baseCommit, "baseCommit")
      assertFullCommitHash(input.range.headCommit, "headCommit")
      await assertCommitExists(root, input.range.baseCommit, "baseCommit")
      await assertCommitExists(root, input.range.headCommit, "headCommit")
      await assertAncestor(root, input.range.baseCommit, input.range.headCommit)
    }

    const rangeArgs = input.range ? [input.range.baseCommit, input.range.headCommit] : []
    const statusOutput = input.range ? "" : await runGit(root, ["status", "--porcelain"])
    const nameStatusOutput = await runGit(root, ["diff", "--name-status", ...rangeArgs])
    const diffStatOutput = await runGit(root, ["diff", "--stat", ...rangeArgs])

    const porcelainFiles = input.range ? [] : parsePorcelain(statusOutput)
    const nameStatus = parseNameStatus(nameStatusOutput)
    const allFiles = mergeChangedFiles(porcelainFiles, nameStatus)
      .map((file) => ({ ...file, path: safeRelativePath(root, file.path) ?? file.path }))
      .filter((file) => file.path && !file.path.includes("..") && !isSkippedPath(file.path))

    let truncated = false
    const limitedFiles = allFiles.slice(0, MAX_CHANGED_FILES)
    if (allFiles.length > MAX_CHANGED_FILES) {
      truncated = true
      warnings.push(`变更文件超过 ${MAX_CHANGED_FILES} 个，已截断文件清单。`)
    }

    const changedFiles: FinalReviewChangedFile[] = []
    const diffParts: string[] = []
    let usedChars = 0

    for (const file of limitedFiles) {
      const expand = await canExpandFile(root, file.path)
      const nextFile = { ...file, safeToExpand: expand.ok, reason: expand.reason }
      changedFiles.push(nextFile)

      if (!expand.ok) {
        warnings.push(`${file.path}: ${expand.reason}`)
        continue
      }

      const fileDiff = await runGit(root, ["diff", "--unified=80", ...rangeArgs, "--", file.path])
      if (!fileDiff.trim()) continue

      const remaining = MAX_TOTAL_DIFF_CHARS - usedChars
      if (remaining <= 0) {
        truncated = true
        continue
      }

      const chunk = fileDiff.length > remaining ? `${fileDiff.slice(0, remaining)}\n\n[diff truncated]` : fileDiff
      if (fileDiff.length > remaining) truncated = true
      diffParts.push(`### ${file.status} ${file.path}\n${chunk}`)
      usedChars += chunk.length
    }

    const reported = new Set((input.reportedModifiedFiles ?? []).map(normalizeGitPath).filter(Boolean))
    if (reported.size > 0) {
      const actual = new Set(changedFiles.map((file) => file.path))
      const mismatch = [...reported].some((file) => !actual.has(file)) || [...actual].some((file) => !reported.has(file))
      if (mismatch) warnings.push("工部上报文件与 Git 实际变更不完全一致，请重点核对。")
    }

    return {
      projectId: input.projectId,
      baseCommit: input.range?.baseCommit,
      headCommit: input.range?.headCommit,
      changedFiles,
      diffStat: diffStatOutput || (input.range ? "指定提交范围无可审查差异。" : "当前工作区无可审查差异。"),
      unifiedDiff: diffParts.join("\n\n") || undefined,
      truncated,
      warnings,
    }
  } catch (error) {
    return emptyDiff(
      normalizedInput,
      "Git diff 读取失败。",
      [error instanceof Error ? error.message : "Git diff 读取失败。"],
    )
  }
}

export async function collectFinalReviewDiff(input: CollectFinalReviewDiffInput): Promise<FinalReviewDiffInput> {
  const project = getRegisteredProject(input.projectId)

  if (!project) {
    return {
      projectId: input.projectId,
      changedFiles: [],
      diffStat: "未找到已注册项目，无法读取 Git diff。",
      truncated: false,
      warnings: ["projectId 未在 data/projects.json 注册。"],
    }
  }

  const root = getProjectRoot(project)
  return collectFinalReviewDiffFromRoot({ ...input, root })
}
