import type { CourtBoardItem } from "@/lib/types"
import { scheduledSha256, scheduledTaskStateDigest } from "@/lib/scheduled-workflow/canonical"
import { verifyScheduledWorkflowPolicy } from "@/lib/scheduled-workflow/policy"
import { verifyScheduledOccurrenceObservation, verifyScheduledWorkProposal } from "@/lib/scheduled-workflow/proposal"
import type {
  ScheduledAdmissionDecisionCode,
  ScheduledAuthoritySnapshot,
  ScheduledAutonomySnapshot,
  ScheduledBudgetSnapshot,
  ScheduledCapacitySnapshot,
  ScheduledOccurrenceObservation,
  ScheduledWorkflowPolicy,
  ScheduledWorkAdmissionDecision,
  ScheduledWorkProposal,
} from "@/lib/scheduled-workflow/types"

export function createScheduledCapacitySnapshot(input: {
  metrics: ScheduledCapacitySnapshot["metrics"]
  capturedAt: string
}): ScheduledCapacitySnapshot {
  if (!Number.isFinite(Date.parse(input.capturedAt))) throw new Error("scheduled-capacity-invalid:capturedAt")
  const base = { version: 1 as const, capturedAt: input.capturedAt, source: "human_review_queue" as const, metrics: input.metrics }
  const snapshotDigest = scheduledSha256(base)
  return { ...base, snapshotId: `swc-${snapshotDigest.slice(0, 24)}`, snapshotDigest }
}

function decisionFor(code: ScheduledAdmissionDecisionCode): ScheduledWorkAdmissionDecision["decision"] {
  if (code === "would_admit_dry_run") return "would_admit"
  if (code === "stale_task_state") return "stale"
  if (code.startsWith("paused_")) return "paused"
  return "denied"
}

function nonNegativeInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 0
}

function reviewCapacityKnown(snapshot: ScheduledCapacitySnapshot): boolean {
  const m = snapshot.metrics
  if (
    !nonNegativeInteger(m.totalQueued)
    || !nonNegativeInteger(m.pendingCount)
    || !nonNegativeInteger(m.needsHumanCount)
    || !nonNegativeInteger(m.runningReviewCount)
    || !nonNegativeInteger(m.failedOrStaleReviewCount)
    || !nonNegativeInteger(m.itemsWithoutSnapshot)
    || !nonNegativeInteger(m.reviewDecisionsLast24h)
    || !nonNegativeInteger(m.reviewDecisionsLast7d)
    || !Number.isFinite(m.averageReviewDecisionsPerDay7d)
    || m.averageReviewDecisionsPerDay7d < 0
    || (m.oldestAgeMs !== null && (!Number.isFinite(m.oldestAgeMs) || m.oldestAgeMs < 0))
  ) return false
  return Object.values(m.ageBands).every(nonNegativeInteger)
}

function microusd(value: string | null | undefined): bigint | null | "invalid" {
  if (value === null || value === undefined) return null
  if (!/^\d+$/.test(value)) return "invalid"
  return BigInt(value)
}

function budgetGate(policy: ScheduledWorkflowPolicy, proposal: ScheduledWorkProposal, budget: ScheduledBudgetSnapshot | null): ScheduledAdmissionDecisionCode | null {
  if (!budget || budget.status === "unavailable") return "paused_budget_unavailable"
  const requested = microusd(budget.requestedMicrousd)
  const proposalRequested = microusd(proposal.requestedBudgetMicrousd)
  const taskMaximum = microusd(budget.taskBudgetMaximumMicrousd)
  const taskRemaining = microusd(budget.taskBudgetRemainingMicrousd)
  const policyMaximum = microusd(policy.budgetPolicy.maxScheduledMicrousdPerProposal)
  if ([requested, proposalRequested, taskMaximum, taskRemaining, policyMaximum].includes("invalid")) return "denied_budget_invalid"
  if (requested !== proposalRequested) return "denied_budget_invalid"

  const req = requested as bigint | null
  const max = taskMaximum as bigint | null
  const remaining = taskRemaining as bigint | null
  const scheduledMax = policyMaximum as bigint | null

  if (max !== null && remaining !== null && remaining > max) return "denied_budget_invalid"
  if (scheduledMax !== null && req !== null && req > scheduledMax) return "denied_budget_policy_exceeded"
  if (max === null && req !== null) return "denied_budget_task_ceiling"
  if (max !== null && req === null) return "denied_budget_invalid"
  if (max !== null && req !== null && req > max) return "denied_budget_task_ceiling"
  if (remaining !== null && req !== null && req > remaining) return "denied_budget_task_ceiling"
  return null
}

export function evaluateScheduledWorkAdmission(input: {
  proposal: ScheduledWorkProposal
  policy: ScheduledWorkflowPolicy | null
  policyApproved: boolean
  observation: ScheduledOccurrenceObservation
  task: CourtBoardItem | null
  capacity: ScheduledCapacitySnapshot | null
  autonomy: ScheduledAutonomySnapshot | null
  authority?: ScheduledAuthoritySnapshot | null
  budget: ScheduledBudgetSnapshot | null
  activePolicyId: string | null
  now: string
}): ScheduledWorkAdmissionDecision {
  if (!Number.isFinite(Date.parse(input.now))) throw new Error("scheduled-admission-invalid:now")
  verifyScheduledWorkProposal(input.proposal)
  verifyScheduledOccurrenceObservation(input.observation)

  const policy = input.policy
  let code: ScheduledAdmissionDecisionCode = "would_admit_dry_run"

  if (!policy) code = "paused_policy_missing"
  else if (!input.policyApproved) code = "paused_policy_unapproved"
  else {
    try { verifyScheduledWorkflowPolicy(policy) } catch { code = "paused_policy_unapproved" }
  }

  if (code === "would_admit_dry_run" && policy) {
    if (!policy.enabled) code = "paused_policy_disabled"
    else if (policy.activationMode !== "admitted_execution_enabled") code = "paused_activation_not_enabled"
    else if (input.activePolicyId !== policy.policyId) code = "denied_policy_superseded"
  }

  if (code === "would_admit_dry_run" && policy) {
    if (input.observation.observationStatus !== "observed") code = "denied_trigger_unobserved"
    else if (policy.triggerPolicy.requireObservedEnabled && input.observation.observedEnabled !== true) code = "denied_trigger_disabled"
    else if (
      input.observation.triggerContractRef !== policy.triggerContractRef
      || !input.observation.contractRefs.includes(policy.triggerContractRef)
    ) code = "denied_trigger_contract"
    else if (policy.triggerPolicy.requireNoDrift && input.observation.driftCodes.length > 0) code = "denied_trigger_drift"
    else if (input.observation.approvedPolicyRef !== policy.approvalRef) code = "denied_trigger_policy_mismatch"
    else if (policy.triggerPolicy.requireManagedByDcos && !input.observation.managedByDcos) code = "denied_trigger_provenance"
    else if (!policy.triggerPolicy.allowedRegistrationProvenance.includes(input.observation.registrationProvenance)) code = "denied_trigger_provenance"
  }

  if (code === "would_admit_dry_run" && policy) {
    if (!input.task) code = "denied_task_missing"
    else if (!policy.allowedProjectIds.includes(input.task.projectId)) code = "denied_task_project"
    else if (!policy.allowedTaskStates.includes(input.task.status)) code = "denied_task_state"
    else if (scheduledTaskStateDigest(input.task) !== input.proposal.taskStateDigest) code = "stale_task_state"
  }

  if (code === "would_admit_dry_run" && policy) {
    const autonomy = input.autonomy
    if (!autonomy || autonomy.status === "unavailable") code = "paused_capacity_unavailable"
    else if (autonomy.unresolvedOutcomeUncertain) code = "denied_unresolved_execution_truth"
    else if (
      !nonNegativeInteger(autonomy.proposalsInWindow)
      || !nonNegativeInteger(autonomy.wouldAdmitInWindow)
      || !nonNegativeInteger(autonomy.openProposalsForTask)
      || autonomy.concurrentScheduledExecutions === null
      || !nonNegativeInteger(autonomy.concurrentScheduledExecutions)
    ) code = "paused_capacity_unknown"
    else if (autonomy.concurrentScheduledExecutions >= policy.capacityPolicy.maxConcurrentScheduledExecutions) code = "paused_concurrency_limit"
    else if (autonomy.openProposalsForTask >= policy.capacityPolicy.maxOpenScheduledProposalsPerTask) code = "paused_existing_open_proposal"
    else if (
      autonomy.proposalsInWindow >= policy.ratePolicy.maxProposalsPerWindow
      || autonomy.wouldAdmitInWindow > policy.ratePolicy.maxWouldAdmitPerWindow
    ) code = "paused_rate_limit"
  }

  if (code === "would_admit_dry_run" && policy) {
    if (!input.capacity) code = "paused_capacity_unavailable"
    else if (!reviewCapacityKnown(input.capacity)) code = "paused_capacity_unknown"
    else if (input.capacity.metrics.totalQueued > policy.capacityPolicy.maxQueued) code = "paused_queue_limit"
    else if (input.capacity.metrics.needsHumanCount > policy.capacityPolicy.maxNeedsHuman) code = "paused_needs_human"
    else if ((input.capacity.metrics.oldestAgeMs ?? 0) > policy.capacityPolicy.maxOldestAgeMs) code = "paused_oldest_age"
    else if (input.capacity.metrics.itemsWithoutSnapshot > policy.capacityPolicy.maxItemsWithoutSnapshot) code = "paused_no_snapshot"
    else if (input.capacity.metrics.failedOrStaleReviewCount > policy.capacityPolicy.maxFailedOrStaleReviews) code = "paused_failed_or_stale_review"
    else if (
      policy.capacityPolicy.minReviewDecisionsLast7d !== undefined
      && input.capacity.metrics.reviewDecisionsLast7d < policy.capacityPolicy.minReviewDecisionsLast7d
    ) code = "paused_throughput_floor"
  }

  if (code === "would_admit_dry_run") {
    const authority = input.authority
    if (!authority || authority.status === "unavailable") code = "paused_authority_unavailable"
    else if (!authority.authorityGrantActive || authority.authorityGrantRef !== input.proposal.requestedAuthorityGrantRef) code = "denied_authority_grant_missing"
    else if (!authority.workspaceLeaseActive || authority.workspaceLeaseRef !== input.proposal.requestedWorkspaceLeaseRef) code = "denied_workspace_lease_missing"
  }

  if (code === "would_admit_dry_run" && policy) {
    const budgetCode = budgetGate(policy, input.proposal, input.budget)
    if (budgetCode) code = budgetCode
  }

  const authorityPrerequisiteRefs = input.authority?.status === "available"
    ? [input.authority.authorityGrantRef, input.authority.workspaceLeaseRef].sort()
    : []
  const budgetPrerequisiteRefs = input.budget?.status === "available" && input.budget.taskBudgetBindingRef
    ? [input.budget.taskBudgetBindingRef]
    : []
  const evaluationKey = scheduledSha256({
    proposalDigest: input.proposal.proposalDigest,
    policyDigest: policy?.policyDigest ?? input.proposal.policyDigest,
    policyApproved: input.policyApproved,
    observationDigest: input.observation.observationDigest,
    currentTaskStateDigest: input.task ? scheduledTaskStateDigest(input.task) : null,
    capacityDigest: input.capacity?.snapshotDigest ?? null,
    autonomy: input.autonomy,
    authority: input.authority,
    budget: input.budget,
    activePolicyId: input.activePolicyId,
    code,
    authorityPrerequisiteRefs,
    budgetPrerequisiteRefs,
  })
  const base = {
    version: 1 as const,
    schema: "scheduled-work-admission/v1" as const,
    evaluationKey,
    proposalId: input.proposal.proposalId,
    proposalDigest: input.proposal.proposalDigest,
    policyRef: policy?.policyId ?? input.proposal.policyRef,
    policyDigest: policy?.policyDigest ?? input.proposal.policyDigest,
    capacitySnapshotRef: input.capacity?.snapshotId ?? null,
    capacitySnapshotDigest: input.capacity?.snapshotDigest ?? null,
    triggerObservationRef: input.observation.sourceRef,
    triggerObservationDigest: input.observation.observationDigest,
    taskStateDigest: input.proposal.taskStateDigest,
    authorityPrerequisiteRefs,
    budgetPrerequisiteRefs,
    decision: decisionFor(code),
    reasonCodes: [code],
    decidedAt: input.now,
    authority: "scheduled_admission_dry_run_only" as const,
    activationAuthorized: false as const,
    canCreateExecution: false as const,
    requiresExistingExecutionAdmission: true as const,
    providerInvocationCount: 0 as const,
    finalTruthAuthority: false as const,
  }
  return {
    ...base,
    admissionDecisionId: `swa-${evaluationKey.slice(0, 24)}`,
    decisionDigest: scheduledSha256(base),
  }
}
