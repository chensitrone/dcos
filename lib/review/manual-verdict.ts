import "server-only"

import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"

import projects from "@/data/projects.json"
import { toIsoSecondsBeijing } from "@/lib/court-board"
import {
  courtBoardStore,
  CourtBoardStoreError,
  type CourtBoardStore,
} from "@/lib/court-board-store"
import type { Comment, CourtBoardItem, CourtBoardStatus, Project } from "@/lib/types"

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 10_000
const GIT_MAX_BUFFER = 8 * 1024 * 1024

const FULL_HASH = /^[0-9a-f]{40}$/i
const VERDICTS = new Set<Comment["verdict"]>(["通过", "打回", "升级"])
const VERDICT_TO_STATUS: Record<NonNullable<Comment["verdict"]>, CourtBoardStatus> = {
  通过: "done",
  打回: "review_pending",
  升级: "needs_human",
}
const MAX_BODY_LENGTH = 10_000
const MAX_ROLE_LENGTH = 50
const MAX_TASK_ID_LENGTH = 100
const MAX_CHANGED_FILES_IN_COMMENT = 30
const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/
const IDEMPOTENCY_LABEL = "幂等键："
const EVIDENCE_SCHEMA_VERSION = "dcos.manual-verdict.evidence.v1"

export class ManualVerdictError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = "ManualVerdictError"
  }
}

function fail(code: string, status: number, message: string): never {
  throw new ManualVerdictError(code, status, message)
}

async function runGit(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", root, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
    shell: false,
  })
  return String(stdout ?? "").trimEnd()
}

async function runGitAllowFailure(root: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  try {
    return { ok: true, output: await runGit(root, args) }
  } catch {
    return { ok: false, output: "" }
  }
}

export type ManualVerdictCommit = {
  hash: string
  subject: string
}

/** 全部字段均由服务端 Git 重算，调用方不能自报。 */
export type ManualVerdictEvidence = {
  schemaVersion: string
  taskId: string
  projectId: string
  baseCommit: string
  headCommit: string
  gitRange: string
  commits: ManualVerdictCommit[]
  files: number
  additions: number
  deletions: number
  changedFiles: string[]
  rawDiffSha256: string
  evidenceSha256: string
}

export type ManualVerdictInput = {
  taskId: string
  headCommit: string
  verdict: NonNullable<Comment["verdict"]>
  role: string
  body: string
}

export type ManualVerdictOutcome =
  | { reused: false; item: CourtBoardItem; comment: Comment; evidence: ManualVerdictEvidence }
  | { reused: true; item: CourtBoardItem }

export type ManualVerdictService = {
  ingest(input: ManualVerdictInput): Promise<ManualVerdictOutcome>
}

export type ManualVerdictDeps = {
  boardStore: CourtBoardStore
  resolveProjectRoot(projectId: string): string | null
  resolveTaskRange(root: string, taskId: string, headCommit: string): Promise<{
    baseCommit: string
    commits: ManualVerdictCommit[]
  }>
  collectEvidence(root: string, range: {
    taskId: string
    projectId: string
    baseCommit: string
    headCommit: string
    commits: ManualVerdictCommit[]
  }): Promise<ManualVerdictEvidence>
  now(): Date
}

function resolveProjectRoot(projectId: string): string | null {
  const project = (projects as Project[]).find((candidate) => candidate.id === projectId)
  if (!project) return null
  return path.resolve(project.projectLocalPath ?? project.path)
}

/**
 * 从 headCommit 沿 first-parent 向后收集连续带 [taskId] 的提交。
 * 第一条不带任务标记的提交即为 base；禁止把 merge commit 混入人工审查范围。
 */
async function gitResolveTaskRange(
  root: string,
  taskId: string,
  headCommit: string,
): Promise<{ baseCommit: string; commits: ManualVerdictCommit[] }> {
  const exists = await runGitAllowFailure(root, ["cat-file", "-e", `${headCommit}^{commit}`])
  if (!exists.ok) fail("manual-verdict-evidence", 422, `headCommit ${headCommit} 在仓库中不存在。`)

  const reachable = await runGitAllowFailure(root, ["merge-base", "--is-ancestor", headCommit, "HEAD"])
  if (!reachable.ok) fail("manual-verdict-evidence", 422, "headCommit 不在当前 HEAD 的祖先链上。")

  const output = await runGit(root, ["log", "--first-parent", "--format=%H%x00%P%x00%s", headCommit])
  const marker = `[${taskId}]`
  const newestFirst: ManualVerdictCommit[] = []
  let baseCommit = ""

  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const [hash = "", parents = "", ...subjectParts] = line.split("\u0000")
    const subject = subjectParts.join("\u0000")
    if (!subject.includes(marker)) break
    const parentHashes = parents.split(/\s+/).filter(Boolean)
    if (parentHashes.length !== 1) {
      fail("manual-verdict-evidence", 422, `任务提交 ${hash} 不是单父提交，无法确定受审范围。`)
    }
    newestFirst.push({ hash, subject })
    baseCommit = parentHashes[0]
  }

  if (newestFirst.length === 0 || !baseCommit) {
    fail("manual-verdict-evidence", 422, `headCommit 未形成连续的 ${marker} 任务提交范围。`)
  }
  return { baseCommit, commits: newestFirst.reverse() }
}

async function gitCollectEvidence(
  root: string,
  range: {
    taskId: string
    projectId: string
    baseCommit: string
    headCommit: string
    commits: ManualVerdictCommit[]
  },
): Promise<ManualVerdictEvidence> {
  const numstat = await runGit(root, ["diff", "--numstat", range.baseCommit, range.headCommit])
  const rawDiff = await runGit(root, ["diff", "--binary", range.baseCommit, range.headCommit])
  let additions = 0
  let deletions = 0
  const changedFiles: string[] = []

  for (const line of numstat.split(/\r?\n/).filter(Boolean)) {
    const match = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/)
    if (!match) continue
    if (match[1] !== "-") additions += Number(match[1])
    if (match[2] !== "-") deletions += Number(match[2])
    changedFiles.push(match[3].replace(/\\/g, "/"))
  }
  if (changedFiles.length === 0 || !rawDiff.trim()) {
    fail("manual-verdict-evidence", 422, "服务端重算的任务提交范围没有可审查差异。")
  }

  const rawDiffSha256 = createHash("sha256").update(rawDiff, "utf8").digest("hex")
  const evidenceSha256 = createManualVerdictEvidenceDigest({
    ...range,
    rawDiffSha256,
    changedFiles,
  })
  return {
    ...range,
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    gitRange: `${range.baseCommit}..${range.headCommit}`,
    files: changedFiles.length,
    additions,
    deletions,
    changedFiles,
    rawDiffSha256,
    evidenceSha256,
  }
}

export function createManualVerdictEvidenceDigest(input: {
  taskId: string
  projectId: string
  baseCommit: string
  headCommit: string
  commits: ManualVerdictCommit[]
  rawDiffSha256: string
  changedFiles: string[]
}): string {
  const canonicalEvidence = JSON.stringify({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    taskId: input.taskId,
    projectId: input.projectId,
    baseCommit: input.baseCommit,
    headCommit: input.headCommit,
    gitRange: `${input.baseCommit}..${input.headCommit}`,
    commitShas: input.commits.map((commit) => commit.hash),
    rawDiffSha256: input.rawDiffSha256,
    changedFiles: input.changedFiles,
  })
  return createHash("sha256").update(canonicalEvidence, "utf8").digest("hex")
}

function validateInput(input: ManualVerdictInput): void {
  if (!FULL_HASH.test(input.headCommit)) {
    fail("manual-verdict-invalid", 400, "headCommit 必须是完整 40 位 Git commit hash。")
  }
  if (!VERDICTS.has(input.verdict)) {
    fail("manual-verdict-invalid", 400, "verdict 必须是 通过/打回/升级。")
  }
  if (!input.taskId.trim() || input.taskId.length > MAX_TASK_ID_LENGTH) {
    fail("manual-verdict-invalid", 400, `taskId 必须非空且不超过 ${MAX_TASK_ID_LENGTH} 字符。`)
  }
  if (!input.role.trim() || input.role.length > MAX_ROLE_LENGTH) {
    fail("manual-verdict-invalid", 400, `role 必须非空且不超过 ${MAX_ROLE_LENGTH} 字符。`)
  }
  if (!input.body.trim() || input.body.length > MAX_BODY_LENGTH) {
    fail("manual-verdict-invalid", 400, `body 必须非空且不超过 ${MAX_BODY_LENGTH} 字符。`)
  }
  if (input.body.includes(IDEMPOTENCY_LABEL)) {
    fail("manual-verdict-invalid", 400, "body 不允许包含服务端保留的幂等键标签。")
  }
  if (FORBIDDEN_CHARS.test(input.taskId) || FORBIDDEN_CHARS.test(input.role) || FORBIDDEN_CHARS.test(input.body)) {
    fail("manual-verdict-invalid", 400, "taskId/role/body 含控制字符或 U+FFFD，拒绝写入以保护审计链。")
  }
}

function reviewDecisionKey(taskId: string, headCommit: string): string {
  return `${taskId}|${headCommit}`
}

function findReviewDecision(comments: Comment[] | undefined, key: string): Comment | undefined {
  const marker = `${IDEMPOTENCY_LABEL}${key}`
  return (comments ?? []).find(
    (comment) => comment.type === "审核" && comment.body.split(/\r?\n/).includes(marker),
  )
}

function evidenceBody(input: ManualVerdictInput, evidence: ManualVerdictEvidence, key: string): string {
  const changedList = evidence.changedFiles
    .slice(0, MAX_CHANGED_FILES_IN_COMMENT)
    .map((file) => `- ${file}`)
    .join("\n")
  const overflow = evidence.changedFiles.length > MAX_CHANGED_FILES_IN_COMMENT
    ? `\n…（共 ${evidence.changedFiles.length} 个变更文件，仅列前 ${MAX_CHANGED_FILES_IN_COMMENT} 个）`
    : ""
  const commits = evidence.commits.map((commit) => `- ${commit.hash} ${commit.subject}`).join("\n")
  return [
    `【人工御史结论·${input.verdict}】`,
    input.body,
    "",
    "【服务端重算证据】",
    `baseCommit：${evidence.baseCommit}`,
    `headCommit：${evidence.headCommit}`,
    `连续任务提交：${evidence.commits.length}`,
    commits,
    `变更范围：${evidence.files} 个文件，+${evidence.additions} / -${evidence.deletions}`,
    `证据版本：${evidence.schemaVersion}`,
    `Git 范围：${evidence.gitRange}`,
    `rawDiffSha256：${evidence.rawDiffSha256}`,
    `evidenceSha256：${evidence.evidenceSha256}`,
    changedList,
    overflow,
    "",
    `${IDEMPOTENCY_LABEL}${key}`,
  ].join("\n")
}

export function createManualVerdictService(deps: ManualVerdictDeps): ManualVerdictService {
  return {
    async ingest(input) {
      validateInput(input)
      const normalizedInput: ManualVerdictInput = {
        ...input,
        headCommit: input.headCommit.toLowerCase(),
      }

      const items = await deps.boardStore.read()
      const item = items.find((candidate) => candidate.id === normalizedInput.taskId)
      if (!item) fail("manual-verdict-not-found", 404, "未找到对应议事厅工单。")

      const key = reviewDecisionKey(normalizedInput.taskId, normalizedInput.headCommit)
      const existingDecision = findReviewDecision(item.comments, key)
      if (existingDecision) {
        if (existingDecision.verdict === normalizedInput.verdict) return { reused: true, item }
        fail("manual-verdict-conflict", 409, "同一 taskId + headCommit 已存在相反审核结论。")
      }
      if (item.status !== "review_pending") {
        fail("manual-verdict-state", 409, `工单当前状态为 ${item.status}，只有 review_pending 可以写入终审结论。`)
      }

      const root = deps.resolveProjectRoot(item.projectId ?? "digital-court-os")
      if (!root) fail("manual-verdict-invalid", 400, `projectId ${item.projectId} 未在注册项目表中。`)

      const range = await deps.resolveTaskRange(root, normalizedInput.taskId, normalizedInput.headCommit)
      const evidence = await deps.collectEvidence(root, {
        taskId: normalizedInput.taskId,
        projectId: item.projectId ?? "digital-court-os",
        ...range,
        headCommit: normalizedInput.headCommit,
      })
      const comment: Comment = {
        ts: toIsoSecondsBeijing(deps.now()),
        role: normalizedInput.role,
        type: "审核",
        verdict: normalizedInput.verdict,
        body: evidenceBody(normalizedInput, evidence, key),
      }

      try {
        const outcome = await deps.boardStore.appendReviewVerdictAndTransition({
          taskId: normalizedInput.taskId,
          comment,
          nextStatus: VERDICT_TO_STATUS[normalizedInput.verdict],
          idempotencyKey: key,
        })
        return outcome.reused
          ? { reused: true, item: outcome.item }
          : { reused: false, item: outcome.item, comment, evidence }
      } catch (error) {
        if (error instanceof CourtBoardStoreError) {
          fail("manual-verdict-state", 409, error.message)
        }
        throw error
      }
    },
  }
}

export function createDefaultManualVerdictDeps(): ManualVerdictDeps {
  return {
    boardStore: courtBoardStore,
    resolveProjectRoot,
    resolveTaskRange: gitResolveTaskRange,
    collectEvidence: gitCollectEvidence,
    now: () => new Date(),
  }
}
