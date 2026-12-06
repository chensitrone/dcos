/**
 * POST /api/executions — DCOS-RAKAZO-ORCHESTRATOR-INTEGRATION-1 生产执行入口。
 *
 * 升级自 DCOS-RAKAZO-ADAPTER-1(直接点名 Rakazo)：
 *   request → auth → Task requirements → Orchestrator → Runtime Router
 *   → selected runtime → model binding → durable dispatch → real invocation
 *   → normalized result → governance(review_pending, done=0)
 *
 * 铁律：
 * - caller 不能指定 runtimeId(Runtime 由 DCOS Router 选择;override 一律拒绝)
 * - capability missing = hard reject;score 不能救回;no_route 是正常结果
 * - 选中 Runtime 的失败交回 DCOS(Runtime 不自行切换/不自行 fallback)
 * - Task 永不 done(RULE-DONE-001)
 *
 * body: { taskId: string; instruction: string; requirements?: ExecutionRequirements }
 * 成功: { selectedRuntimeId, executionId, dispatchId, status, taskStatus, evidence?, error?, routing? }
 */
import { randomUUID } from "node:crypto"
import { join, resolve } from "node:path"
import { NextRequest, NextResponse } from "next/server"
import { requireConfiguredApiKey } from "@/lib/dcos-api-auth"
import { WorkspaceLeaseStore } from "@/lib/workspace-lease/store"
import { AuthorityGrantIssuanceStore } from "@/lib/authority/issuance-store"
import { AuthorityDecisionEvidenceStore } from "@/lib/execution-binding/evidence"
import { ProductionIdentityResolvers } from "@/lib/execution-binding/resolvers"
import { checkAuthorityBindingPreflight } from "@/lib/execution-binding/admission"
import { createDispatchGrantValidator } from "@/lib/execution-binding/dispatch-gate"
import { executeUnderProjection } from "@/lib/execution-binding/runtime-gate"
import type { ResolvedExecutionAuthority } from "@/lib/execution-binding/wiring"
import { admitExecutionAuthority, resolveExecutionAuthorityIdentity } from "@/lib/execution-binding/wiring"
import { enforceAuthorityAdmissionConstitution } from "@/lib/constitution/enforcement-wiring"
import { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"
import { bindConstitutionToExecution } from "@/lib/constitution/execution-binding"
import { guardActiveRegistryOnly } from "@/lib/constitution/guard"
import { ConstitutionBindingEvidenceStore, DispatchConstitutionBindingEvidenceStore } from "@/lib/constitution/binding-evidence"
import { createDispatchConstitutionValidator } from "@/lib/constitution/dispatch-binding"
import { ConstitutionRegistryEvidenceStore } from "@/lib/constitution/registry-evidence"
import { ConstitutionRegistryStore } from "@/lib/constitution/registry"
import { ActiveConstitutionResolutionError, resolveActiveConstitution, type ActiveConstitutionResolution } from "@/lib/constitution/registry-resolution"
import { StartedConstitutionBindingEvidenceStore } from "@/lib/constitution/started-binding"
import { courtBoardStore } from "@/lib/court-board-store"
import { validateTransition } from "@/lib/court-board-state"
import { routeExecution } from "@/lib/execution-router/router"
import { buildProductionRuntimes, resolveRuntime, runtimeDescriptors, defaultRequirements } from "@/lib/runtimes/registry"
import { DispatchStore } from "@/lib/execution-dispatch/store"
import { dispatchExecution, completeDispatch } from "@/lib/execution-dispatch/lifecycle"
import { OrchestrationStore } from "@/lib/orchestration/store"
import { applyExecutionOutcome, initTaskOrchestration, recordAttempt } from "@/lib/orchestration/orchestrator"
import { bindExecutionModel, ModelBindingStore } from "@/lib/model-router/binding"
import type { ExecutionRequirements, ExecutionResult } from "@/lib/execution-router/types"
import type { TaskExecutionAttempt } from "@/lib/orchestration/types"
import { RAKAZO_RUNTIME_ID, RAKAZO_PROVIDER_ID } from "@/lib/runtimes/rakazo-runtime"
import { HERMES_DEFAULT_PROVIDER } from "@/lib/runtimes/hermes-runtime"
import { operationIdFor } from "@/lib/provider-reconciliation/policy"
import { createProviderReconciliationService } from "@/lib/provider-reconciliation/apply"
import { ProviderOperationStore, ProviderReconciliationStore } from "@/lib/provider-reconciliation/store"
import {
  selectRakazoComputeProfile,
  ComputeProfileStore,
  verifyComputeProfileBinding,
  type ComputeProfileBinding,
  type ComputeProfileRequirements,
} from "@/lib/runtimes/rakazo-compute-profile"
import { buildEnforcementPlan, normalizeLegacyProfile } from "@/lib/runtimes/rakazo-compute-enforcement"
import { resolveRuntimeHealthRouting } from "@/lib/runtimes/health-routing"
import { ExecutionCostStore, RUNTIME_COST_POLICY_VERSION } from "@/lib/runtimes/cost-store"
import type { ProviderUsageEvidence } from "@/lib/runtimes/cost"
import { computeTokenCostMicrousd, pricingDigest } from "@/lib/runtimes/cost"
import { resolveProviderPricing } from "@/lib/providers/pricing-registry"
import { BudgetBindingStore, BudgetReservationStore } from "@/lib/budget/budget-store"
import { buildLedger } from "@/lib/budget/budget-ledger"
import { BUDGET_POLICY_VERSION, type TaskBudgetIntent } from "@/lib/budget/budget-policy"
import { selectBudgetAwareModel, reserveWithBudgetRace } from "@/lib/model-router/budget-aware"
import { createHermesAgentDefaultModelDescriptor, createHermesOpenRouterModelDescriptor, createHarnessModelSet } from "@/lib/model-router/descriptor"
import { CostAccuracyStore } from "@/lib/model-cost/accuracy"
import { CapabilityEvidenceStore } from "@/lib/model-capability/evidence"
import { CAPABILITY_PROBE_CONTRACT_VERSION } from "@/lib/model-capability/probes"
import { DriftEventStore } from "@/lib/model-evidence-drift/store"
import { buildReality, driftStateForModel } from "@/lib/model-evidence-drift/evaluate"
import { AgentAssignmentStore, selectAgents, sealAssignment, createAssignment } from "@/lib/agent-dispatch/selection"
import { buildAgentRequirement, driftStateForSnapshot, descriptorToAgentSnapshot } from "@/lib/agent-dispatch/adapter"
import { AgentSessionStore } from "@/lib/agent-session/store"
import { RuntimeEvidenceFacetStore } from "@/lib/runtime-evidence"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** court_board 规范时间戳:北京时区秒级 +08:00(pre-commit 校验要求,不能用 UTC ISO)。 */
function beijingTs(date = new Date()): string {
  const shifted = new Date(date.getTime() + 8 * 3600 * 1000)
  return shifted.toISOString().replace(/\.\d{3}Z$/, "+08:00")
}

/** 每个 Runtime 的 DCOS 可信 provider 标识(Hermes CLI 实际模型 provider 是 deepseek,须与 invocation 一致;Rakazo 是 opaque runtime-local)。 */
function providerOf(runtimeId: string): string {
  if (runtimeId === "deepseek-harness") return "deepseek"
  if (runtimeId === "hermes-agent") return HERMES_DEFAULT_PROVIDER // "deepseek"
  if (runtimeId === RAKAZO_RUNTIME_ID) return RAKAZO_PROVIDER_ID
  return runtimeId
}

/** 当前 pricing digest(用于 drift reality;无定价 → undefined,不强制 stale)。 */
function pricingDigestFor(providerId: string, modelId: string): string | undefined {
  try {
    const p = resolveProviderPricing({ providerId, modelId, at: new Date().toISOString() })
    return p ? pricingDigest(p) : undefined
  } catch {
    return undefined
  }
}

/** 最小 model selection plan:Rakazo 无 DCOS 控制模型选择 → runtime-default;其他 runtime 用 runtimeId-default。 */
function modelPlanFor(input: {
  taskId: string
  executionId: string
  runtimeId: string
  requirementsDigest: string
  selectedModelId: string
}): {
  modelPlanId: string
  selectedModelId: string
  policyVersion: string
} {
  return {
    modelPlanId: "model-" + randomUUID(),
    selectedModelId: input.selectedModelId,
    policyVersion: "v1",
  }
}

export async function POST(request: NextRequest) {
  const auth = requireConfiguredApiKey(request)
  if (auth) return auth

  let body: { taskId?: string; instruction?: string; requirements?: ExecutionRequirements; runtimeId?: unknown; computerProfile?: unknown; constitutionVersion?: unknown; invariantProfile?: unknown; mode?: string; actorId?: string; workspaceLeaseId?: string; grantId?: string }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 })
  }
  const taskId = body.taskId?.trim()
  const instruction = body.instruction?.trim()
  if (!taskId || !instruction) {
    return NextResponse.json({ error: "缺少 taskId 或 instruction" }, { status: 400 })
  }
  const projectRoot = process.env.DCOS_PROJECT_ROOT ?? "."
  const constitutionEvidence = new ConstitutionViolationEvidenceStore(join(projectRoot, "data", "constitution_violations"))
  const constitutionBindingEvidence = new ConstitutionBindingEvidenceStore(join(projectRoot, "data", "constitution_bindings"))
  const dispatchConstitutionEvidence = new DispatchConstitutionBindingEvidenceStore(join(projectRoot, "data", "dispatch_constitution_bindings"))
  const startedConstitutionBindingEvidence = new StartedConstitutionBindingEvidenceStore(join(projectRoot, "data", "constitution_bindings"))
  const registryEvidence = new ConstitutionRegistryEvidenceStore(join(projectRoot, "data", "constitution_registry_evidence"))
  const constitutionRegistry = new ConstitutionRegistryStore(join(projectRoot, "data", "constitution_registry"), registryEvidence)
  const grantId = body.grantId?.trim()
  if (!grantId) {
    await enforceAuthorityAdmissionConstitution({
      grantId,
      authorityDigest: "",
      bindingValid: false,
      context: {
        actor: "dcos-control-plane:execution-route",
        store: constitutionEvidence,
      },
    })
    return NextResponse.json({ error: "grantId 是必填项(authority credential)", code: "AUTHORITY_GRANT_REQUIRED" }, { status: 403 })
  }
  let activeConstitution: ActiveConstitutionResolution
  try {
    activeConstitution = await resolveActiveConstitution(constitutionRegistry)
  } catch (error) {
    const code = error instanceof ActiveConstitutionResolutionError
      ? error.code
      : "CONSTITUTION_REGISTRY_UNAVAILABLE"
    await guardActiveRegistryOnly({
      requestedConstitutionVersion: body.constitutionVersion,
      requestedInvariantProfile: body.invariantProfile,
      resolutionFailureCode: code,
      context: {
        actor: "dcos-control-plane:execution-creation",
        store: constitutionEvidence,
      },
    })
    return NextResponse.json({ error: (error as Error).message, code }, { status: 403 })
  }
  const activeRegistryGuard = await guardActiveRegistryOnly({
    requestedConstitutionVersion: body.constitutionVersion,
    requestedInvariantProfile: body.invariantProfile,
    activeConstitutionVersion: activeConstitution.constitutionVersion,
    activeInvariantProfile: activeConstitution.invariantProfile,
    context: {
      actor: "dcos-control-plane:execution-creation",
      store: constitutionEvidence,
    },
  })
  if (!activeRegistryGuard.allowed) {
    return NextResponse.json(
      { error: activeRegistryGuard.reason, code: "CONSTITUTION_BINDING_CONFLICT" },
      { status: 403 },
    )
  }
  // §33/§67:caller 不得指定/强制 Runtime;override 一律拒绝
  if (body.runtimeId !== undefined) {
    return NextResponse.json(
      { error: "runtimeId override 被拒绝:Runtime 由 DCOS Router 按任务 requirements 选择" },
      { status: 403 },
    )
  }
  // §18/§61/§100:caller 不得 force compute profile;最终档由 DCOS policy 决定
  if (body.computerProfile !== undefined) {
    return NextResponse.json(
      { error: "computerProfile override 被拒绝:compute profile 由 DCOS policy 按任务需求选择" },
      { status: 403 },
    )
  }

  // 校验 court_board 工单存在且 in_progress(允许执行)
  let item: { id: string; status: string } | undefined
  try {
    item = await courtBoardStore.read().then((items) => items.find((it) => it.id === taskId))
  } catch {
    return NextResponse.json({ error: "议事厅存储不可用" }, { status: 500 })
  }
  if (!item) return NextResponse.json({ error: `court_board 未找到工单 ${taskId}` }, { status: 404 })
  if (item.status !== "in_progress") {
    return NextResponse.json(
      { error: `工单状态 ${item.status} 不允许执行;仅 in_progress 可派单` },
      { status: 409 },
    )
  }



  // Task requirements(caller 可提供,但 taskId 必须一致;缺省用保守默认)
  const requirements: ExecutionRequirements = body.requirements
    ? { ...body.requirements, taskId }
    : defaultRequirements(taskId)
  if (requirements.requiredCapabilities.length === 0) {
    return NextResponse.json({ error: "requiredCapabilities 不能为空" }, { status: 400 })
  }

  // Runtime Router(production candidate set:deepseek-harness/hermes-agent/rakazo)
  const entries = buildProductionRuntimes()

  // DCOS-AGENT-DISPATCH-1:Agent ownership selection 先于 Runtime selection
  //   - 全量 Agent candidates 做 capability hard gate
  //   - insufficient Agent 不产生 assignment / invocation
  //   - 选中 Agent 后，Runtime Router 只能在该 Agent 授权的 runtime binding 内工作
  const allAgentSnapshots = runtimeDescriptors(entries).map(descriptorToAgentSnapshot)
  const agentRequirement = buildAgentRequirement({
    taskId,
    requiredCapabilities: requirements.requiredCapabilities,
    codeIntensity: "none",
  })
  const agentCapEvidenceStore = new CapabilityEvidenceStore(join(projectRoot, "data", "model_capability_evidence"))
  const agentDriftStore = new DriftEventStore(join(projectRoot, "data", "evidence_drift"))
  const agentDriftStates: Record<string, "active" | "suspect" | "stale" | "invalidated" | undefined> = {}
  for (const snapshot of allAgentSnapshots) {
    agentDriftStates[snapshot.officialId] = await driftStateForSnapshot({
      snapshot,
      capabilityStore: agentCapEvidenceStore,
      costRecords: [],
      driftStore: agentDriftStore,
    })
  }
  const agentSelection = selectAgents({
    candidates: allAgentSnapshots,
    requirement: agentRequirement,
    driftStateByAgent: agentDriftStates,
  })
  if (agentSelection.outcome !== "selected") {
    // Agent insufficient → assignment=0,invocation=0(保留可审计 execution context)
    return NextResponse.json(
      {
        error: "no_sufficient_agent",
        detail: `无 Agent 满足任务硬性要求:${agentSelection.rejected.map((r) => r.reason).join(";")}`,
        rejected: agentSelection.rejected.map((r) => ({ agentId: r.agent.officialId, reason: r.reason })),
        driftState: agentDriftStates,
      },
      { status: 422 },
    )
  }
  const selectedAgent = agentSelection.selected!
  const selectedRuntimeId = selectedAgent.runtimeId
  const runtime = resolveRuntime(entries, selectedRuntimeId)
  if (!runtime) {
    return NextResponse.json({ error: `选中 Agent ${selectedAgent.officialId} 的 runtime ${selectedRuntimeId} 未实例化` }, { status: 500 })
  }

  // Execution 身份(持久绑定 selected Agent/runtime,不可变)
  const executionId = selectedRuntimeId + "-" + randomUUID()

  // CI-01 execution-creation preflight:durable grant + identity binding must
  // validate before assignment/session/orchestration records are created.
  const issuanceStore = new AuthorityGrantIssuanceStore(join(projectRoot, "data", "workspace_grants"))
  const evidenceStore = new AuthorityDecisionEvidenceStore(join(projectRoot, "data", "authority_decision_evidence"))
  const actorId = selectedAgent.officialId
  const identityResolvers = new ProductionIdentityResolvers({
    principal: { authMethod: "api-key", credential: process.env.DCOS_API_KEY ?? "", actorId, now: new Date() },
    repository: {
      repositoryId: process.env.DCOS_REPOSITORY_ID ?? "digital-court-os",
      serverRepositoryRoot: resolve(projectRoot),
      now: new Date(),
    },
  })
  let resolvedIdentity: ResolvedExecutionAuthority
  try {
    resolvedIdentity = await resolveExecutionAuthorityIdentity({
      resolvers: identityResolvers,
      repositoryPathClaim: resolve(projectRoot),
      now: new Date(),
    })
  } catch (error) {
    await enforceAuthorityAdmissionConstitution({
      grantId,
      authorityDigest: "",
      bindingValid: false,
      context: {
        actor: "dcos-control-plane:admission",
        executionId,
        runtimeId: selectedRuntimeId,
        store: constitutionEvidence,
      },
    })
    return NextResponse.json({ error: "可信身份解析失败: " + String((error as Error).message), code: "IDENTITY_RESOLUTION_FAILED", grantId }, { status: 403 })
  }
  const authorityPreflight = await checkAuthorityBindingPreflight({
    store: issuanceStore,
    grantId,
    executionId,
    runtimeId: selectedRuntimeId,
    enforcementClass: "admission",
    expectedIdentity: resolvedIdentity.expectedIdentity,
    constitutionEvidence,
    now: new Date(),
  })
  if (!authorityPreflight.ok) {
    return NextResponse.json({ error: authorityPreflight.detail, code: authorityPreflight.code, grantId }, { status: 403 })
  }

  // DCOS-CONSTITUTION-REGISTRY-WIRING-1: Registry resolution + binding must
  // complete before execution-owned assignment/session/orchestration records.
  const constitutionBinding = await bindConstitutionToExecution({
    executionId,
    grantId,
    actor: "dcos-control-plane:execution-creation",
    constitutionVersion: activeConstitution.constitutionVersion,
    constitutionDigest: activeConstitution.constitutionDigest,
    invariantProfile: activeConstitution.invariantProfile,
    registryEvidenceRef: activeConstitution.registryEvidenceRef,
    store: constitutionBindingEvidence,
    now: new Date(),
  })
  if (!constitutionBinding.ok) {
    return NextResponse.json({ error: constitutionBinding.detail, code: constitutionBinding.code }, { status: 403 })
  }

  // Durable AgentAssignment(责任归属,不等于 execution permission)
  const agentAssignmentStore = new AgentAssignmentStore(join(projectRoot, "data", "agent_assignments"))
  const agentAssignment = sealAssignment(
    createAssignment({
      executionId,
      taskId,
      attemptNumber: 1,
      selection: agentSelection,
    }),
  )
  agentAssignment.driftState = agentDriftStates[selectedAgent.officialId]
  agentAssignmentStore.append(agentAssignment)

  // DCOS-AGENT-SESSION-LIFECYCLE-1: durable assignment seal 后创建 AgentSession
  const sessionStore = new AgentSessionStore(join(process.env.DCOS_PROJECT_ROOT ?? ".", ".dcos", "runtime"))
  const sessionId = "session-" + agentAssignment.assignmentId
  try {
    await sessionStore.createSession({
      version: "v1",
      sessionId,
      taskId,
      assignmentId: agentAssignment.assignmentId,
      agentId: agentAssignment.selectedAgentId,
      selectedRuntimeId: agentAssignment.selectedRuntimeId,
      state: "created",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    await sessionStore.transition(sessionId, "started")
  } catch (error) {
    await sessionStore.appendAudit(sessionId, {
      type: "session_creation_failed",
      actor: "system",
      payloadSummary: JSON.stringify({
        taskId,
        assignmentId: agentAssignment.assignmentId,
        error: (error as Error).message,
      }),
      evidenceRef: agentAssignment.assignmentId,
    })
  }

  // Runtime Router 仅处理选中 Agent 授权的 runtime binding
  const filteredEntries = entries.filter((entry) => entry.descriptor.id === selectedRuntimeId)
  // DCOS-BUDGET-POLICY-1:Task-level hard budget(immutable binding + derived ledger)
  //   caller 可声明 budget intent;authority 由 DCOS 校验/绑定;budget 字段不属于 Runtime override
  if ((body as { budget?: TaskBudgetIntent }).budget !== undefined) {
    const intent = (body as { budget: TaskBudgetIntent }).budget
    if (intent.monetary && intent.monetary.currency !== "USD") {
      return NextResponse.json({ error: "budget: v1 仅支持 USD monetary budget" }, { status: 400 })
    }
  }
  const budgetStores = {
    bindings: new BudgetBindingStore(join(projectRoot, "data", "execution_budget", "bindings")),
    reservations: new BudgetReservationStore(join(projectRoot, "data", "execution_budget", "reservations")),
  }
  let taskBudget: { maximumMicrousd: number; remainingMicrousd: number } | undefined
  {
    const intent = (body as { budget?: TaskBudgetIntent }).budget
    if (intent?.monetary) {
      const maxMicrousd = Number(intent.monetary.maximumMicrousd)
      if (!Number.isInteger(maxMicrousd) || maxMicrousd < 0) {
        return NextResponse.json({ error: "budget: maximumMicrousd 必须为非负整数" }, { status: 400 })
      }
      try {
        budgetStores.bindings.bind(taskId, intent.monetary.maximumMicrousd, "task-requirement")
      } catch (err) {
        return NextResponse.json({ error: (err as Error).message }, { status: 409 })
      }
      const binding = budgetStores.bindings.load(taskId)
      const reservations = budgetStores.reservations.list(taskId)
      const ledger = buildLedger({
        taskId,
        binding,
        reservations,
        confirmedSpentMicrousd: "0", // 派生:本轮 confirmed spend 由 cost evidence 汇总(此处简化:新 Execution 前无已结算花费)
        policyVersion: BUDGET_POLICY_VERSION,
      })
      taskBudget = { maximumMicrousd: maxMicrousd, remainingMicrousd: Number(ledger.remainingMicrousd) }
    }
  }
  // DCOS-RUNTIME-HEALTH-RELIABILITY-1:routing 前解析 fresh health + derived reliability
  const healthRouting = await resolveRuntimeHealthRouting({
    runtimeIds: runtimeDescriptors(filteredEntries).map((r) => r.id),
    storeRoot: join(projectRoot, "data", "runtime_health"),
    executionRoot: join(projectRoot, "data", "execution_dispatch"),
    costRoot: join(projectRoot, "data", "execution_cost"),
  })
  const decision = routeExecution({
    taskId,
    requirements,
    runtimes: runtimeDescriptors(filteredEntries),
    healthByRuntime: healthRouting.healthByRuntime,
    reliabilityByRuntime: healthRouting.reliabilityByRuntime,
    costByRuntime: healthRouting.costByRuntime,
    budget: taskBudget,
  })
  if (decision.kind === "budget_not_admissible") {
    // DCOS-BUDGET-POLICY-1:capable+healthy 存在但 hard budget 拒(≠ no_route);invocation=0
    return NextResponse.json(
      {
        error: "budget_not_admissible",
        detail: "存在满足能力/健康要求的 Runtime,但全部无法证明符合 hard budget 授权(monetary unknown / 超出 remaining);不降级硬财务边界。",
        budget: taskBudget,
        requirements,
        rejectedCandidates: decision.reasons,
      },
      { status: 422 },
    )
  }
  if (decision.kind === "no_route") {
    // §42:no_route 是正常结果,不降级、不调用任何 provider
    return NextResponse.json(
      {
        error: "no_route",
        detail: "选中 Agent 后无 eligible runtime 满足任务硬性要求,不降级。",
        requirements,
        rejectedCandidates: decision.reasons,
      },
      { status: 409 },
    )
  }

  // DCOS-BUDGET-POLICY-1 + DCOS-BUDGET-AWARE-MODEL-ROUTING-1:Budget reservation 移到 model 选择后
  const dispatch = new DispatchStore(join(projectRoot, "data", "execution_dispatch"))
  const orch = new OrchestrationStore(join(projectRoot, "data", "orchestration"))
  const bind = new ModelBindingStore(join(projectRoot, "data", "model_bindings"))
  const computeProfiles = new ComputeProfileStore(join(projectRoot, "data", "compute_profile_bindings"))

  // DCOS-BUDGET-POLICY-1 + DCOS-BUDGET-AWARE-MODEL-ROUTING-1:Budget reservation 移到 model 选择后
  //   (model-level estimate 更精确;reserve race 时按确定性顺序重试下一候选;No reservation, no invocation)。
  let budgetReservation: { ok: true; reservedMicrousd: string } | { ok: false; reason: string } | undefined

  // DCOS-RAKAZO-COMPUTE-PROFILE-1:仅 Rakazo selected 时走 Compute Profile Policy(§13/§107)
  let computeProfileBinding: ComputeProfileBinding | null = null
  if (selectedRuntimeId === RAKAZO_RUNTIME_ID) {
    const profileReq = (body.requirements?.compute ?? {}) as unknown as ComputeProfileRequirements
    const profileDecision = selectRakazoComputeProfile(profileReq)
    computeProfileBinding = {
      version: 1,
      executionId,
      runtimeId: RAKAZO_RUNTIME_ID,
      profile: profileDecision.selectedProfile,
      policyVersion: profileDecision.policyVersion,
      requirementsDigest: profileDecision.requirementsDigest,
      createdAt: new Date().toISOString(),
    }
    // binding 必须先于 dispatch prepared 持久化(§29);Selection creates the binding,Restart reads the binding
    try {
      await computeProfiles.save(computeProfileBinding)
    } catch (err) {
      return NextResponse.json(
        { error: "compute profile binding 持久化失败: " + (err as Error).message, executionId },
        { status: 500 },
      )
    }
  }

  // orchestration 账本:attempt 先于 dispatch
  await initTaskOrchestration(orch, taskId, "in_progress")
  const attempt: TaskExecutionAttempt = {
    version: 1,
    attemptId: "attempt-" + taskId + "-1",
    attemptNumber: 1,
    taskId,
    executionId,
    runtimeId: selectedRuntimeId,
    planId: decision.plan.planId,
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const recorded = await recordAttempt(orch, attempt)
  if (!recorded.created) {
    return NextResponse.json({ error: "attempt 记录失败(重复或 execution 占用)" }, { status: 409 })
  }

  // operation identity / cost accuracy store(model selection 前定义,estimate 冻结用)
  const provider = providerOf(selectedRuntimeId)
  const costAccuracy = new CostAccuracyStore(join(projectRoot, "data", "model_cost_accuracy"))
  const operationId = operationIdFor({ ticketId: taskId, executionId, provider })
  // DCOS-MODEL-EVIDENCE-DRIFT-1:governed drift(有 evidence 记录的 model 必经 drift 评估)
  const driftStore = new DriftEventStore(join(projectRoot, "data", "evidence_drift"))

  // model binding(先于 dispatch;Rakazo 用 opaque runtime-local provider)
  // DCOS-BUDGET-AWARE-MODEL-ROUTING-1:Runtime 选定后 model candidates 受治理选择
  //   hard filter → budget gate → minimum sufficient → reliability → cost → deterministic
  //   reservation race:selected reserve 失败 → reload authoritative state → 下一候选(确定性,bounded)
  let selectedModelId: string | undefined
  let selectedModelEstimate: number | undefined
  if (selectedRuntimeId === RAKAZO_RUNTIME_ID) {
    // Rakazo:opaque runtime-local provider,无 model candidate 治理(保持 runtime-default)
    selectedModelId = "runtime-default"
  } else {
    const modelCandidates =
      selectedRuntimeId === "hermes-agent"
        ? [createHermesAgentDefaultModelDescriptor(), createHermesOpenRouterModelDescriptor()]
        : createHarnessModelSet()
    const costEvidences = new ExecutionCostStore(join(projectRoot, "data", "execution_cost")).list()
    // DCOS-MODEL-EVIDENCE-DRIFT-1:governed mode——capability/cost evidence 消费必经 drift 评估
    //   (有 evidence 记录 → driftStateForModel 评估取最严状态;无记录 → undefined 不适用,非"跳过")
    const capEvidenceStore = new CapabilityEvidenceStore(join(projectRoot, "data", "model_capability_evidence"))
    const costAccuracyRecords = new CostAccuracyStore(join(projectRoot, "data", "model_cost_accuracy")).list()
    const modelSelection = selectBudgetAwareModel({
      candidates: modelCandidates,
      requirements: { requiredCapabilities: [] },
      runtimeId: selectedRuntimeId,
      budget: taskBudget ? { remainingMicrousd: taskBudget.remainingMicrousd } : undefined,
      costEvidences,
      driftCheck: {
        state: ({ providerId, modelId, runtimeId }) =>
          driftStateForModel({
            driftStore,
            capabilityRecords: capEvidenceStore.list(),
            costRecords: costAccuracyRecords,
            modelId,
            providerId,
            runtimeId,
            reality: buildReality({
              modelRegistryVersion: modelId,
              currentPricingDigest: pricingDigestFor(providerId, modelId),
              contractVersion: CAPABILITY_PROBE_CONTRACT_VERSION,
            }),
          }),
      },
    })
    if (modelSelection.outcome === "no_sufficient_model") {
      return NextResponse.json({ error: "no_sufficient_model", detail: "无模型满足 capability/security/provider 硬要求;不降级。" }, { status: 409 })
    }
    if (modelSelection.outcome === "budget_not_admissible") {
      return NextResponse.json(
        { error: "budget_not_admissible", detail: "存在 sufficient models 但全部无法取得预算授权(estimate > remaining 或 cost evidence missing);invocation=0。", reasons: modelSelection.reasons },
        { status: 422 },
      )
    }
    // reservation race loop:按确定性顺序 reserve;denied → reload(store 锁内重载)→ 下一候选
    if (taskBudget) {
      const race = reserveWithBudgetRace({
        orderedAdmissible: modelSelection.orderedAdmissible,
        reserve: (estimate) => {
          const r = budgetStores.reservations.reserve({
            taskId,
            executionId,
            reservedMicrousd: String(estimate),
            maximumMicrousd: String(taskBudget.maximumMicrousd),
            confirmedSpentMicrousd: "0",
          })
          return { ok: r.ok }
        },
      })
      if (race.ok) {
        selectedModelId = race.modelId
        selectedModelEstimate = race.estimate
        budgetReservation = { ok: true, reservedMicrousd: String(race.estimate) }
        // DCOS-MODEL-COST-EVIDENCE-ACCURACY-1:estimate invocation 前冻结(immutable,不可回填)
        //   pricing 同步冻结:resolveProviderPricing(at=now) → pricingRef/pricingDigest 绑定本次调用价格表
        try {
          const frozenPricing = resolveProviderPricing({ providerId: provider, modelId: race.modelId, at: new Date().toISOString() })
          costAccuracy.recordEstimate({
            operationId,
            executionId,
            providerId: provider,
            modelId: race.modelId,
            runtimeId: selectedRuntimeId,
            expectedCostMicros: race.estimate,
            reservationAmountMicros: race.estimate,
            pricingRef: frozenPricing?.pricingVersion,
            pricingDigest: frozenPricing ? pricingDigest(frozenPricing) : undefined,
          })
        } catch {
          /* estimate 记录失败不阻断(soft) */
        }
      } else {
        return NextResponse.json(
          { error: "budget_not_admissible", detail: "reservation race:全部 admissible 候选 reserve 失败;invocation=0。" },
          { status: 422 },
        )
      }
    } else {
      selectedModelId = modelSelection.selected.model.id
      selectedModelEstimate = modelSelection.selected.reservationEstimateMicrousd
    }
  }
  const modelPlan = modelPlanFor({
    taskId,
    executionId,
    runtimeId: selectedRuntimeId,
    requirementsDigest: decision.plan.requirementsDigest,
    selectedModelId: selectedModelId ?? "runtime-default",
  })
  const bindingResult = await bindExecutionModel({
    store: bind,
    plan: {
      modelPlanId: modelPlan.modelPlanId,
      taskId,
      executionId,
      runtimeId: selectedRuntimeId,
      selectedModelId: modelPlan.selectedModelId,
      eligibleCandidates: [],
      rejectedCandidates: [],
      requirementsDigest: decision.plan.requirementsDigest,
      policyVersion: modelPlan.policyVersion,
      rationale: { ruleVersion: modelPlan.policyVersion, summary: "runtime-default model binding" },
      createdAt: new Date().toISOString(),
    },
    runtimePlanId: decision.plan.planId,
    provider,
    expectedExecutionId: executionId,
  })
  if (bindingResult.kind !== "bound") {
    return NextResponse.json({ error: "model binding 失败: " + bindingResult.kind }, { status: 500 })
  }

  // DCOS-AUTHORITY-EXECUTION-PRODUCTION-WIRING-ADMISSION-1:admission 从 Lease authority 切换到 Authority Grant。
  // authority credential = body.grantId;身份全部由 server resolver 产生(body.actorId 不再作为身份来源)。
  const mode = body.mode === "ungoverned" ? "ungoverned" as const : "governed" as const
  const leaseId = body.workspaceLeaseId?.trim()
  if (!leaseId) {
    return NextResponse.json({ error: "workspaceLeaseId 是必填项(协调身份)", code: "WORKSPACE_LEASE_REQUIRED" }, { status: 403 })
  }
  const leaseStore = new WorkspaceLeaseStore(join(projectRoot, "data", "workspace_leases"))
  const runtimeEvidenceStore = new RuntimeEvidenceFacetStore(join(projectRoot, "data", "runtime_evidence"))
  const admissionDecision = await admitExecutionAuthority({
    store: issuanceStore,
    resolvers: identityResolvers,
    readLease: async (id) => leaseStore.loadLease(id),
    grantId,
    leaseId,
    executionId,
    runtimeId: selectedRuntimeId,
    taskId,
    bindingExists: mode === "governed" ? (await bind.loadBinding(executionId)) !== null : true,
    repositoryPathClaim: resolve(projectRoot),
    resolvedIdentity,
    evidence: evidenceStore,
    constitutionEvidence,
    now: new Date(),
  })
  if (admissionDecision.outcome === "DENIED") {
    return NextResponse.json({ error: admissionDecision.detail, code: admissionDecision.code, mode, grantId }, { status: 403 })
  }
  // PROVIDER-RECONCILIATION-1:admission 通过后登记 provider operation(identity 权威;store 不可用 → 拒绝 dispatch,provider 调用数=0)。
  const providerOps = new ProviderOperationStore(join(projectRoot, "data", "provider_operations"))
  const providerRecon = new ProviderReconciliationStore(join(projectRoot, "data", "provider_reconciliation"))
  const providerSvc = createProviderReconciliationService({ operations: providerOps, reconciliation: providerRecon })
  let providerOperation
  try {
    providerOperation = await providerSvc.registerOperation({ executionId, ticketId: taskId, provider, state: "admitted" })
  } catch (error) {
    return NextResponse.json(
      { error: "provider operation 登记失败: " + (error as Error).message, executionId, operationId },
      { status: 500 },
    )
  }

  // admission allowed(governed 或显式 ungoverned);dispatch 前已持久化 admission record

  // durable dispatch:prepared → started → real invocation → result_observed
  // profile integrity:binding 必须与 invocation request profile 强一致(§30-33),mismatch → fail closed,invocation count=0
  if (computeProfileBinding) {
    const profileCheck = verifyComputeProfileBinding({
      binding: computeProfileBinding,
      requestProfile: computeProfileBinding.profile,
    })
    if (!profileCheck.ok) {
      await applyExecutionOutcome({ store: orch, taskId, executionId, outcome: "failed" })
      return NextResponse.json(
        { error: profileCheck.reason, kind: "compute_profile_binding_conflict", executionId, taskStatus: "blocked" },
        { status: 409 },
      )
    }
  }
  // PROVIDER-RECONCILIATION-1:provider 调用前标记 started(operation 状态机)。
  try {
    await providerSvc.startOperation(providerOperation.operationId)
  } catch (error) {
    return NextResponse.json(
      { error: "provider operation 无法标记 started: " + (error as Error).message, executionId, operationId },
      { status: 500 },
    )
  }
  const dispatchResult = await dispatchExecution({
    store: dispatch,
    execution: {
      executionId,
      taskId,
      attemptNumber: 1,
      runtimeId: selectedRuntimeId,
      modelPlanId: modelPlan.modelPlanId,
      modelId: modelPlan.selectedModelId,
      providerId: provider,
      operationId,
    },
    binding: bindingResult.binding,
    invocation: {
      executionId,
      runtimeId: selectedRuntimeId,
      modelId: modelPlan.selectedModelId,
      providerId: provider,
    },
    // DCOS-AUTHORITY-EXECUTION-PRODUCTION-WIRING-DISPATCH-1:authority binding(dispatch 前重载重验)。
    grantBinding: {
      grantId,
      authorityDigest: admissionDecision.context.authorityDigest,
    },
    validateGrant: createDispatchGrantValidator({
      store: issuanceStore,
      expectedIdentity: resolvedIdentity.expectedIdentity,
    }),
    // DCOS-CONSTITUTION-DISPATCH-BINDING-1:dispatch 只携带 constitution binding ref。
    constitutionBindingRef: constitutionBinding.evidence.evidenceId,
    validateConstitutionBinding: createDispatchConstitutionValidator({ executionBindingEvidence: constitutionBindingEvidence }),
    constitutionBindingRequired: true,
    // DCOS-CONSTITUTION-STARTED-BINDING-1:started 持久化前 binding 校验 + evidence(失败 fail closed)。
    startedConstitutionBindingEvidence,
    // DCOS-DISPATCH-EVIDENCE-HARDENING-1:dispatch evidence 由 lifecycle 在 invoke 前 emit(fail closed)。
    dispatchConstitutionBindingEvidence: dispatchConstitutionEvidence,
    constitutionEvidence,
    runtimeEvidence: {
      store: runtimeEvidenceStore,
      resolve: (result) => result.runtimeEvidence ?? null,
    },
    invoke: async () => {
      // Runtime 只收到 CapabilityProjection(经 executeUnderProjection 强制 narrowing)。
      const gate = await executeUnderProjection({
        context: admissionDecision.context,
        reason: "production wiring",
        constitutionEvidence,
        invoke: async (projection) => {
          const result = await runtime.execute({
            taskId,
            instruction,
            externalExecutionId: executionId,
            computeProfile: computeProfileBinding?.profile,
            enforcementPlan: computeProfileBinding
              ? buildEnforcementPlan(normalizeLegacyProfile(computeProfileBinding.profile))
              : undefined,
            authorityProjection: projection,
          })
          return {
            outcome: result.status === "succeeded" ? ("succeeded" as const) : ("failed" as const),
            evidence: result.evidence ?? [],
            result,
          }
        },
      })
      if (gate.ok) {
        const raw = gate.result as ExecutionResult | undefined
        return {
          executionId,
          runtimeId: selectedRuntimeId,
          status: gate.outcome,
          ...(raw ?? {}),
          evidence: gate.evidence.map((e) => ({ type: "supporting_runtime_receipt", summary: e.summary, trustLevel: e.trustLevel })),
        }
      }
      if (gate.kind === "denied") {
        return { executionId, runtimeId: selectedRuntimeId, status: "failed", error: { code: gate.reasonCode, message: gate.detail } }
      }
      throw new Error(gate.detail) // outcome_uncertain → dispatch outcome_uncertain,不自动重试
    },
  })

  // DCOS-RUNTIME-COST-EVIDENCE-1:post-execution cost evidence(duration/usage/resource 真实事实;soft,失败不阻断)
  try {
    const observed = dispatchResult.kind === "observed" ? dispatchResult.record : null
    const durationMs =
      observed && observed.startedAt && observed.resultObservedAt
        ? new Date(observed.resultObservedAt).getTime() - new Date(observed.startedAt).getTime()
        : dispatchResult.kind === "observed"
          ? dispatchResult.result.durationMs
          : undefined
    const costStore = new ExecutionCostStore(join(projectRoot, "data", "execution_cost"))
    const usageForSave =
      dispatchResult.kind === "observed" && dispatchResult.result.usage
        ? {
            executionId,
            runtimeId: selectedRuntimeId,
            providerId: provider,
            dcosModelId: modelPlan.selectedModelId,
            providerModelId: `${provider}/${modelPlan.selectedModelId}`,
            inputTokens: dispatchResult.result.usage.inputTokens,
            outputTokens: dispatchResult.result.usage.outputTokens,
            cachedInputTokens: dispatchResult.result.usage.cachedInputTokens,
            sourceType: (dispatchResult.result.usage.sourceType ?? "unknown") as ProviderUsageEvidence["sourceType"],
            trust: "runtime-reported" as const,
            observedAt: new Date().toISOString(),
          }
        : undefined
    // DCOS-PROVIDER-PRICING-EVIDENCE-1:pricing 绑定 + usage → derived monetary estimate(官方 pinned pricing;旧 Execution 不重定价)
    let monetaryMicrousd: number | undefined
    let pricingVersion: string | undefined
    try {
      const pricing = resolveProviderPricing({ providerId: provider, modelId: modelPlan.selectedModelId, at: observed?.startedAt ?? new Date().toISOString() })
      if (pricing && usageForSave && usageForSave.inputTokens !== undefined && usageForSave.outputTokens !== undefined) {
        const cost = computeTokenCostMicrousd({
          inputTokens: usageForSave.inputTokens,
          outputTokens: usageForSave.outputTokens,
          cachedInputTokens: usageForSave.cachedInputTokens,
          pricing,
        })
        if (cost !== null) {
          monetaryMicrousd = cost
          pricingVersion = pricing.pricingVersion
        }
      }
    } catch {
      /* pricing/usage 计算失败 → monetary unknown(不 crash,不猜) */
    }
    costStore.save({
      version: 1,
      executionId,
      runtimeId: selectedRuntimeId,
      providerId: provider,
      modelId: modelPlan.selectedModelId,
      durationMs,
      usage: usageForSave,
      monetaryMicrousd,
      pricingVersion,
      resourceUsage: computeProfileBinding
        ? {
            resourceClass: normalizeLegacyProfile(computeProfileBinding.profile).resourceClass,
            environmentClass: normalizeLegacyProfile(computeProfileBinding.profile).environmentClass,
          }
        : undefined,
      costPolicyVersion: RUNTIME_COST_POLICY_VERSION,
      createdAt: new Date().toISOString(),
    })
  } catch {
    /* cost evidence 失败是 soft degradation,不影响执行结果 */
  }

  // DCOS-MODEL-COST-EVIDENCE-ACCURACY-1:observation 绑定(actual + source + metrics + under-reservation)
  //   actual source = provider_usage_plus_price_schedule(Hermes --usage-file × pinned pricing 重建,非 provider billed)
  //   under-reservation(actual > reserved)→ 显式 safety event,不隐藏
  try {
    const evidence = new ExecutionCostStore(join(projectRoot, "data", "execution_cost")).load(executionId)
    const actual = evidence?.monetaryMicrousd
    const obs = costAccuracy.recordObservation({
      operationId,
      executionId,
      providerId: provider,
      modelId: modelPlan.selectedModelId,
      runtimeId: selectedRuntimeId,
      actualCostMicros: actual,
      actualCostSource: actual !== undefined ? "provider_usage_plus_price_schedule" : "unavailable",
      providerEvidenceRef: actual !== undefined ? `execution_cost/${executionId}` : undefined,
    })
    if (obs.ok && obs.record.metrics?.underReservation) {
      // under-reservation safety event:explicit exposure(consume actual 已在 budget settle 处理,不截断)
      console.log(`[cost-accuracy] RESERVATION_UNDERESTIMATE operation=${operationId} reserved=${obs.record.estimate.reservationAmountMicros} actual=${obs.record.observed?.actualCostMicros}`)
    }
  } catch {
    /* accuracy record 失败是 soft degradation,不影响执行结果 */
  }

  // DCOS-BUDGET-POLICY-1:post-execution budget settlement + reconciliation
  //   actual ≤ budget → consume actual,within_budget;actual > budget → consume actual,over_budget(Task blocked);
  //   monetary unknown → 保持 reserved 为 uncertain exposure(不释放,不假装 0)。
  let budgetReconciliationStatus: "within_budget" | "over_budget" | "unknown" | "not_applicable" = "not_applicable"
  if (budgetReservation?.ok && taskBudget) {
    try {
      const evidence = new ExecutionCostStore(join(projectRoot, "data", "execution_cost")).load(executionId)
      const actual = evidence?.monetaryMicrousd
      if (actual !== undefined) {
        budgetStores.reservations.settle(taskId, executionId, "consumed", String(actual))
        budgetReconciliationStatus = actual <= taskBudget.maximumMicrousd ? "within_budget" : "over_budget"
      } else {
        // monetary unknown:reservation 保持 reserved(uncertain exposure;budget 无法证明满足)
        budgetReconciliationStatus = "unknown"
      }
    } catch {
      budgetReconciliationStatus = "unknown"
    }
  }

  let result: ExecutionResult
  let operationState: string | undefined
  if (dispatchResult.kind === "observed") {
    result = dispatchResult.result
    await completeDispatch(dispatch, executionId)
    // DCOS-DISPATCH-EVIDENCE-HARDENING-1:dispatch constitution binding evidence
    // 已由 dispatchExecution 在 provider invocation 前发出(谁创建 dispatch,谁产生
    // dispatch evidence);route 不再在此处补发,避免 observed-only 缺口。
    // PROVIDER-RECONCILIATION-1:provider 调用结果 → operation 终态(completed/failed),持久化 providerExecutionRef
    try {
      const updated = await providerSvc.transitionOperation(
        providerOperation.operationId,
        result.status === "succeeded" ? "completed" : "failed",
      )
      operationState = updated.state
      if (result.providerExecutionRef !== undefined) {
        const op = await providerOps.loadRecord(providerOperation.operationId)
        if (op && !op.providerExecutionRef) {
          await providerOps.saveRecord({ ...op, providerExecutionRef: result.providerExecutionRef, updatedAt: new Date().toISOString() })
        }
      }
    } catch (error) {
      // operation 记录写入失败:如实上报,不伪装 dispatch 失败
      operationState = "operation-record-error:" + (error as Error).message
    }
  } else if (dispatchResult.kind === "already_completed" || dispatchResult.kind === "already_observed") {
    // 幂等恢复路径:本次未调用 provider → operation 标记 cancelled(不伪造 started)
    try {
      await providerSvc.transitionOperation(providerOperation.operationId, "cancelled")
    } catch { /* best-effort */ }
    result = { executionId, runtimeId: selectedRuntimeId, status: "canceled", error: { code: "runtime_internal_failure", message: "dispatch 已终态" } }
    return NextResponse.json({ error: "dispatch 已存在终态记录", executionId, dispatchId: dispatchResult.record.dispatchId }, { status: 409 })
  } else {
    // started_uncertain / outcome_uncertain → provider_unknown(可对账);其余 → cancelled(provider 未调用)
    const detail = "detail" in dispatchResult ? dispatchResult.detail : "dispatch 未能观察结果"
    await applyExecutionOutcome({ store: orch, taskId, executionId, outcome: "failed" })
    const uncertainKinds = ["started_uncertain", "outcome_uncertain"]
    try {
      const updated = await providerSvc.transitionOperation(
        providerOperation.operationId,
        uncertainKinds.includes(dispatchResult.kind) ? "provider_unknown" : "cancelled",
      )
      operationState = updated.state
    } catch (error) {
      operationState = "operation-record-error:" + (error as Error).message
    }
    return NextResponse.json(
      { error: "dispatch_failed", kind: dispatchResult.kind, detail, executionId, taskStatus: "blocked", operationId, operationState },
      { status: 500 },
    )
  }

  // governance:attempt outcome → Task 状态(succeeded → review_pending;failed → blocked;永不 done)
  // DCOS-BUDGET-POLICY-1:技术成功 + over_budget / reconciliation unknown → blocked(财务治理优先于正常推进)
  const outcome = result.status === "succeeded" ? "succeeded" : "failed"
  await applyExecutionOutcome({ store: orch, taskId, executionId, outcome })
  const nextStatus =
    outcome !== "succeeded"
      ? "blocked"
      : budgetReconciliationStatus === "over_budget"
        ? "blocked"
        : budgetReconciliationStatus === "unknown"
          ? "blocked"
          : "review_pending"
  const bodyText = buildReportBody(result, decision.plan.selectedRuntimeId ?? selectedRuntimeId, provider)

  try {
    await courtBoardStore.update((items) => {
      const target = items.find((it) => it.id === taskId)
      if (!target) throw new Error(`court_board 未找到工单 ${taskId}`)
      const transitionError = validateTransition(target.status, nextStatus, target.comments)
      if (transitionError) throw new Error(transitionError)
      target.status = nextStatus
      target.updatedAt = new Date().toISOString()
      target.comments = [
        ...(target.comments ?? []),
        { ts: beijingTs(), role: "翰林院/Hermes", type: "汇报", body: bodyText },
      ]
      return { next: items, result: { ok: true } }
    })
  } catch (err) {
    return NextResponse.json(
      { error: "court_board 状态更新失败: " + (err as Error).message, executionId, status: result.status },
      { status: 500 },
    )
  }

  return NextResponse.json({
    selectedRuntimeId,
    selectedComputeProfile: computeProfileBinding?.profile,
    executionId,
    operationId,
    operationState,
    dispatchId: dispatchResult.record.dispatchId,
    runtimeId: selectedRuntimeId,
    status: result.status,
    taskStatus: nextStatus,
    evidence: result.evidence,
    error: result.error,
    routing: {
      selectedRuntimeId,
      policyVersion: decision.plan.rationale.ruleVersion,
      eligibleCandidates: decision.plan.eligibleCandidates,
      rejectedCandidates: decision.plan.rejectedCandidates,
    },
  })
}

/** 汇报 body:只含 portable normalized facts + artifact digest + 路由证据,不含 reasoning/cookie/完整上下文。 */
function buildReportBody(result: ExecutionResult, selectedRuntimeId: string, provider: string): string {
  const lines = [
    `[DCOS Execution 汇报] executionId=${result.executionId} runtime=${selectedRuntimeId} provider=${provider} status=${result.status}`,
  ]
  for (const e of result.evidence ?? []) {
    lines.push(`- [${e.type}/${e.trustLevel}] ${e.summary}`)
  }
  if (result.error) lines.push(`- error: ${result.error.code ?? "unknown"}: ${result.error.message}`)
  if (result.output) lines.push(`- output(截断): ${result.output.slice(0, 1500)}`)
  lines.push("依据 RULE-DONE-001,本汇报不授予完成权;请御史台审核。")
  return lines.join("\n")
}
