import type {
  LocalMvpPresentationViewModel,
  LocalMvpRun,
} from "./types"

export function presentLocalMvpRun(run: LocalMvpRun): LocalMvpPresentationViewModel {
  const stepsCount = run.proposal?.steps?.length ?? 0
  const isMutation = run.draft?.effectExpectation === "governed_mutation_requested"
  const sideEffectAssessmentZh = isMutation
    ? "本地工作区文件受控修改（无网络外写，无凭据访问，无生产部署）"
    : "本地只读观察与意图解析（无修改副作用）"

  let statusZh = "未开始"
  switch (run.state) {
    case "draft":
      statusZh = "草稿已创建，待分析"
      break
    case "needs_clarification":
      statusZh = "意图存在歧义或包含未授权外部副作用，需澄清"
      break
    case "ready":
      statusZh = "意图已结构化，等待人工确认办理"
      break
    case "human_started":
      statusZh = "人工已确认办理，正在初始化本地工单"
      break
    case "dispatching":
      statusZh = "正在检测 AgentDock 本机环境并调度执行会话"
      break
    case "running":
      statusZh = "AgentDock 执行代理正在本地工作区作业"
      break
    case "blocked":
      statusZh = `已熔断阻止：${run.blockedReason ?? "AgentDock 服务未就绪"}`
      break
    case "execution_failed":
      statusZh = `执行失败：${run.failureReasonZh ?? "代理未能完成执行"}`
      break
    case "review_pending":
      statusZh = "执行结果与代码差异已冻结，准备独立审查"
      break
    case "review_running":
      statusZh = "独立审查代理正在审计代码改动（只读隔离会话）"
      break
    case "review_failed":
      statusZh = `审查会话异常：${run.failureReasonZh ?? "未能生成合规结论"}`
      break
    case "human_decision_pending":
      statusZh = "审查完毕（仅供参考），等待人工最终“通过”或“打回”"
      break
    case "human_approved":
      statusZh = "人工终审：已通过（仅限本机单机确认）"
      break
    case "human_rejected":
      statusZh = "人工终审：已打回（保留问题现场与审查记录）"
      break
  }

  let verdictZh = "审查尚未开始"
  let verdict: "PASS" | "FAIL" | "PENDING" = "PENDING"
  if (run.reviewerEvidence) {
    verdict = run.reviewerEvidence.verdict
    if (verdict === "PASS") {
      verdictZh = "建议通过 (PASS) — 审查代理未发现越界或高风险缺陷"
    } else {
      verdictZh = "不建议通过 (FAIL) — 存在明显缺陷或审查失败"
    }
  }

  const consequencesOfApproveZh =
    "人工通过后果：确认接受当前执行代理生成的本地改动事实与审查意见；该操作仅在当前本地工单完成闭环，不代表生产发布或外部写权限释放。"

  const consequencesOfRejectZh =
    "人工打回后果：拒绝当前改动结果，保留审查缺陷记录与原始 diff；工单结束为打回状态，不进入完成态，不推进后续流程。"

  const unresolvedUncertaintyZh = run.clarificationReasons && run.clarificationReasons.length > 0
    ? `存在未明确事项：${run.clarificationReasons.join("；")}`
    : run.state === "blocked" || run.state === "execution_failed" || run.state === "review_failed"
      ? `流程受阻原因：${run.failureReasonZh || run.blockedReason || "系统未就绪"}`
      : "当前单机实验范围无未决技术不确定性"

  const attentionRequiredZh = run.state === "human_decision_pending"
    ? "请仔细核对上方列出的变更文件列表及审查代理建议，随后点击下方“通过”或“打回”完成治理决议。"
    : run.state === "needs_clarification"
      ? "意图包含未授权操作或歧义，请调整需求描述后重新发起。"
      : run.state === "blocked"
        ? "请确认本机 AgentDock 服务是否在 127.0.0.1:8765 正常启动且未被防火墙阻断。"
        : "暂无待人工干预事项"

  return {
    runId: run.runId,
    state: run.state,
    humanRequest: {
      naturalLanguageInput: run.intentInput,
      capturedAt: run.humanStartEvent?.startedAt ?? run.createdAt,
    },
    dcosUnderstanding: {
      summaryZh: run.proposal?.summary ?? run.intentInput,
      expectedOutcome: run.proposal?.expectedHumanOutcome ?? "完成本地变更",
      workspaceRef: run.workspaceRef,
      workspaceRoot: run.workspaceRoot,
      proposalDigest: run.proposalDigest ?? "未计算",
      stepsCount,
      sideEffectAssessmentZh,
    },
    executionReport: {
      executorSessionId: run.executorSessionId,
      statusZh,
      changedFiles: run.executorEvidence?.changedFiles ?? [],
      diffStat: run.executorEvidence?.diffStat,
      hasDiff: Boolean(run.executorEvidence?.diffStat && run.executorEvidence.diffStat !== "0 files changed"),
      unifiedDiffSummary: run.executorEvidence?.unifiedDiff ? run.executorEvidence.unifiedDiff.slice(0, 500) : undefined,
      validationsPassed: run.executorEvidence ? run.executorEvidence.exitCode === 0 : false,
      frozenDigest: run.executorEvidence?.evidenceDigest,
    },
    reviewReport: {
      reviewerSessionId: run.reviewerSessionId,
      verdict,
      verdictZh,
      advisoryNoticeZh: "依据 RULE-REVIEW-004，审查代理意见仅供参考（Advisory Only），通过审查绝不自动完成工单，终审权独属于人类操作员。",
      findings: run.reviewerEvidence?.findings ?? [],
      reviewDigest: run.reviewerEvidence?.evidenceDigest,
    },
    governanceAssessment: {
      unresolvedUncertaintyZh,
      attentionRequiredZh,
      consequencesOfApproveZh,
      consequencesOfRejectZh,
      reviewerPassDoesNotSettleNoticeZh: "审查代理 PASS 不自动完成任务；最终事实必须经操作员显式审定并调和。",
    },
    rawEvidenceRefs: {
      proposalDigest: run.proposalDigest,
      executorEvidenceDigest: run.executorEvidence?.evidenceDigest,
      reviewerEvidenceDigest: run.reviewerEvidence?.evidenceDigest,
      boardItemId: run.boardItemId,
    },
    humanDecisionOutcome: run.humanDecision
      ? {
          decision: run.humanDecision.decision,
          decidedAt: run.humanDecision.decidedAt,
          actor: run.humanDecision.actor,
          note: run.humanDecision.operatorNote,
        }
      : undefined,
  }
}