import { randomUUID, createHash } from "node:crypto"
import { existsSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import { CourtBoardStoreError, courtBoardStore, type CourtBoardStore } from "@/lib/court-board-store"
import projectsData from "@/data/projects.json"
import type { Comment, CourtBoardItem, CourtBoardProject, CourtBoardStatus, Project } from "@/lib/types"
import { createReviewAuthorityService } from "@/lib/review-authority/apply"
import { ReviewVerdictStore } from "@/lib/review-authority/store"
import {
  buildWorkflowProposalV1,
  validateHumanIntentDraftV1,
  validateWorkflowProposalV1,
  type HumanIntentDraftV1,
} from "@/lib/human-intent-workflow"
import {
  AgentDockAdapter,
  AgentDockBoundaryError,
  managedDomainClient,
  type ManagedDomainClient,
  agentDockAdapter,
  isForbiddenAgentDockPath,
} from "./agentdock-adapter"
import {
  computeExecutorEvidenceDigest,
  computeReviewerEvidenceDigest,
  LocalMvpStore,
  LocalMvpStoreError,
  localMvpStore,
} from "./store"
import {
  type LocalMvpDecisionKind,
  sameManagedRegistration,
  type LocalMvpExecutorEvidence,
  type LocalMvpReviewerEvidence,
  type LocalMvpRun,
} from "./types"

export class LocalMvpOrchestratorError extends Error {
  readonly code: string
  constructor(message: string, code: string) {
    super(message)
    this.name = "LocalMvpOrchestratorError"
    this.code = code
  }
}

/**
 * Authoritative workspace root validation using realpath resolution.
 */
export function validateWorkspaceRoot(
  projectPath: string,
  allowedProjects: readonly Project[],
): {
  realWorkspaceRoot: string
  matchedProject: Project
} {
  if (!projectPath || typeof projectPath !== "string") {
    throw new LocalMvpOrchestratorError("工作区路径不能为空", "WORKSPACE_PATH_EMPTY")
  }

  if (!existsSync(projectPath)) {
    throw new LocalMvpOrchestratorError(
      `工作区路径不存在（Fail Closed）: ${projectPath}`,
      "WORKSPACE_NOT_FOUND",
    )
  }

  const realPath = realpathSync(projectPath)

  const matched = allowedProjects.find((p) => {
    try {
      const pReal = existsSync(p.path) ? realpathSync(p.path) : resolve(p.path)
      return pReal.toLowerCase() === realPath.toLowerCase()
    } catch {
      return false
    }
  })

  if (!matched) {
    throw new LocalMvpOrchestratorError(
      `工作区路径未在受治理项目列表内登记: ${realPath}`,
      "WORKSPACE_NOT_GOVERNED",
    )
  }

  return { realWorkspaceRoot: realPath, matchedProject: matched }
}

/**
 * Authoritative path validation preventing parent traversal, symlink escapes, and AgentDock private storage access.
 */
export function validatePathInsideWorkspace(
  realWorkspaceRoot: string,
  targetPath: string,
): string {
  if (!targetPath || typeof targetPath !== "string") {
    throw new LocalMvpOrchestratorError("目标文件路径不能为空", "INVALID_PATH")
  }

  if (isForbiddenAgentDockPath(targetPath)) {
    throw new LocalMvpOrchestratorError(
      `安全拦截：禁止访问或修改 AgentDock 私有任务目录：${targetPath}`,
      "AGENTDOCK_PRIVATE_PATH_FORBIDDEN",
    )
  }

  const resolved = resolve(realWorkspaceRoot, targetPath)

  // 1. Direct parent traversal check
  const rel = relative(realWorkspaceRoot, resolved)
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new LocalMvpOrchestratorError(
      `检测到工作区越界遍历攻击（Traversal Escape）: ${targetPath}`,
      "WORKSPACE_TRAVERSAL_DETECTED",
    )
  }

  // 2. Nearest existing parent realpath check (symlink escape detection)
  let cur = resolved
  while (!existsSync(cur) && cur !== dirname(cur)) {
    cur = dirname(cur)
  }

  const realCur = realpathSync(cur)
  const relReal = relative(realWorkspaceRoot, realCur)
  if (relReal.startsWith("..") || isAbsolute(relReal)) {
    throw new LocalMvpOrchestratorError(
      `检测到符号链接指向工作区外部（Symlink Escape）: ${targetPath}`,
      "WORKSPACE_SYMLINK_ESCAPE_DETECTED",
    )
  }

  return resolved
}

export function parseIntentUnderstanding(intentText: string): {
  effect: "read_only" | "governed_mutation_requested" | "unknown"
  environment: "local" | "production" | "unknown"
  credentialExpectation: "none" | "may_be_required" | "explicitly_requested"
  destructiveExpectation: boolean | "unknown"
  prohibited: readonly string[]
  ambiguities: readonly string[]
} {
  const normalized = intentText.normalize("NFC").replace(/\r\n?/g, "\n").toLowerCase()
  const prohibited: string[] = []

  const productionRequested = /\bdeploy\b|\bprod\b|\bproduction\b|发布到|上线|线上|生产|集群/.test(normalized)
  const destructiveRequested = /\bdrop\b|\btruncate\b|\bdelete\b|\bdestroy\b|\bwipe\b|\berase\b|删库|清空表|删除|销毁|清除/.test(normalized)
  const remotePushRequested = /git\s+push|推送远程|remote\s+(?:repo|repository)|远程仓库/.test(normalized)
  const credentialRequested = /credential|api[_ -]?key|access[_ -]?key|token|secret|password|cookie|oauth|凭据|密钥|令牌|密码|认证信息/.test(normalized)
  const paymentRequested = /payment|purchase|buy|charge|billing|付款|支付|购买|下单|扣款/.test(normalized)
  const schedulerRequested = /scheduler|cron|scheduled|定时任务|计划任务|调度器|定时执行|周期执行/.test(normalized)
  const thirdPartyMessageRequested = /send\s+(?:message|email|sms)|message\s+to|notify\s+third|发送.{0,8}(?:消息|邮件|短信)|通知.{0,8}(?:第三方|外部)/.test(normalized)
  const externalWriteRequested = /publish|upload|webhook|external\s+(?:api|system|write)|network\s+write|remote\s+api|对外发布|外部系统|外部\s*api|网络写入|上传/.test(normalized)

  if (productionRequested) prohibited.push("涉及生产环境发布操作")
  if (destructiveRequested) prohibited.push("涉及高危或破坏性写操作")
  if (remotePushRequested) prohibited.push("涉及未经授权的远程仓库推送")
  if (credentialRequested) prohibited.push("涉及凭据、密钥、令牌或认证材料")
  if (paymentRequested) prohibited.push("涉及购买、支付、下单或扣款")
  if (schedulerRequested) prohibited.push("涉及 Scheduler、Cron 或定时任务变更")
  if (thirdPartyMessageRequested) prohibited.push("涉及向第三方发送消息、邮件或通知")
  if (externalWriteRequested) prohibited.push("涉及外部系统、网络写入、上传或发布")

  if (prohibited.length > 0) {
    return {
      effect: "unknown",
      environment: productionRequested ? "production" : "local",
      credentialExpectation: credentialRequested ? "explicitly_requested" : "none",
      destructiveExpectation: destructiveRequested,
      prohibited,
      ambiguities: [...prohibited],
    }
  }

  const isMutation = /(?:^|\W)(?:add|fix|update|refactor|create|write)(?:$|\W)|修改|增加|新增|更新|修复|重构|实现|写/.test(normalized)
  return {
    effect: isMutation ? "governed_mutation_requested" : "read_only",
    environment: "local",
    credentialExpectation: "none",
    destructiveExpectation: false,
    prohibited: [],
    ambiguities: [],
  }
}

export interface LocalMvpOrchestratorDeps {
  managedClient?: ManagedDomainClient
  store?: LocalMvpStore
  adapter?: AgentDockAdapter
  courtBoard?: CourtBoardStore
  projects?: Project[]
  reviewAuthority?: ReturnType<typeof createReviewAuthorityService>
  verdictsDir?: string
}

export class LocalMvpOrchestrator {
  private managedClient: ManagedDomainClient
  private store: LocalMvpStore
  private adapter: AgentDockAdapter
  private courtBoard: CourtBoardStore
  private projects: Project[]
  private reviewAuthority: ReturnType<typeof createReviewAuthorityService>

  constructor(deps?: LocalMvpOrchestratorDeps) {
    this.managedClient = deps?.managedClient ?? managedDomainClient
    this.store = deps?.store ?? localMvpStore
    this.adapter = deps?.adapter ?? agentDockAdapter
    this.courtBoard = deps?.courtBoard ?? courtBoardStore
    this.projects = deps?.projects ?? (projectsData as Project[])
    const verdictsDir = deps?.verdictsDir ?? resolve(process.cwd(), ".data", "review_verdicts")
    this.reviewAuthority =
      deps?.reviewAuthority ??
      createReviewAuthorityService({
        verdicts: new ReviewVerdictStore(verdictsDir),
      })
  }

  async createDraft(input: {
    humanText: string
    projectId: string
    actor?: string
  }): Promise<LocalMvpRun> {
    const trimmed = input.humanText.trim().normalize("NFC").replace(/\r\n?/g, "\n")
    if (!trimmed) {
      throw new LocalMvpOrchestratorError("用户意图描述不能为空", "INTENT_EMPTY")
    }

    const matchedProject = this.projects.find((p) => p.id === input.projectId)
    if (!matchedProject) {
      throw new LocalMvpOrchestratorError(
        `未找到对应项目配置：${input.projectId}`,
        "PROJECT_NOT_FOUND",
      )
    }

    const { realWorkspaceRoot } = validateWorkspaceRoot(
      matchedProject.path,
      this.projects,
    )

    const understanding = parseIntentUnderstanding(trimmed)
    const observedAt = new Date().toISOString()
    const observedContextRef = `ctx-lmvp-${randomUUID()}`
    const intentDraft: HumanIntentDraftV1 = validateHumanIntentDraftV1({
      schemaVersion: 1,
      intentId: `intent-lmvp-${randomUUID()}`,
      sourceRef: `local-mvp-ui-${randomUUID()}`,
      sourceKind: "task_surface",
      sourceActorRef: null,
      capturedAt: observedAt,
      humanGoal: trimmed,
      requestedOutcome: "在本地已登记工作区完成受控办理，并由独立审查与人工终审闭环",
      requestedGovernanceVerb: understanding.effect === "read_only" ? "inspect" : "execute",
      explicitActions: [trimmed],
      explicitConstraints: ["local-only", "production-external-write-authority-0"],
      explicitExclusions: ["git-push", "remote-deploy", "credential-use", "scheduler-mutation"],
      referencedProjectRefs: [input.projectId],
      referencedTaskRefs: [],
      referencedTicketRefs: [],
      referencedProposalRefs: [],
      derivedAssumptions: [],
      ambiguities: [...understanding.ambiguities],
      inferredDependencies: ["agentdock-local-preflight", "independent-review", "human-final-decision"],
      prohibitedOrUnreleasedNeeds: [...understanding.prohibited],
      effectExpectation: understanding.effect,
      environmentExpectation: understanding.environment,
      credentialExpectation: understanding.credentialExpectation,
      destructiveExpectation: understanding.destructiveExpectation,
      observedContextRef,
      observedAt,
      authorityEffect: "none",
      finalTruthAuthority: false,
    })

    const proposal = validateWorkflowProposalV1(
      buildWorkflowProposalV1(
        intentDraft,
        {
          schemaVersion: 1,
          snapshotRef: observedContextRef,
          observedAt,
          targetRefs: [input.projectId],
          targetStateRefs: [`workspace-${input.projectId}`],
          authorityRefs: [],
          reviewRefs: [],
          evidenceRefs: [],
          facts: [
            { key: "workspaceRoot", value: realWorkspaceRoot },
            { key: "productionExternalWriteAuthority", value: 0 },
          ],
        },
        {
          proposalId: `prop-lmvp-${randomUUID()}`,
          proposalVersion: 1,
          supersedesProposalRef: null,
          createdAt: observedAt,
          targetRefs: [input.projectId],
          existingDcosOwner: "human-intent-local-mvp",
          requiredReview: "local-mvp-independent-review",
          requiredCurrentnessChecks: ["workspace-currentness", "agentdock-currentness"],
        },
      ),
    )

    const proposalDigest = proposal.proposalDigest
    const hasBlockers = proposal.blockedReasons.length > 0 || proposal.unresolvedQuestions.length > 0
    const initialState = hasBlockers ? "needs_clarification" : "ready"

    const draft = {
      schemaVersion: 1 as const,
      draftId: `draft-lmvp-${randomUUID().slice(0, 8)}`,
      intentText: trimmed,
      capturedAt: new Date().toISOString(),
      targetProjectId: input.projectId,
      effectExpectation: understanding.effect,
      normalizedIntent: {
        summary: trimmed,
        targetArea: "local_workspace",
        estimatedComplexity: "low" as const,
      },
      clarificationRequired: hasBlockers,
      clarificationReasons: proposal.blockedReasons,
    }

    return this.store.createDraft({
      intentInput: trimmed,
      workspaceRef: input.projectId,
      workspaceRoot: matchedProject.path,
      realWorkspaceRoot,
      proposalDigest,
      proposal,
      draft,
      clarificationReasons: proposal.blockedReasons,
      initialState,
    })
  }

  async createManagedDomain(input: { runId: string }): Promise<LocalMvpRun> {
    const registration = this.managedClient.getRegistration(true)
    if (input.runId !== registration.runId) {
      throw new LocalMvpOrchestratorError("请求不属于预登记验收工单", "MANAGED_REGISTRATION_MISMATCH")
    }
    // This operation owns the one-winner disk lock and explicitly reads back.
    // It MUST finish before the first and only create HTTP request.
    await this.store.claimManagedCreation(registration)
    try {
      const observation = await this.managedClient.create()
      return await this.store.recordManagedCreation(registration, observation)
    } catch (error) {
      const code = error instanceof AgentDockBoundaryError || error instanceof LocalMvpStoreError
        ? error.code : "MANAGED_RESULT_UNCERTAIN"
      await this.store.markManagedCreationUncertain(registration, code).catch(() => undefined)
      // A failed failure-marker write never erases the durable attempt or
      // changes this into success. There is deliberately no create retry.
      throw error
    }
  }

  async inspectManagedDomain(input: { runId: string }): Promise<LocalMvpRun> {
    const registration = this.managedClient.getRegistration(false)
    if (input.runId !== registration.runId) {
      throw new LocalMvpOrchestratorError("请求不属于预登记验收工单", "MANAGED_REGISTRATION_MISMATCH")
    }
    const existing = await this.store.getRun(input.runId)
    if (!existing?.managedCreation || !sameManagedRegistration(existing.managedCreation.registration, registration)) {
      throw new LocalMvpOrchestratorError("没有同一次持久化创建尝试可供观察", "MANAGED_CLAIM_MISMATCH")
    }
    const observation = await this.managedClient.inspect()
    return this.store.recordManagedCreation(registration, observation)
  }

  async startRun(input: { runId: string; actor?: string }): Promise<LocalMvpRun> {
    const existing = await this.store.getRun(input.runId)
    if (!existing) {
      throw new LocalMvpOrchestratorError(`未找到工单：${input.runId}`, "RUN_NOT_FOUND")
    }
    if (existing.managedCreation) {
      throw new LocalMvpOrchestratorError("受管创建观察不授予执行权限；此路径只允许查询观察", "MANAGED_EXECUTION_NOT_ENABLED")
    }

    if (existing.state === "needs_clarification") {
      throw new LocalMvpOrchestratorError(
        `工单存在未澄清事项，无法启动：${existing.clarificationReasons?.join("；")}`,
        "CLARIFICATION_REQUIRED",
      )
    }

    let run: LocalMvpRun = existing
    let retryCount = existing.retryCount ?? 0

    // Handle Retry on Blocked vs Initial Start
    if (existing.state === "blocked") {
      const hasCreatedSession =
        Boolean(existing.executorSessionId) ||
        Boolean(existing.reviewerSessionId) ||
        Boolean(existing.executorEvidence) ||
        Boolean(existing.reviewerEvidence) ||
        existing.blockedPhase === "execution" ||
        existing.blockedPhase === "validation" ||
        existing.blockedPhase === "review"

      if (hasCreatedSession) {
        throw new LocalMvpOrchestratorError(
          `工单 ${existing.runId} 在会话创建后熔断（phase: ${existing.blockedPhase ?? "post-session"}），为防止重复产生副作用或二次创建会话，禁止在原工单重试。必须重新发起新工单。`,
          "POST_SESSION_RETRY_FORBIDDEN",
        )
      }

      retryCount += 1
      run = await this.store.transition(existing.runId, "dispatching", { retryCount })
    } else if (existing.state === "ready") {
      run = await this.store.transition(existing.runId, "human_started", {
        humanStartEvent: {
          startedAt: new Date().toISOString(),
          actor: input.actor ?? "local_human_operator",
          eventId: `evt-start-${randomUUID().slice(0, 8)}`,
        },
      })
      run = await this.store.transition(run.runId, "dispatching")
    } else if (existing.state !== "dispatching") {
      throw new LocalMvpOrchestratorError(
        `当前状态 ${existing.state} 不支持启动执行`,
        "INVALID_STATE_TO_START",
      )
    }

    // 1. Preflight AgentDock Endpoint and Bind Identity
    const preflightRes = await this.adapter.checkEnvironment()
    if (!preflightRes.ready || !preflightRes.identity) {
      run = await this.store.transition(run.runId, "blocked", {
        blockedReason: preflightRes.reasonZh ?? "AgentDock 服务不可用",
        failureReasonZh: preflightRes.reasonZh ?? "AgentDock 服务未就绪",
        blockedPhase: "preflight",
      })
      throw new LocalMvpOrchestratorError(
        `AgentDock 前置检查失败：${preflightRes.reasonZh}`,
        "PREFLIGHT_FAILED",
      )
    }
    const agentDockIdentity = preflightRes.identity

    // 2. Court Board Registration & Identity Collision Verification
    const expectedBoardId = `DCOS-LMVP-${run.runId.slice(-8).toUpperCase()}`
    const boardItems = await this.courtBoard.read()
    const existingBoardItem = boardItems.find((b) => b.id === expectedBoardId)

    if (existingBoardItem) {
      // Strict Board Identity Verification: Check runId, proposalDigest, workspaceRef
      const body = existingBoardItem.body || ""
      const isSameIdentity =
        existingBoardItem.projectId === run.workspaceRef &&
        body.includes(run.runId) &&
        body.includes(run.proposalDigest)

      if (!isSameIdentity) {
        throw new LocalMvpOrchestratorError(
          `Board 工单 ID 冲突：已存在 ID 为 ${expectedBoardId} 的工单，但其身份不匹配当前运行 (runId, proposalDigest 或 projectId 不一致)`,
          "BOARD_IDENTITY_COLLISION",
        )
      }
      run = await this.store.syncExternalState(run.runId, {
        boardItemId: expectedBoardId,
        courtBoardStatus: existingBoardItem.status,
        courtBoardSyncedAt: new Date().toISOString(),
        agentDockIdentity,
      })
    } else {
      // Create new Board Item with in_progress status
      const boardProject: CourtBoardProject = "DCOS"
      await this.courtBoard.update((items) => {
        const newItem: CourtBoardItem = {
          id: expectedBoardId,
          threadId: `THREAD-LMVP-${expectedBoardId.slice(10)}`,
          fromOfficialId: "secretariat",
          toOfficialId: "works",
          type: "task",
          project: boardProject,
          projectId: run.workspaceRef,
          status: "in_progress",
          title: `[Local MVP] ${run.proposal?.summary ?? run.intentInput}`,
          body: `【Local MVP 任务】\nrunId: ${run.runId}\nintent: ${run.intentInput}\nproposalDigest: ${run.proposalDigest}`,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          comments: [
            {
              ts: new Date().toISOString(),
              role: "中书令",
              type: "建议",
              body: `[Local MVP] 人工发起执行，runId=${run.runId}，proposalDigest=${run.proposalDigest}`,
            },
          ],
        }
        return { next: [...items, newItem], result: newItem }
      })

      run = await this.store.syncExternalState(run.runId, {
        boardItemId: expectedBoardId,
        courtBoardStatus: "in_progress",
        courtBoardSyncedAt: new Date().toISOString(),
        agentDockIdentity,
      })
    }

    // 3. Dispatching -> Running with pre-allocated executor sessionId
    const allocatedExecSessionId = `ad-exec-${randomUUID().slice(0, 12)}`
    run = await this.store.transition(run.runId, "running", {
      executorSessionId: allocatedExecSessionId,
      blockedPhase: "execution",
    })

    // 4. Executor Phase
    let execResult
    try {
      execResult = await this.adapter.execute({
        sessionId: allocatedExecSessionId,
        workspaceRoot: run.workspaceRoot,
        taskDescription: run.proposal?.summary ?? run.intentInput,
        allowedPaths: [run.workspaceRoot],
        expectedIdentity: agentDockIdentity,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      run = await this.store.transition(run.runId, "blocked", {
        blockedReason: `执行代理启动失败: ${msg}`,
        failureReasonZh: `执行代理启动失败: ${msg}`,
        blockedPhase: "execution",
        executorSessionId: allocatedExecSessionId,
      })
      throw err
    }

    if (!execResult.success) {
      run = await this.store.transition(run.runId, "execution_failed", {
        failureReasonZh: execResult.errorZh ?? "执行阶段未能成功完成",
      })
      throw new LocalMvpOrchestratorError(
        `执行代理执行失败: ${execResult.errorZh}`,
        "EXECUTOR_FAILED",
      )
    }

    // 5. Authoritative Workspace Enforcement on Executor Output
    for (const changedFile of execResult.changedFiles) {
      try {
        validatePathInsideWorkspace(run.realWorkspaceRoot, changedFile)
      } catch (pathErr) {
        const errorMsg = pathErr instanceof Error ? pathErr.message : String(pathErr)
        run = await this.store.transition(run.runId, "blocked", {
          blockedReason: `执行产出文件安全拦截：${errorMsg}`,
          failureReasonZh: `执行产出文件校验未通过（越界或非法路径）：${errorMsg}`,
          blockedPhase: "validation",
          executorSessionId: execResult.sessionId,
        })
        throw pathErr
      }
    }

    // 6. Freeze Executor Evidence with Identity Binding
    const execSessionId = execResult.sessionId
    const frozenAt = new Date().toISOString()
    const evidencePayload = {
      schemaVersion: 1 as const,
      sessionId: execSessionId,
      workspaceRoot: run.workspaceRoot,
      changedFiles: [...execResult.changedFiles],
      diffStat: execResult.diffStat,
      unifiedDiff: execResult.unifiedDiff,
      exitCode: execResult.exitCode,
      outputSummary: execResult.stdoutSummary,
      frozenAt,
      agentDockIdentity,
    }
    const executorEvidence: LocalMvpExecutorEvidence = {
      ...evidencePayload,
      evidenceDigest: computeExecutorEvidenceDigest(evidencePayload),
    }

    // Transition -> review_pending and update Court Board status
    run = await this.store.transition(run.runId, "review_pending", {
      executorSessionId: executorEvidence.sessionId,
      executorEvidence,
    })

    await this.courtBoard.update((items) => {
      const idx = items.findIndex((i) => i.id === run.boardItemId)
      if (idx >= 0) {
        items[idx] = {
          ...items[idx],
          status: "review_pending",
          updatedAt: new Date().toISOString(),
          comments: [
            ...(items[idx].comments ?? []),
            {
              ts: new Date().toISOString(),
              role: "工部",
              type: "汇报",
              body: `[Local MVP Executor 交付提审]\nsessionId: ${executorEvidence.sessionId}\nexecutorEvidenceDigest: ${executorEvidence.evidenceDigest}\nchangedFiles: ${execResult.changedFiles.join(", ")}`,
            },
          ],
        }
      }
      return { next: items, result: undefined }
    })

    // 7. Reviewer Phase with pre-allocated reviewer sessionId
    const allocatedRevSessionId = `ad-rev-${randomUUID().slice(0, 12)}`
    run = await this.store.transition(run.runId, "review_running", {
      reviewerSessionId: allocatedRevSessionId,
      blockedPhase: "review",
    })

    let revResult
    try {
      revResult = await this.adapter.review({
        sessionId: allocatedRevSessionId,
        workspaceRoot: run.workspaceRoot,
        frozenRequest: run.proposal?.summary ?? run.intentInput,
        allowedScope: [run.workspaceRoot],
        diffStat: execResult.diffStat,
        unifiedDiff: execResult.unifiedDiff,
        validationResults: [
          {
            checkName: "workspace-boundary",
            passed: true,
            detail: "所有变更均在登记工作区内且无软链接逃逸",
          },
        ],
        expectedIdentity: agentDockIdentity,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      run = await this.store.transition(run.runId, "blocked", {
        blockedReason: `审查代理启动失败: ${msg}`,
        failureReasonZh: `审查代理启动失败: ${msg}`,
        blockedPhase: "review",
        reviewerSessionId: allocatedRevSessionId,
      })
      throw err
    }

    if (!revResult.success) {
      run = await this.store.transition(run.runId, "review_failed", {
        failureReasonZh: revResult.errorZh ?? "审查代理执行失败",
      })
      throw new LocalMvpOrchestratorError(
        `审查代理未能产生有效审查意见：${revResult.errorZh}`,
        "REVIEWER_FAILED",
      )
    }

    const revSessionId = revResult.sessionId
    const reviewedAt = new Date().toISOString()
    const revPayload = {
      schemaVersion: 1 as const,
      sessionId: revSessionId,
      verdict: revResult.verdict,
      summaryZh: revResult.summaryZh,
      findings: [...revResult.findings],
      reviewedAt,
      agentDockIdentity,
    }
    const reviewerEvidence: LocalMvpReviewerEvidence = {
      ...revPayload,
      evidenceDigest: computeReviewerEvidenceDigest(revPayload),
    }

    // 8. Record Durable ReviewVerdict via ReviewAuthorityService
    const verdictRecord = await this.reviewAuthority.recordVerdict({
      role: "reviewer",
      ticketId: run.boardItemId!,
      executionId: executorEvidence.sessionId,
      operationId: `op-${run.runId}`,
      reviewerId: reviewerEvidence.sessionId,
      evidenceDigest: reviewerEvidence.evidenceDigest,
      decision: reviewerEvidence.verdict === "PASS" ? "approve" : "reject",
      reasoningDigest: createHash("sha256").update(reviewerEvidence.summaryZh, "utf8").digest("hex"),
    })

    if (verdictRecord.kind !== "verdict_recorded") {
      throw new LocalMvpOrchestratorError(
        `独立审查结论登记失败: ${verdictRecord.detail}`,
        "VERDICT_RECORD_FAILED",
      )
    }

    // Append advisory comment to Court Board
    await this.courtBoard.update((items) => {
      const idx = items.findIndex((i) => i.id === run.boardItemId)
      if (idx >= 0) {
        items[idx] = {
          ...items[idx],
          updatedAt: new Date().toISOString(),
          comments: [
            ...(items[idx].comments ?? []),
            {
              ts: new Date().toISOString(),
              role: "御史台",
              type: "审核",
              verdict: reviewerEvidence.verdict === "PASS" ? "通过" : "打回",
              body: `[Local MVP 独立审查意见]\nreviewerSessionId: ${reviewerEvidence.sessionId}\nverdict: ${reviewerEvidence.verdict}\nverdictId: ${verdictRecord.verdict.verdictId}\nreviewerEvidenceDigest: ${reviewerEvidence.evidenceDigest}\n依据 RULE-REVIEW-004，独立审查结论不等于任务完成，须由操作员人工终审。`,
            },
          ],
        }
      }
      return { next: items, result: undefined }
    })

    // Transition to human_decision_pending
    run = await this.store.transition(run.runId, "human_decision_pending", {
      reviewerSessionId: reviewerEvidence.sessionId,
      reviewerEvidence,
      reviewVerdictId: verdictRecord.verdict.verdictId,
    })

    return run
  }

  async submitHumanDecision(input: {
    runId: string
    decision: LocalMvpDecisionKind
    boundProposalDigest: string
    boundExecutorEvidenceDigest: string
    boundReviewerEvidenceDigest: string
    actor?: string
    operatorNote?: string
  }): Promise<LocalMvpRun> {
    const run = await this.store.getRun(input.runId)
    if (!run) {
      throw new LocalMvpOrchestratorError(`未找到工单：${input.runId}`, "RUN_NOT_FOUND")
    }

    // Prevent decision replay
    if (run.humanDecision || run.state === "human_approved" || run.state === "human_rejected") {
      throw new LocalMvpOrchestratorError("该工单已存在生效的人工决议，禁止重复提交", "DECISION_REPLAY_FORBIDDEN")
    }

    if (run.state !== "human_decision_pending") {
      throw new LocalMvpOrchestratorError(
        `当前工单状态为 ${run.state}，无法提交人工决议 (需处于 human_decision_pending)`,
        "DECISION_NOT_ALLOWED",
      )
    }

    // Digest Binding Strict Verification
    if (input.boundProposalDigest !== run.proposalDigest) {
      throw new LocalMvpOrchestratorError(
        `人工决议绑定的提案指纹与当前工单不一致（已过期或陈旧）: ${input.boundProposalDigest} !== ${run.proposalDigest}`,
        "STALE_PROPOSAL_DIGEST",
      )
    }
    if (
      !run.executorEvidence ||
      input.boundExecutorEvidenceDigest !== run.executorEvidence.evidenceDigest
    ) {
      throw new LocalMvpOrchestratorError(
        `人工决议绑定的执行证据指纹与当前工单不一致: ${input.boundExecutorEvidenceDigest} !== ${run.executorEvidence?.evidenceDigest}`,
        "STALE_EXECUTOR_EVIDENCE_DIGEST",
      )
    }
    if (
      !run.reviewerEvidence ||
      input.boundReviewerEvidenceDigest !== run.reviewerEvidence.evidenceDigest
    ) {
      throw new LocalMvpOrchestratorError(
        `人工决议绑定的审查证据指纹与当前工单不一致: ${input.boundReviewerEvidenceDigest} !== ${run.reviewerEvidence?.evidenceDigest}`,
        "STALE_REVIEWER_EVIDENCE_DIGEST",
      )
    }

    // Governed Finalization: Verify ReviewVerdict through ReviewAuthorityService
    if (input.decision === "approve" && run.reviewVerdictId) {
      const checkRes = await this.reviewAuthority.checkFinalization({
        verdictId: run.reviewVerdictId,
        currentEvidenceDigest: run.reviewerEvidence.evidenceDigest,
      })
      if (!checkRes.ok) {
        throw new LocalMvpOrchestratorError(
          `审查权限服务拒绝通过终审: ${checkRes.detail}`,
          "REVIEW_AUTHORITY_REJECTED",
        )
      }
    }

    if (!run.boardItemId) {
      throw new LocalMvpOrchestratorError("工单缺少议事厅关联，不能提交人工决议", "BOARD_ITEM_NOT_LINKED")
    }

    const actor = input.actor ?? "local_human_operator"
    const nextStatus: CourtBoardStatus = input.decision === "approve" ? "done" : "review_pending"
    const idempotencyKey = `finalize:lmvp:${run.runId}:${input.boundProposalDigest}:${input.boundExecutorEvidenceDigest}:${input.boundReviewerEvidenceDigest}`
    const commentPrefix = `【Local MVP 人工受控终审：${input.decision === "approve" ? "通过" : "打回"}】\nactor: `
    const evidenceBlock = `\nrunId: ${run.runId}\nboundProposalDigest: ${input.boundProposalDigest}\nboundExecutorEvidenceDigest: ${input.boundExecutorEvidenceDigest}\nboundReviewerEvidenceDigest: ${input.boundReviewerEvidenceDigest}\noperatorNote: `
    const commentSuffix = `\n幂等键：${idempotencyKey}\n依据 RULE-DONE-001 / RULE-REVIEW-004，本结论由操作员人工行使终审完成权受控转换。`

    const finalVerdictComment: Comment = {
      ts: new Date().toISOString(),
      role: "御史台",
      type: "审核",
      verdict: input.decision === "approve" ? "通过" : "打回",
      body: `${commentPrefix}${actor}${evidenceBlock}${input.operatorNote ?? "无"}${commentSuffix}`,
    }

    // STEP 1: COURT BOARD FINALIZATION MUST OCCUR FIRST
    // If Court Board transition fails, this throws immediately without advancing local store state
    let boardResult: Awaited<ReturnType<CourtBoardStore["appendReviewVerdictAndTransition"]>>
    try {
      boardResult = await this.courtBoard.appendReviewVerdictAndTransition({
        taskId: run.boardItemId,
        comment: finalVerdictComment,
        nextStatus,
        idempotencyKey,
      })
    } catch (error) {
      if (error instanceof CourtBoardStoreError &&
          (error.message.includes("相反审核结论") || error.message.includes("只有 review_pending"))) {
        throw new LocalMvpOrchestratorError("议事厅终审状态已变化，请刷新工单后核对", "DECISION_REPLAY_CONFLICT")
      }
      throw error
    }
    if (boardResult.item.status !== nextStatus) {
      throw new LocalMvpOrchestratorError("议事厅终审状态已变化，请刷新工单后核对", "DECISION_REPLAY_CONFLICT")
    }
    let recordedComment = finalVerdictComment
    let recordedActor = actor
    let recordedNote = input.operatorNote
    if (boardResult.reused) {
      // A retry after the Board write may have lost the original form note on refresh.
      // Persist the actor, note and timestamp that were actually recorded by Board.
      const existing = boardResult.item.comments?.find((comment) =>
        comment.role === "御史台" && comment.type === "审核" &&
        comment.verdict === finalVerdictComment.verdict &&
        comment.body.startsWith(commentPrefix) && comment.body.endsWith(commentSuffix) &&
        comment.body.includes(evidenceBlock))
      if (!existing) {
        throw new LocalMvpOrchestratorError("议事厅已有不同内容的终审记录，需人工核对", "DECISION_REPLAY_CONFLICT")
      }
      const evidenceStart = existing.body.indexOf(evidenceBlock, commentPrefix.length)
      recordedActor = existing.body.slice(commentPrefix.length, evidenceStart)
      const noteStart = evidenceStart + evidenceBlock.length
      const noteEnd = existing.body.length - commentSuffix.length
      const note = existing.body.slice(noteStart, noteEnd)
      if (!recordedActor || noteStart > noteEnd) {
        throw new LocalMvpOrchestratorError("议事厅终审记录格式异常，需人工核对", "DECISION_REPLAY_CONFLICT")
      }
      recordedComment = existing
      recordedNote = note === "无" ? undefined : note
    }

    // STEP 2: LOCAL STORE PERSISTENCE ONLY AFTER BOARD FINALIZATION SUCCEEDS
    const decidedRun = await this.store.recordHumanDecision(input.runId, {
      decision: input.decision,
      decidedAt: recordedComment.ts,
      actor: recordedActor,
      operatorNote: recordedNote,
      boundProposalDigest: input.boundProposalDigest,
      boundExecutorEvidenceDigest: input.boundExecutorEvidenceDigest,
      boundReviewerEvidenceDigest: input.boundReviewerEvidenceDigest,
    })

    return decidedRun
  }

  async reconcileWithCourtBoard(runId: string): Promise<LocalMvpRun> {
    const run = await this.store.getRun(runId)
    if (!run || !run.boardItemId) {
      throw new LocalMvpOrchestratorError(`未找到工单或 Board 关联 ID: ${runId}`, "RUN_NOT_FOUND")
    }

    const boardItems = await this.courtBoard.read()
    const item = boardItems.find((b) => b.id === run.boardItemId)
    if (!item) {
      return run
    }

    // P1-3: Court Board "done" MUST NOT create a second Human authorization path or elevate authority!
    if (item.status === "done" && run.state !== "human_approved") {
      // Sync external board status for visibility, but fail closed: NEVER elevate to human_approved
      await this.store.syncExternalState(run.runId, {
        courtBoardStatus: item.status,
        courtBoardSyncedAt: new Date().toISOString(),
      })
      throw new LocalMvpOrchestratorError(
        `治理分歧检测 (Governance Divergence Detected)：Court Board 状态为 'done'，但本地工单尚未经受控流程批准 (当前状态: ${run.state})。对账不得越权自动提升为 human_approved。`,
        "GOVERNANCE_DIVERGENCE_DETECTED",
      )
    }

    if (item.status !== run.courtBoardStatus) {
      return this.store.syncExternalState(run.runId, {
        courtBoardStatus: item.status,
        courtBoardSyncedAt: new Date().toISOString(),
      })
    }

    return run
  }

  async getRun(runId: string): Promise<LocalMvpRun | null> {
    return this.store.getRun(runId)
  }

  async listRuns(): Promise<readonly LocalMvpRun[]> {
    return this.store.listRuns()
  }
}

export const localMvpOrchestrator = new LocalMvpOrchestrator()
