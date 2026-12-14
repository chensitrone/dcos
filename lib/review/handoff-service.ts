import "server-only"

import { createHash } from "node:crypto"
import path from "node:path"

import { toIsoSecondsBeijing } from "@/lib/court-board"
import type { CourtBoardStore } from "@/lib/court-board-store"
import { parsePreflightDiagnostics, type ReviewHandoffStore } from "@/lib/review/handoff-store"
import { buildCompleteCodeReviewPrompt } from "@/lib/review/document-prompt"
import {
  assertFirstDocumentBinding,
  bindFirstDocumentDecision,
  DOCUMENT_VERIFICATION_WARNING,
  FIRST_DOCUMENT_PATHS,
  type DocumentVerificationInput,
} from "@/lib/review/document-verification"
import {
  buildReworkMeter,
  countPriorReturnRounds,
  DEFAULT_MAX_REVIEW_ROUNDS,
  formatReworkMeterLine,
  resolveMaxReviewRounds,
  type ReworkMeterReading,
} from "@/lib/review/rework-meter"
import type {
  PublicReviewState,
  ReviewHandoff,
  ReviewSnapshot,
  ReviewTaskContext,
  ReviewVerification,
} from "@/lib/review/types"
import type { Comment, CourtBoardItem, FinalReviewDiffInput } from "@/lib/types"

const FULL_HASH = /^[0-9a-f]{40}$/i
const MAX_REPORT_BODY_LENGTH = 10_000
const MAX_REASON_LENGTH = 2_000
const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/
export { DEFAULT_MAX_REVIEW_ROUNDS }

export class ReviewHandoffServiceError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = "ReviewHandoffServiceError"
  }
}

export type ReviewGitDeps = {
  head(root: string): Promise<string>
  branch(root: string): Promise<string>
  isAncestor(root: string, base: string, head: string): Promise<boolean>
  commits(root: string, base: string, head: string): Promise<
    Array<ReviewSnapshot["commits"][number] & { parentCount: number }>
  >
  hasReviewedDirtyFiles(root: string, paths: string[]): Promise<boolean>
}

export type ReviewHandoffDeps = {
  boardStore: CourtBoardStore
  handoffStore: ReviewHandoffStore
  resolveProjectRoot(projectId: string): string | null
  collectEvidence(input: {
    root: string
    baseCommit: string
    headCommit: string
    profile: "first-document" | "generic-complete"
  }): Promise<FinalReviewDiffInput>
  runVerification(root: string): Promise<ReviewVerification[]>
  runDocumentVerification?(input: DocumentVerificationInput): Promise<ReviewVerification[]>
  git: ReviewGitDeps
  now(): Date
  /** L3 rework circuit breaker: max allowed review return rounds before requiring human escalation (default 3). */
  maxReviewRounds?: number
}

export type ReviewHandoffService = {
  bindContext(input: {
    sessionId: string
    taskId: string
    projectId: string
    cwd: string
  }): Promise<ReviewTaskContext>
  prepareSnapshot(input: {
    sessionId: string
    taskId: string
    headCommit: string
  }): Promise<{ handoff: ReviewHandoff; reused: boolean }>
  submitHandoff(input: {
    taskId: string
    sessionId: string
    snapshotId: string
  }): Promise<{ item: CourtBoardItem; reused: boolean }>
  returnHandoff(input: {
    taskId: string
    snapshotId: string
    reason: string
  }): Promise<{ item: CourtBoardItem; reused: boolean; meter?: ReworkMeterReading }>
  escalateHandoff(input: {
    taskId: string
    snapshotId: string
    reason: string
  }): Promise<{ item: CourtBoardItem; reused: boolean }>
  getPublicReviewState(taskId: string): Promise<PublicReviewState>
}

function serviceError(code: string, status: number, message: string): never {
  throw new ReviewHandoffServiceError(code, status, message)
}

function assertFullHash(value: string, label: string): void {
  if (!FULL_HASH.test(value)) serviceError("review-evidence-mismatch", 400, `${label} 必须是完整 40 位 Git commit hash。`)
}

function canonicalEvidenceHash(baseCommit: string, headCommit: string, evidence: FinalReviewDiffInput): string {
  const canonical = [
    baseCommit,
    headCommit,
    evidence.diffStat,
    evidence.unifiedDiff ?? "",
  ].join("\n")
  return createHash("sha256").update(canonical, "utf8").digest("hex")
}

function preparedSnapshotIdentity(snapshot: ReviewSnapshot): string {
  const { createdAt, verification, ...identity } = snapshot
  void createdAt
  return JSON.stringify({ ...identity, verification: verification.map(({ commandId, label, exitCode }) => ({ commandId, label, exitCode })) })
}

function reportBody(snapshot: ReviewSnapshot): string {
  const verification = snapshot.verification
    .map((item) => `- ${item.label}：exitCode=${item.exitCode}；${item.outputSummary.slice(0, 120)}`)
    .join("\n")
  const warningLines = snapshot.warnings.length
    ? snapshot.warnings.map((warning) => `- ${warning}`).join("\n")
    : "- 无"
  const body = [
    `工单：${snapshot.taskId}`,
    `快照：${snapshot.snapshotId}`,
    `范围：${snapshot.baseCommit.slice(0, 8)}..${snapshot.headCommit.slice(0, 8)}（分支 ${snapshot.branch}）`,
    `提交数：${snapshot.commits.length}；变更文件：${snapshot.changedFiles.length}`,
    `diff stat：${snapshot.diffStat}`,
    "",
    "机器验证：",
    verification,
    "",
    "快照警告：",
    warningLines,
  ].join("\n")
  return body.length > MAX_REPORT_BODY_LENGTH
    ? `${body.slice(0, MAX_REPORT_BODY_LENGTH - 40)}\n…（汇报正文已截断）`
    : body
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function validateReason(reason: string): string {
  if (typeof reason !== "string" || !reason.trim()) {
    serviceError("review-disposition-invalid", 400, "处置原因不能为空。")
  }
  if (reason.length > MAX_REASON_LENGTH) {
    serviceError("review-disposition-invalid", 400, `处置原因超过 ${MAX_REASON_LENGTH} 字符。`)
  }
  if (FORBIDDEN_CHARS.test(reason)) {
    serviceError("review-disposition-invalid", 400, "处置原因含控制字符或 U+FFFD，拒绝写入以保护审计链。")
  }
  return reason
}

function handoffActivityMs(handoff: ReviewHandoff): number {
  const latest = handoff.attempts.at(-1)
  const timestamps = [
    latest?.finishedAt,
    latest?.startedAt,
    handoff.completedAt,
    handoff.escalatedAt,
    handoff.returnedAt,
    handoff.submittedAt,
    handoff.snapshot.createdAt,
  ].map((value) => value ? Date.parse(value) : NaN).filter(Number.isFinite)
  return timestamps.length ? Math.max(...timestamps) : 0
}

export function createReviewHandoffService(deps: ReviewHandoffDeps): ReviewHandoffService {
  function documentBinding(task: CourtBoardItem, items: CourtBoardItem[], projectId: string) {
    try { return bindFirstDocumentDecision(task, items, projectId) }
    catch (error) { serviceError("review-context-invalid", 409, error instanceof Error ? error.message : "文档批准绑定无效。") }
  }

  function assertDocumentBinding(context: ReviewTaskContext, items: CourtBoardItem[]) {
    try { assertFirstDocumentBinding(context, items) }
    catch (error) { serviceError("review-context-invalid", 409, error instanceof Error ? error.message : "文档批准绑定已变化。") }
  }
  function dispositionComment(
    verdict: "打回" | "升级",
    snapshotId: string,
    reason: string,
    action: string,
    meter?: ReworkMeterReading,
  ): Comment {
    return {
      ts: toIsoSecondsBeijing(deps.now()),
      role: "中书省/操作员",
      type: "审核",
      verdict,
      body: [
        `【处置·${action}】`,
        `快照：${snapshotId}`,
        `原因：${reason}`,
        ...(meter ? [formatReworkMeterLine(meter)] : []),
      ].join("\n"),
    }
  }

  async function existingDisposition(
    taskId: string,
    snapshotId: string,
    handoffStatus: ReviewHandoff["status"],
    boardStatus: CourtBoardItem["status"],
  ): Promise<{ item: CourtBoardItem; reused: true } | null> {
    const stored = await deps.handoffStore.getHandoff(snapshotId)
    if (stored && stored.snapshot.taskId === taskId && stored.status === handoffStatus) {
      const item = (await deps.boardStore.read()).find((candidate) => candidate.id === taskId)
      if (item && item.status === boardStatus) return { item, reused: true }
    }
    return null
  }

  async function loadDispositionTarget(
    taskId: string,
    snapshotId: string,
  ): Promise<{ handoff: ReviewHandoff; item: CourtBoardItem }> {
    const handoff = await deps.handoffStore.getActiveHandoffForTask(taskId)
    if (!handoff) serviceError("review-disposition-invalid", 404, "该工单没有待审核的交审快照。")
    if (handoff.snapshot.snapshotId !== snapshotId) {
      serviceError("review-snapshot-stale", 409, "交审快照已变化，请刷新后重试。")
    }
    const item = (await deps.boardStore.read()).find((candidate) => candidate.id === taskId)
    if (!item) serviceError("review-context-invalid", 404, "未找到对应议事厅工单。")
    if (item.status !== "review_pending") {
      serviceError("review-disposition-invalid", 409, `工单当前状态为 ${item.status}，只有 review_pending 可以处置。`)
    }
    return { handoff, item }
  }

  async function applyDisposition(
    taskId: string,
    comment: Comment,
    nextStatus: CourtBoardItem["status"],
  ): Promise<{ item: CourtBoardItem }> {
    return deps.boardStore.update((items) => {
      const index = items.findIndex((candidate) => candidate.id === taskId)
      if (index < 0) serviceError("review-context-invalid", 404, "未找到对应议事厅工单。")
      const current = items[index]
      if (current.status !== "review_pending") {
        serviceError("review-disposition-invalid", 409, `工单当前状态为 ${current.status}，只有 review_pending 可以处置。`)
      }
      const next = {
        ...current,
        status: nextStatus,
        comments: [...(current.comments ?? []), comment],
        updatedAt: toIsoSecondsBeijing(deps.now()),
      }
      return {
        next: items.map((candidate, candidateIndex) => candidateIndex === index ? next : candidate),
        result: { item: next },
      }
    })
  }

  async function loadActiveContext(sessionId: string, taskId: string): Promise<ReviewTaskContext> {
    const context = await deps.handoffStore.getContext(sessionId)
    if (!context || !context.active) serviceError("review-context-invalid", 409, "该 session 没有有效任务上下文，请先绑定工单。")
    if (context.taskId !== taskId) serviceError("review-context-invalid", 403, "session 已绑定到其他工单。")
    return context
  }

  async function requireInProgress(taskId: string): Promise<CourtBoardItem> {
    const items = await deps.boardStore.read()
    const item = items.find((candidate) => candidate.id === taskId)
    if (!item) serviceError("review-context-invalid", 404, "未找到对应议事厅工单。")
    if (item.status !== "in_progress") {
      serviceError("review-context-invalid", 409, `工单当前状态为 ${item.status}，只有 in_progress 可以交审。`)
    }
    return item
  }

  async function recomputeEvidence(
    context: ReviewTaskContext,
    headCommit: string,
  ): Promise<{
    evidence: FinalReviewDiffInput
    verification: ReviewVerification[]
    warnings: string[]
    commits: ReviewSnapshot["commits"][number][]
  }> {
    assertFullHash(headCommit, "headCommit")
    const root = context.repositoryRoot
    const serverHead = await deps.git.head(root)
    if (serverHead !== headCommit) {
      serviceError("review-evidence-mismatch", 422, "服务端当前 HEAD 与交审提交不一致。")
    }
    if (!(await deps.git.isAncestor(root, context.baseCommit, headCommit))) {
      serviceError("review-evidence-mismatch", 422, "baseCommit 不是 headCommit 的祖先。")
    }

    const commits = await deps.git.commits(root, context.baseCommit, headCommit)
    if (commits.length === 0) serviceError("review-evidence-mismatch", 422, "审查范围内没有任何提交。")

    const warnings: string[] = []
    const taskMarker = `[${context.taskId}]`
    let taskScopedCommits = 0
    for (const commit of commits) {
      const marked = commit.subject.includes(taskMarker)
      if (commit.parentCount <= 1) {
        if (!marked) {
          serviceError("review-evidence-mismatch", 422, `提交 ${commit.hash} 未包含精确的 ${taskMarker}。`)
        }
        taskScopedCommits += 1
      } else if (!marked) {
        warnings.push(`合并提交 ${commit.hash} 未含 ${taskMarker}，需人工核对父提交是否引入任务提交。`)
      }
    }
    if (taskScopedCommits === 0) {
      serviceError("review-evidence-mismatch", 422, `审查范围内没有任何提交包含 ${taskMarker}。`)
    }

    let evidence: FinalReviewDiffInput
    try {
      evidence = await deps.collectEvidence({ root, baseCommit: context.baseCommit, headCommit,
        profile: context.decisionId === undefined ? "generic-complete" : "first-document" })
    } catch (error) {
      serviceError("review-evidence-mismatch", 422, error instanceof Error ? error.message : "完整 Git 证据采集失败。")
    }
    if (context.decisionId === undefined && (evidence.projectId !== context.projectId ||
      evidence.baseCommit !== context.baseCommit || evidence.headCommit !== headCommit || evidence.truncated ||
      !evidence.unifiedDiff?.trim() || !evidence.diffStat.trim() || !evidence.changedFiles.length ||
      evidence.changedFiles.some((file) => !file.safeToExpand || file.reason))) {
      serviceError("review-evidence-mismatch", 422, "正式代码交审需要完整、同范围的 Git 证据和全部已展开文件。")
    }
    const reviewedPaths = evidence.changedFiles.map((file) => file.path)
    if (reviewedPaths.length > 0 && await deps.git.hasReviewedDirtyFiles(root, reviewedPaths)) {
      serviceError("review-evidence-mismatch", 422, "受审文件存在未提交变更，拒绝交审。")
    }

    let verification: ReviewVerification[]
    if (context.decisionId !== undefined) {
      assertDocumentBinding(context, await deps.boardStore.read())
      if (!deps.runDocumentVerification) serviceError("review-verification-failed", 422, "服务器未配置首个文档任务检查，拒绝交审。")
      verification = await deps.runDocumentVerification({ root, baseCommit: context.baseCommit, headCommit, taskId: context.taskId, evidence })
      warnings.push(DOCUMENT_VERIFICATION_WARNING)
      warnings.push(`事前文档批准：${context.decisionId}；proposalDigest=${context.proposalDigest}；taskIdentityDigest=${context.taskIdentityDigest}。`)
    } else {
      verification = await deps.runVerification(root)
    }
    if (verification.length === 0) serviceError("review-verification-failed", 422, "未取得任何必需检查结果，拒绝交审。")
    const failed = verification.filter((item) => item.exitCode !== 0)
    if (failed.length > 0) {
      serviceError(
        "review-verification-failed",
        422,
        `必需验证未通过：${failed.map((item) => item.commandId).join("、")}。`,
      )
    }
    if (context.decisionId !== undefined) {
      const currentItems = await deps.boardStore.read()
      if (currentItems.find((item) => item.id === context.taskId)?.status !== "in_progress") {
        serviceError("review-context-invalid", 409, "文档检查期间工单已不在 in_progress，拒绝交审。")
      }
      assertDocumentBinding(context, currentItems)
    }

    if (evidence.truncated) warnings.push("diff 已由上游采集截断，未展示部分必须计入残余风险。")
    warnings.push(...evidence.warnings)
    return {
      evidence,
      verification,
      warnings,
      commits: commits.map(({ hash, committedAt, subject }) => ({ hash, committedAt, subject })),
    }
  }

  async function snapshotFromEvidence(
    context: ReviewTaskContext,
    headCommit: string,
    { evidence, verification, warnings, commits }: Awaited<ReturnType<typeof recomputeEvidence>>,
  ): Promise<ReviewSnapshot> {
    return {
      schemaVersion: 1,
      snapshotId: `${context.taskId}-${headCommit}`,
      taskId: context.taskId,
      projectId: context.projectId,
      sessionId: context.sessionId,
      repositoryRoot: context.repositoryRoot,
      branch: await deps.git.branch(context.repositoryRoot),
      baseCommit: context.baseCommit,
      headCommit,
      commits,
      changedFiles: evidence.changedFiles,
      diffStat: evidence.diffStat,
      unifiedDiff: evidence.unifiedDiff,
      diffSha256: canonicalEvidenceHash(context.baseCommit, headCommit, evidence),
      verification,
      warnings,
      createdAt: toIsoSecondsBeijing(deps.now()),
    }
  }

  function assertCompletePrompt(context: ReviewTaskContext, snapshot: ReviewSnapshot, item: CourtBoardItem): void {
    if (context.decisionId !== undefined) return
    try { buildCompleteCodeReviewPrompt(snapshot, item) }
    catch (error) { serviceError("review-evidence-mismatch", 422, error instanceof Error ? error.message : "完整审查 Prompt 不可用。") }
  }

  return {
    async bindContext({ sessionId, taskId, projectId, cwd }) {
      const root = deps.resolveProjectRoot(projectId)
      if (!root) serviceError("review-context-invalid", 400, "projectId 未在注册项目表中。")
      const resolvedCwd = path.resolve(cwd)
      if (!isInside(root, resolvedCwd)) {
        serviceError("review-context-invalid", 400, "cwd 不在注册项目路径内。")
      }
      const item = await requireInProgress(taskId)
      if (item.projectId !== projectId) serviceError("review-context-invalid", 409, "工单不属于指定的注册项目。")
      const binding = documentBinding(item, await deps.boardStore.read(), projectId)
      if (binding && await deps.git.hasReviewedDirtyFiles(root, [...FIRST_DOCUMENT_PATHS])) {
        serviceError("review-context-invalid", 409, "必须在首个文档任务实施前绑定；允许文档已有未提交变更。")
      }
      const baseCommit = await deps.git.head(root)
      assertFullHash(baseCommit, "服务端 HEAD")

      const previous = await deps.handoffStore.getContext(sessionId)
      if (previous?.active && previous.taskId === taskId && binding) {
        if (!previous.decisionId || previous.projectId !== projectId || previous.repositoryRoot !== root) {
          serviceError("review-context-invalid", 409, "旧任务上下文不能事后降级为文档检查范围。")
        }
        assertDocumentBinding(previous, await deps.boardStore.read())
        return previous // 同一有效绑定不得移动 baseCommit，避免实施后重绑定。
      }
      if (previous && previous.active) {
        await deps.handoffStore.deactivateContext(sessionId)
      }
      const context: ReviewTaskContext = {
        schemaVersion: 1,
        sessionId,
        taskId,
        projectId,
        repositoryRoot: root,
        baseCommit,
        boundAt: toIsoSecondsBeijing(deps.now()),
        active: true,
        ...binding,
      }
      return deps.handoffStore.putContext(context)
    },

    async prepareSnapshot({ sessionId, taskId, headCommit }) {
      const context = await loadActiveContext(sessionId, taskId)
      const item = await requireInProgress(taskId)
      const snapshot = await snapshotFromEvidence(context, headCommit, await recomputeEvidence(context, headCommit))
      assertCompletePrompt(context, snapshot, item)
      const snapshotId = snapshot.snapshotId
      const handoff: ReviewHandoff = {
        schemaVersion: 1,
        snapshot,
        status: "ready",
        attempts: [],
      }
      function reusePrepared(existing: ReviewHandoff) {
        if (existing.status !== "ready" || preparedSnapshotIdentity(existing.snapshot) !== preparedSnapshotIdentity(handoff.snapshot)) {
          serviceError("review-evidence-mismatch", 422, "已有快照与当前上下文、批准或重算证据不一致，拒绝覆盖。")
        }
        return { handoff: existing, reused: true }
      }
      const existing = await deps.handoffStore.getHandoff(snapshotId)
      if (existing) return reusePrepared(existing)
      try {
        return await deps.handoffStore.createHandoff(handoff)
      } catch (error) {
        // 并发 prepare 也只保留第一份冻结证据；检查时间不同不意味着证据被允许覆盖。
        const concurrent = await deps.handoffStore.getHandoff(snapshotId)
        if (concurrent) return reusePrepared(concurrent)
        throw error
      }
    },

    async returnHandoff({ taskId, snapshotId, reason }) {
      validateReason(reason)
      const existing = await existingDisposition(taskId, snapshotId, "returned", "in_progress")
      if (existing) {
        const storedHandoff = await deps.handoffStore.getHandoff(snapshotId)
        const latestVerdict = storedHandoff?.attempts[storedHandoff.attempts.length - 1]?.verdict ?? null
        return {
          ...existing,
          meter: buildReworkMeter({
            item: existing.item,
            now: deps.now(),
            maxReviewRounds: deps.maxReviewRounds,
            verdict: latestVerdict,
          }),
        }
      }
      const { handoff, item } = await loadDispositionTarget(taskId, snapshotId)
      const latest = handoff.attempts[handoff.attempts.length - 1]
      if (!latest || latest.status !== "completed" || !latest.verdict) {
        serviceError("review-disposition-invalid", 409, "尚无御史结论，不能打回返工。")
      }
      if (latest.verdict.verdict !== "needs-revision" && latest.verdict.verdict !== "rejected") {
        serviceError("review-disposition-invalid", 409, `只有 needs-revision/rejected 可以打回返工，当前为 ${latest.verdict.verdict}。`)
      }
      const maxRounds = resolveMaxReviewRounds(deps.maxReviewRounds)
      const priorReturnRounds = countPriorReturnRounds(item.comments)
      if (priorReturnRounds >= maxRounds) {
        serviceError(
          "review-max-rounds-exceeded",
          409,
          `工单 ${taskId} 已达到最大审校返工轮次上限（${priorReturnRounds}/${maxRounds}），禁止继续打回返工，请通过 escalateHandoff 升级中书令人工处置。`,
        )
      }
      const meter = buildReworkMeter({
        item,
        now: deps.now(),
        maxReviewRounds: maxRounds,
        roundOverride: priorReturnRounds + 1,
        verdict: latest.verdict,
      })
      const comment = dispositionComment("打回", snapshotId, reason, "打回返工", meter)
      const outcome = await applyDisposition(taskId, comment, "in_progress")
      await deps.handoffStore.updateHandoff(snapshotId, (current) => ({
        next: { ...current, status: "returned", returnedAt: toIsoSecondsBeijing(deps.now()) },
        result: undefined,
      }))
      await deps.handoffStore.deactivateContext(handoff.snapshot.sessionId)
      return { item: outcome.item, reused: false, meter }
    },

    async escalateHandoff({ taskId, snapshotId, reason }) {
      validateReason(reason)
      const existing = await existingDisposition(taskId, snapshotId, "escalated", "needs_human")
      if (existing) return existing
      const { handoff } = await loadDispositionTarget(taskId, snapshotId)
      const latest = handoff.attempts[handoff.attempts.length - 1]
      if (!latest || latest.status !== "completed" || !latest.verdict) {
        serviceError("review-disposition-invalid", 409, "尚无御史结论，不能升级处置。")
      }
      if (latest.verdict.verdict === "approved") {
        serviceError("review-disposition-invalid", 409, "approved 结论不能升级处置。")
      }
      const comment = dispositionComment("升级", snapshotId, reason, "升级中书令")
      const outcome = await applyDisposition(taskId, comment, "needs_human")
      await deps.handoffStore.updateHandoff(snapshotId, (current) => ({
        next: { ...current, status: "escalated", escalatedAt: toIsoSecondsBeijing(deps.now()) },
        result: undefined,
      }))
      return { item: outcome.item, reused: false }
    },

    async submitHandoff({ taskId, sessionId, snapshotId }) {
      const context = await loadActiveContext(sessionId, taskId)
      const handoff = await deps.handoffStore.getHandoff(snapshotId)
      if (!handoff || handoff.snapshot.taskId !== taskId) {
        serviceError("review-context-invalid", 404, "未找到该快照或快照不属于当前工单。")
      }
      if (handoff.snapshot.sessionId !== sessionId) {
        serviceError("review-context-invalid", 403, "该快照不属于当前 session。")
      }
      if (handoff.status === "submitted") {
        const items = await deps.boardStore.read()
        if (context.decisionId !== undefined) assertDocumentBinding(context, items)
        const item = items.find((candidate) => candidate.id === taskId)
        if (!item) serviceError("review-context-invalid", 404, "未找到对应议事厅工单。")
        return { item, reused: true }
      }
      if (handoff.status !== "ready") {
        serviceError("review-context-invalid", 409, "该快照已结算，不能再次交审。")
      }

      const activeForTask = await deps.handoffStore.getActiveHandoffForTask(taskId)
      if (activeForTask && activeForTask.snapshot.snapshotId !== snapshotId) {
        serviceError("review-context-invalid", 409, "该工单已有其他待审核快照。")
      }

      const currentSnapshot = await snapshotFromEvidence(context, handoff.snapshot.headCommit, await recomputeEvidence(context, handoff.snapshot.headCommit))
      if (preparedSnapshotIdentity(currentSnapshot) !== preparedSnapshotIdentity(handoff.snapshot)) {
        serviceError("review-evidence-mismatch", 422, "服务端重算上下文、批准、证据或验证命令范围与冻结快照不一致。")
      }
      assertCompletePrompt(context, handoff.snapshot, await requireInProgress(taskId))

      const comment: Comment = {
        ts: toIsoSecondsBeijing(deps.now()),
        role: "工部/Codex",
        type: "汇报",
        body: reportBody(handoff.snapshot),
      }
      const outcome = await deps.boardStore.update((items) => {
        const index = items.findIndex((candidate) => candidate.id === taskId)
        if (index < 0) serviceError("review-context-invalid", 404, "未找到对应议事厅工单。")
        const current = items[index]
        if (current.status !== "in_progress") {
          serviceError("review-context-invalid", 409, `工单当前状态为 ${current.status}，只有 in_progress 可以交审。`)
        }
        if (context.decisionId !== undefined) assertDocumentBinding(context, items)
        assertCompletePrompt(context, handoff.snapshot, current)
        const next = {
          ...current,
          status: "review_pending" as const,
          comments: [...(current.comments ?? []), comment],
          updatedAt: toIsoSecondsBeijing(deps.now()),
        }
        return { next: items.map((candidate, candidateIndex) => candidateIndex === index ? next : candidate), result: { item: next } }
      })

      await deps.handoffStore.updateHandoff(snapshotId, (current) => ({
        next: { ...current, status: "submitted", submittedAt: toIsoSecondsBeijing(deps.now()) },
        result: undefined,
      }))
      return { item: outcome.item, reused: false }
    },

    async getPublicReviewState(taskId) {
      try {
        const active = await deps.handoffStore.getActiveHandoffForTask(taskId)
        const handoff = active ?? (await deps.handoffStore.listHandoffs())
          .filter((candidate) => candidate.snapshot.taskId === taskId
            && (candidate.status === "completed" || candidate.status === "escalated"))
          .sort((left, right) => handoffActivityMs(right) - handoffActivityMs(left)
            || left.snapshot.snapshotId.localeCompare(right.snapshot.snapshotId))[0] ?? null
        if (!handoff) {
          return {
            taskId,
            snapshotId: null,
            baseCommit: null,
            headCommit: null,
            branch: null,
            changedFileCount: null,
            verification: null,
            warnings: [],
            handoffStatus: null,
            latestVerdict: null,
            latestAttempt: null,
          }
        }
        const latestAttempt = handoff.attempts[handoff.attempts.length - 1]
        const boardItem = typeof deps.boardStore?.read === "function"
          ? await deps.boardStore.read()
              .then((items) => items.find((candidate) => candidate.id === taskId) ?? null)
              .catch(() => null)
          : null
        const reworkMeter = boardItem
          ? buildReworkMeter({
              item: boardItem,
              now: deps.now(),
              maxReviewRounds: deps.maxReviewRounds,
              verdict: latestAttempt?.verdict ?? null,
            })
          : undefined
        return {
          taskId,
          snapshotId: handoff.snapshot.snapshotId,
          baseCommit: handoff.snapshot.baseCommit,
          headCommit: handoff.snapshot.headCommit,
          branch: handoff.snapshot.branch,
          changedFileCount: handoff.snapshot.changedFiles.length,
          verification: {
            passed: handoff.snapshot.verification.filter((item) => item.exitCode === 0).length,
            failed: handoff.snapshot.verification.filter((item) => item.exitCode !== 0).length,
          },
          warnings: handoff.snapshot.warnings,
          handoffStatus: handoff.status,
          latestVerdict: latestAttempt?.verdict ?? null,
          latestAttempt: latestAttempt
            ? {
                attemptId: latestAttempt.attemptId,
                attemptNumber: latestAttempt.attemptNumber,
                status: latestAttempt.status,
                startedAt: latestAttempt.startedAt,
                finishedAt: latestAttempt.finishedAt,
                error: latestAttempt.error === undefined ? undefined : "审查失败，未产生审查结论。",
                ...(latestAttempt.preflightDiagnostics ? {
                  preflightDiagnostics: parsePreflightDiagnostics(latestAttempt.preflightDiagnostics),
                } : {}),
                ...(typeof latestAttempt.cleanupUnconfirmed === "boolean" ? { cleanupUnconfirmed: latestAttempt.cleanupUnconfirmed } : {}),
              }
            : null,
          ...(reworkMeter ? { reworkMeter } : {}),
        }
      } catch {
        serviceError("review-store-unavailable", 500, "交审状态服务不可用。")
      }
    },
  }
}
