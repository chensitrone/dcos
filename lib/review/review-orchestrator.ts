import "server-only"

import { toIsoSecondsBeijing } from "@/lib/court-board"
import type { CourtBoardStore } from "@/lib/court-board-store"
import { parsePreflightDiagnostics, type ReviewHandoffStore } from "@/lib/review/handoff-store"
import { HermesReviewerError, HermesReviewerGuardError, type HermesReviewer } from "@/lib/review/hermes-reviewer"
import type {
  PreflightDiagnostics,
  ReviewAttempt,
  ReviewAttemptStatus,
  ReviewHandoff,
  ReviewVerdict,
  ReviewVerdictName,
} from "@/lib/review/types"
import { parseReviewVerdict } from "@/lib/review/verdict"
import type { ReviewAuthorityService } from "@/lib/review-authority/apply"
import { verdictIdFor } from "@/lib/review-authority/policy"
import type { ReviewVerdict as DurableReviewVerdict } from "@/lib/review-authority/types"
import type { Comment, CourtBoardItem, CourtBoardStatus } from "@/lib/types"

export class ReviewOrchestratorError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = "ReviewOrchestratorError"
  }
}

export type AttemptView = {
  attemptId: string
  attemptNumber: number
  status: ReviewAttemptStatus
  startedAt: string
  finishedAt?: string
  error?: string
  verdict?: ReviewVerdict
  preflightDiagnostics?: PreflightDiagnostics
  cleanupUnconfirmed?: boolean
}

export type ReviewRunOutcome = {
  attempt: AttemptView
  verdict: ReviewVerdict | null
  item: { id: string; status: CourtBoardStatus } | null
}

export type ReviewOrchestrator = {
  runReview(input: { taskId: string; snapshotId: string }): Promise<ReviewRunOutcome>
}

export type ReviewOrchestratorDeps = {
  boardStore: CourtBoardStore
  handoffStore: ReviewHandoffStore
  reviewer: HermesReviewer
  buildPrompt(input: { handoff: ReviewHandoff; item: CourtBoardItem }): string
  runtimeName: string
  model: string
  now(): Date
  /** DCOS-INDEPENDENT-REVIEW-RUNTIME-1 additive:durable verdict authority。 */
  authority?: ReviewAuthorityService
  /** reviewer 身份(durable verdict 记录用;缺省 censorate)。 */
  reviewerId?: string
  /** reviewer runtime 身份(独立评估用;如 rakazo)。 */
  reviewerRuntimeId?: string
  /** 解析当前不可变 evidence digest(verdict 绑定;缺省用 snapshot.diffSha256)。 */
  resolveEvidenceDigest?: (handoff: ReviewHandoff) => string | Promise<string>
  /** 解析 execution/operation identity(verdict 绑定;缺省 snapshot 级 identity)。 */
  resolveExecutionIdentity?: (taskId: string) => Promise<{ executionId: string; operationId: string }>
}

const VERDICT_ACTION: Record<ReviewVerdictName, {
  verdict: NonNullable<Comment["verdict"]>
  nextStatus: CourtBoardStatus
  settle: ReviewHandoff["status"] | null
}> = {
  approved: { verdict: "通过", nextStatus: "done", settle: "completed" },
  "needs-revision": { verdict: "打回", nextStatus: "review_pending", settle: null },
  rejected: { verdict: "打回", nextStatus: "review_pending", settle: null },
  escalated: { verdict: "升级", nextStatus: "needs_human", settle: "escalated" },
}

const STORE_ERROR = "交审运行态不可用，已停止审查。"
const HERMES_ERROR = "御史审查调用失败，未产生审查结论。"
const CLEANUP_ERROR = "该工单存在未确认清理的审查进程，已停止启动新审查。"
const RUNNING_ERROR = "该工单已有运行中的审查，已停止重复启动。"
const PARSE_ERROR = "御史输出未通过结论校验，未产生审查结论。"
const STALE_ERROR = "审查期间基线已变化，未写入任何结论。"
const AUTHORITY_ERROR = "独立审查权威校验未通过，未产生审查结论。"
const FINALIZATION_ERROR = "终审结算校验未通过，未产生审查结论。"
const HERMES_FAILURE_MESSAGES: Record<string, string> = {
  VALIDATION_FAILED: "御史审查配置或输入校验失败。",
  SPAWN_FAILED: "御史审查进程启动失败。",
  TIMEOUT: "御史审查进程超时。",
  STDIN_FAILED: "御史审查输入传输失败。",
  OUTPUT_LIMIT: "御史审查输出超过上限。",
  EARLY_CLOSE: "御史审查进程提前结束。",
  ABORTED: "御史审查已终止。",
  EXIT_FAILED: "御史审查进程退出失败。",
  CHECK_FAILED: "御史审查预检未通过。",
  UNEXPECTED: HERMES_ERROR,
  CLEANUP_UNCONFIRMED: "御史审查进程清理状态未确认，已停止审查。",
}

function auditBody(verdict: ReviewVerdict, runtimeName: string, model: string): string {
  const risks = verdict.risks.length
    ? verdict.risks.map((risk) => `- [${risk.severity}] ${risk.finding}`).join("\n")
    : "- 无"
  const fixes = verdict.requiredFixes.length
    ? verdict.requiredFixes.map((fix) => `- ${fix}`).join("\n")
    : "- 无"
  return [
    `【御史台终审：${verdict.verdict}】`,
    `审查运行时：${runtimeName} / ${model}`,
    `快照：${verdict.snapshotId}`,
    "",
    `结论：${verdict.summary}`,
    "",
    "风险：",
    risks,
    "",
    "要求修复：",
    fixes,
  ].join("\n")
}

export function createReviewOrchestrator(deps: ReviewOrchestratorDeps): ReviewOrchestrator {
  // Covers the local guard/start window only; persisted attempts remain the restart guard.
  const runningTasks = new Set<string>()

  async function storeOperation<T>(work: () => Promise<T>): Promise<T> {
    try { return await work() }
    catch { throw new ReviewOrchestratorError("review-store-unavailable", 500, STORE_ERROR) }
  }

  function reviewerFailure(error: unknown): ReviewOrchestratorError {
    if (error instanceof HermesReviewerGuardError) {
      if (error.code === "review-cleanup-unconfirmed") return new ReviewOrchestratorError(error.code, 409, CLEANUP_ERROR)
      if (error.code === "review-already-running") return new ReviewOrchestratorError(error.code, 409, RUNNING_ERROR)
    }
    if (error instanceof ReviewOrchestratorError) {
      if (error.code === "review-store-unavailable") return new ReviewOrchestratorError(error.code, 500, STORE_ERROR)
      if (error.code === "review-cleanup-unconfirmed") return new ReviewOrchestratorError(error.code, 409, CLEANUP_ERROR)
      if (error.code === "review-already-running") return new ReviewOrchestratorError(error.code, 409, RUNNING_ERROR)
      if (error.code === "review-handoff-missing") return new ReviewOrchestratorError(error.code, 404, "未找到议事厅工单。")
    }
    if (error instanceof HermesReviewerError) {
      if (error.failureCode === "DIAGNOSTIC_SAVE_FAILED") {
        return new ReviewOrchestratorError("review-store-unavailable", 500, STORE_ERROR)
      }
      const message = Object.prototype.hasOwnProperty.call(HERMES_FAILURE_MESSAGES, error.failureCode)
        ? HERMES_FAILURE_MESSAGES[error.failureCode] : HERMES_ERROR
      return new ReviewOrchestratorError("review-hermes-failed", 502, message)
    }
    return new ReviewOrchestratorError("review-hermes-failed", 502, HERMES_ERROR)
  }

  function attemptView(attempt: ReviewAttempt): AttemptView {
    const safeErrors = new Set([STORE_ERROR, HERMES_ERROR, PARSE_ERROR, STALE_ERROR, CLEANUP_ERROR, RUNNING_ERROR,
      AUTHORITY_ERROR, FINALIZATION_ERROR,
      ...Object.values(HERMES_FAILURE_MESSAGES)])
    return {
      attemptId: attempt.attemptId,
      attemptNumber: attempt.attemptNumber,
      status: attempt.status,
      startedAt: attempt.startedAt,
      finishedAt: attempt.finishedAt,
      error: attempt.error === undefined ? undefined : safeErrors.has(attempt.error)
        ? attempt.error : "审查失败，未产生审查结论。",
      verdict: attempt.verdict,
      ...(attempt.preflightDiagnostics ? {
        preflightDiagnostics: parsePreflightDiagnostics(attempt.preflightDiagnostics),
      } : {}),
      ...(typeof attempt.cleanupUnconfirmed === "boolean" ? { cleanupUnconfirmed: attempt.cleanupUnconfirmed } : {}),
    }
  }

  async function assertTaskCanSpawn(taskId: string, ownAttemptId?: string): Promise<void> {
    const handoffs = await storeOperation(() => deps.handoffStore.listHandoffs())
    for (const handoff of handoffs.filter((candidate) => candidate.snapshot.taskId === taskId)) {
      for (const attempt of handoff.attempts) {
        if (attempt.cleanupUnconfirmed === true) {
          throw new ReviewOrchestratorError("review-cleanup-unconfirmed", 409, CLEANUP_ERROR)
        }
        let stages: PreflightDiagnostics["stages"] = []
        if (attempt.preflightDiagnostics) {
          try { stages = parsePreflightDiagnostics(attempt.preflightDiagnostics).stages }
          catch { throw new ReviewOrchestratorError("review-cleanup-unconfirmed", 409, CLEANUP_ERROR) }
        }
        if (stages.some((stage) => {
          const ownRunning = stage.state === "running" && attempt.attemptId === ownAttemptId
          const hasActivity = stage.spawnObserved || stage.pid !== null || stage.exitObserved
            || stage.exitCode !== null || stage.signal !== null || stage.terminationRequested
            || stage.killRequestResult !== "not_requested"
            || stage.stdoutBytes > 0 || stage.stderrBytes > 0
            || stage.stdoutCapturedBytes > 0 || stage.stderrCapturedBytes > 0
            || stage.stdoutOmittedBytes > 0 || stage.stderrOmittedBytes > 0
            || stage.stdoutLimited || stage.stderrLimited || stage.utf8TailMask > 0
            || stage.checksMask > 0 || stage.countsSaturated
          // An activity record cannot prove cleanup without close. Only this
          // attempt's current running phase can enter its own guarded start.
          return stage.state === "cleanup_unconfirmed"
            || stage.cleanupState === "unconfirmed" || stage.cleanupState === "exit_only"
            || (stage.cleanupState === "pending" && !ownRunning)
            || (stage.state === "running" && !stage.closeObserved && !ownRunning)
            || (hasActivity && !stage.closeObserved && !ownRunning)
        })) {
          throw new ReviewOrchestratorError("review-cleanup-unconfirmed", 409, CLEANUP_ERROR)
        }
        if (attempt.status === "running" && attempt.attemptId !== ownAttemptId) {
          throw new ReviewOrchestratorError("review-already-running", 409, RUNNING_ERROR)
        }
      }
    }
  }

  async function markAttempt(
    snapshotId: string,
    attemptId: string,
    patch: Partial<ReviewAttempt>,
  ): Promise<ReviewAttempt> {
    let updated: ReviewAttempt | undefined
    await storeOperation(() => deps.handoffStore.updateHandoff(snapshotId, (current) => {
      const attempts = current.attempts.map((attempt) =>
        attempt.attemptId === attemptId ? { ...attempt, ...patch } : attempt)
      updated = attempts.find((attempt) => attempt.attemptId === attemptId)
      return { next: { ...current, attempts }, result: undefined }
    }))
    if (!updated) throw new ReviewOrchestratorError("review-store-unavailable", 500, STORE_ERROR)
    return updated
  }

  return {
    async runReview({ taskId, snapshotId }) {
      try {
        const active = await storeOperation(() => deps.handoffStore.getActiveHandoffForTask(taskId))
        if (active) {
          if (active.snapshot.snapshotId !== snapshotId) {
            throw new ReviewOrchestratorError("review-snapshot-stale", 409, "交审快照已变化，请刷新后按新快照审查。")
          }
          const completed = active.attempts[active.attempts.length - 1]
          if (completed?.status === "completed" && completed.verdict) {
            const items = await storeOperation(() => deps.boardStore.read())
            const item = items.find((candidate) => candidate.id === taskId)
            return {
              attempt: attemptView(completed),
              verdict: completed.verdict,
              item: item ? { id: item.id, status: item.status } : null,
            }
          }
        } else {
          const stored = await storeOperation(() => deps.handoffStore.getHandoff(snapshotId))
          if (!stored || stored.snapshot.taskId !== taskId) {
            throw new ReviewOrchestratorError("review-handoff-missing", 404, "该工单没有待审核的交审快照。")
          }
          const completed = stored.attempts[stored.attempts.length - 1]
          if ((stored.status === "completed" || stored.status === "escalated")
            && completed?.status === "completed" && completed.verdict) {
            const items = await storeOperation(() => deps.boardStore.read())
            const item = items.find((candidate) => candidate.id === taskId)
            return {
              attempt: attemptView(completed),
              verdict: completed.verdict,
              item: item ? { id: item.id, status: item.status } : null,
            }
          }
          throw new ReviewOrchestratorError("review-snapshot-stale", 409, "该快照已结算，请按新的交审快照操作。")
        }

        if (runningTasks.has(taskId)) {
          throw new ReviewOrchestratorError("review-already-running", 409, RUNNING_ERROR)
        }
        runningTasks.add(taskId)
        try {
          await assertTaskCanSpawn(taskId)
          const attempt = await storeOperation(() => deps.handoffStore.startAttempt(snapshotId, deps.runtimeName, deps.model, deps.now()))
          const onDiagnostic = async (value: PreflightDiagnostics): Promise<void> => {
            const diagnostics = await storeOperation(async () => parsePreflightDiagnostics(value))
            if (diagnostics.stages.at(-1)?.state === "running") {
              // The current attempt may legitimately be finishing its own previous stage.
              // Store transition validation still rejects overlaps or reopened stages.
              try { await assertTaskCanSpawn(taskId, attempt.attemptId) }
              catch (error) {
                if (error instanceof ReviewOrchestratorError
                  && (error.code === "review-cleanup-unconfirmed" || error.code === "review-already-running")) {
                  throw new HermesReviewerGuardError(error.code)
                }
                throw error
              }
            }
            await markAttempt(snapshotId, attempt.attemptId, { preflightDiagnostics: diagnostics })
          }
          let raw: string
          try {
            const items = await storeOperation(() => deps.boardStore.read())
            const item = items.find((candidate) => candidate.id === taskId)
            if (!item) throw new ReviewOrchestratorError("review-handoff-missing", 404, "未找到议事厅工单。")
            raw = await deps.reviewer.run(deps.buildPrompt({ handoff: active, item }), {
              attemptId: attempt.attemptId,
              onDiagnostic,
              beforeSpawn: () => assertTaskCanSpawn(taskId, attempt.attemptId),
            })
          } catch (error) {
            const failure = reviewerFailure(error)
            await markAttempt(snapshotId, attempt.attemptId, {
              status: "failed",
              error: failure.message,
              finishedAt: deps.now().toISOString(),
              ...(error instanceof HermesReviewerError && error.cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
            })
            throw failure
          }

          const rawOutputPath = await storeOperation(() => deps.handoffStore.writeRawOutput(attempt.attemptId, raw))
          let verdict: ReviewVerdict
          try {
            verdict = parseReviewVerdict(raw, snapshotId)
          } catch {
            const failed = await markAttempt(snapshotId, attempt.attemptId, {
              status: "failed",
              error: PARSE_ERROR,
              finishedAt: deps.now().toISOString(),
              rawOutputPath,
            })
            const items = await storeOperation(() => deps.boardStore.read())
            const item = items.find((candidate) => candidate.id === taskId)
            return {
              attempt: attemptView(failed),
              verdict: null,
              item: item ? { id: item.id, status: item.status } : null,
            }
          }

          const reloaded = await storeOperation(() => deps.handoffStore.getActiveHandoffForTask(taskId))
          const items = await storeOperation(() => deps.boardStore.read())
          const item = items.find((candidate) => candidate.id === taskId)
          if (!reloaded || reloaded.snapshot.snapshotId !== snapshotId || !item || item.status !== "review_pending") {
            const stale = await markAttempt(snapshotId, attempt.attemptId, {
              status: "stale",
              error: STALE_ERROR,
              finishedAt: deps.now().toISOString(),
              rawOutputPath,
            })
            return {
              attempt: attemptView(stale),
              verdict: null,
              item: item ? { id: item.id, status: item.status } : null,
            }
          }

          // DCOS-INDEPENDENT-REVIEW-RUNTIME-1:durable verdict authority(RULE-REVIEW-001/003/004)。
          // authority 存在时:reviewer 身份记录 durable verdict(绑定不可变 evidence digest);
          // 失败(fail closed)→ 不写 Board、不产生任何结论。
          let durableVerdict: { verdictId: string; decision: "approve" | "reject" | "needs_human" } | null = null
          if (deps.authority) {
            try {
              const evidenceDigest = deps.resolveEvidenceDigest
                ? await deps.resolveEvidenceDigest(active)
                : active.snapshot.diffSha256
              const decision = verdict.verdict === "approved" ? "approve"
                : verdict.verdict === "escalated" ? "needs_human"
                : "reject"
              const executionIdentity = deps.resolveExecutionIdentity
                ? await deps.resolveExecutionIdentity(taskId)
                : { executionId: active.snapshot.snapshotId, operationId: active.snapshot.snapshotId }
              const binding = {
                ticketId: taskId,
                executionId: executionIdentity.executionId,
                operationId: executionIdentity.operationId,
                reviewerId: deps.reviewerId ?? "censorate",
                evidenceDigest,
                decision,
              } as const
              const expectedId = verdictIdFor(binding)
              const matchesBinding = (record: DurableReviewVerdict): boolean =>
                record.version === 1 && record.policyVersion === "v1" && record.verdictId === expectedId
                && record.ticketId === binding.ticketId && record.executionId === binding.executionId
                && record.operationId === binding.operationId && record.reviewerId === binding.reviewerId
                && record.reviewerRuntimeId === deps.reviewerRuntimeId
                && record.evidenceDigest === evidenceDigest && record.decision === decision
              const recordResult = await deps.authority.recordVerdict({
                role: "reviewer",
                ...binding,
                ...(deps.reviewerRuntimeId !== undefined ? { reviewerRuntimeId: deps.reviewerRuntimeId } : {}),
                now: deps.now,
              })
              if (recordResult.kind === "store_unavailable") {
                throw new ReviewOrchestratorError("review-store-unavailable", 500, STORE_ERROR)
              }
              if (recordResult.kind !== "verdict_recorded") {
                throw new ReviewOrchestratorError(
                  "review-authority-denied",
                  recordResult.kind === "digest_mismatch" || recordResult.kind === "verdict_conflict" ? 409 : 403,
                  AUTHORITY_ERROR,
                )
              }
              if (!matchesBinding(recordResult.verdict)) {
                throw new ReviewOrchestratorError("review-authority-denied", 409, AUTHORITY_ERROR)
              }
              durableVerdict = { verdictId: recordResult.verdict.verdictId, decision: recordResult.verdict.decision }
              // RULE-REVIEW-004: approve-only gate protects done; other recorded decisions retain their legal paths.
              if (verdict.verdict === "approved") {
                const gate = await deps.authority.checkFinalization({
                  verdictId: durableVerdict.verdictId,
                  currentEvidenceDigest: evidenceDigest,
                })
                if (!gate.ok) {
                  if (gate.kind === "store_unavailable") {
                    throw new ReviewOrchestratorError("review-store-unavailable", 500, STORE_ERROR)
                  }
                  throw new ReviewOrchestratorError("review-authority-denied",
                    gate.kind === "digest_mismatch" ? 409 : 403, FINALIZATION_ERROR)
                }
                if (!matchesBinding(gate.verdict)) {
                  throw new ReviewOrchestratorError("review-authority-denied", 409, FINALIZATION_ERROR)
                }
              }
            } catch (error) {
              const failure = error instanceof ReviewOrchestratorError && error.code === "review-authority-denied"
                && (error.status === 403 || error.status === 409)
                && (error.message === AUTHORITY_ERROR || error.message === FINALIZATION_ERROR)
                ? error : new ReviewOrchestratorError("review-store-unavailable", 500, STORE_ERROR)
              await markAttempt(snapshotId, attempt.attemptId, {
                status: "failed", error: failure.message, finishedAt: deps.now().toISOString(), rawOutputPath,
              })
              throw failure
            }
          }

          const action = VERDICT_ACTION[verdict.verdict]
          const comment: Comment = {
            ts: toIsoSecondsBeijing(deps.now()),
            role: "御史台",
            type: "审核",
            body: auditBody(verdict, deps.runtimeName, deps.model) + (durableVerdict ? `\nverdictId：${durableVerdict.verdictId}` : ""),
            verdict: action.verdict,
          }

          let boardResult: { item: CourtBoardItem; items: CourtBoardItem[] }
          try {
            boardResult = await deps.boardStore.appendReviewVerdictAndTransition({
              taskId,
              comment,
              nextStatus: action.nextStatus,
            })
          } catch {
            await markAttempt(snapshotId, attempt.attemptId, {
              status: "failed",
              error: STORE_ERROR,
              finishedAt: deps.now().toISOString(),
              rawOutputPath,
            })
            throw new ReviewOrchestratorError("review-store-unavailable", 500, STORE_ERROR)
          }

          const finishedAt = deps.now().toISOString()
          let finalAttempt: ReviewAttempt | undefined
          await storeOperation(() => deps.handoffStore.updateHandoff(snapshotId, (current) => {
            const attempts = current.attempts.map((currentAttempt) =>
              currentAttempt.attemptId === attempt.attemptId
                ? { ...currentAttempt, status: "completed" as const, finishedAt, rawOutputPath, verdict }
                : currentAttempt)
            finalAttempt = attempts.find((currentAttempt) => currentAttempt.attemptId === attempt.attemptId)
            const next = { ...current, attempts }
            if (action.settle === "completed") next.status = "completed"
            if (action.settle === "escalated") next.status = "escalated"
            return { next, result: undefined }
          }))
          if (!finalAttempt) throw new ReviewOrchestratorError("review-store-unavailable", 500, STORE_ERROR)

          return {
            attempt: attemptView(finalAttempt),
            verdict,
            item: { id: boardResult.item.id, status: boardResult.item.status },
          }
        } finally {
          runningTasks.delete(taskId)
        }
      } catch (error) {
        if (error instanceof ReviewOrchestratorError) throw error
        throw new ReviewOrchestratorError("review-store-unavailable", 500, STORE_ERROR)
      }
    },
  }
}
