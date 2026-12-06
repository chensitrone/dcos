import type { CourtBoardStatus } from "@/lib/types"
import { scheduledSha256 } from "@/lib/scheduled-workflow/canonical"
import {
  SCHEDULED_WORKFLOW_POLICY_VERSION,
  type ScheduledWorkflowActivationMode,
  type ScheduledWorkflowPolicy,
} from "@/lib/scheduled-workflow/types"

const ID = /^[A-Za-z0-9._:@/-]{1,240}$/
const PROVENANCE = /^[A-Za-z0-9._:@/-]{1,240}$/
const ONLY_V1_TASK_STATE: CourtBoardStatus = "in_progress"

function requiredText(value: string, label: string, max = 500): string {
  const text = value.trim()
  if (!text || text.length > max) throw new Error(`scheduled-policy-invalid:${label}`)
  return text
}

function requiredId(value: string, label: string): string {
  const text = requiredText(value, label, 240)
  if (!ID.test(text)) throw new Error(`scheduled-policy-invalid:${label}`)
  return text
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`scheduled-policy-invalid:${label}`)
  return value
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) throw new Error(`scheduled-policy-invalid:${label}`)
  return value
}

function iso(value: string, label: string): string {
  const text = requiredText(value, label, 80)
  if (!Number.isFinite(Date.parse(text))) throw new Error(`scheduled-policy-invalid:${label}`)
  return text
}

function microUsd(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value)) throw new Error(`scheduled-policy-invalid:${label}`)
  return BigInt(value).toString()
}

export type ScheduledWorkflowPolicyInput = {
  policyId: string
  approvalRef: string
  enabled: boolean
  activationMode: ScheduledWorkflowActivationMode
  triggerContractRef: string
  triggerPolicy: {
    allowedRegistrationProvenance: string[]
  }
  allowedProjectIds: string[]
  allowedTaskStates: CourtBoardStatus[]
  capacityPolicy: ScheduledWorkflowPolicy["capacityPolicy"]
  ratePolicy: ScheduledWorkflowPolicy["ratePolicy"]
  budgetPolicy?: {
    maxScheduledMicrousdPerProposal?: string
  }
  createdAt: string
  supersedes?: string
}

/**
 * Normal production construction refuses `admitted_execution_enabled` while
 * ND-002 remains Deferred. Tests may explicitly request a simulation-only
 * construction to exercise the dry-run `would_admit` path; the resulting
 * policy still carries no execution authority.
 */
export function createScheduledWorkflowPolicy(
  input: ScheduledWorkflowPolicyInput,
  options: { allowActivationSimulation?: boolean } = {},
): ScheduledWorkflowPolicy {
  if (input.activationMode === "admitted_execution_enabled" && !options.allowActivationSimulation) {
    throw new Error("scheduled-policy-activation-not-authorized")
  }

  const policyId = requiredId(input.policyId, "policyId")
  const approvalRef = requiredId(input.approvalRef, "approvalRef")
  const triggerContractRef = requiredText(input.triggerContractRef, "triggerContractRef")
  const allowedProjectIds = [...new Set(input.allowedProjectIds.map((value) => requiredId(value, "allowedProjectIds")))].sort()
  if (allowedProjectIds.length < 1) throw new Error("scheduled-policy-invalid:allowedProjectIds")

  const allowedTaskStates = [...new Set(input.allowedTaskStates)]
  if (allowedTaskStates.length !== 1 || allowedTaskStates[0] !== ONLY_V1_TASK_STATE) {
    throw new Error("scheduled-policy-v1-only-allows-in_progress")
  }

  const allowedRegistrationProvenance = [...new Set(input.triggerPolicy.allowedRegistrationProvenance.map((value) => {
    const text = requiredText(value, "allowedRegistrationProvenance", 240)
    if (!PROVENANCE.test(text)) throw new Error("scheduled-policy-invalid:allowedRegistrationProvenance")
    return text
  }))].sort()
  if (allowedRegistrationProvenance.length < 1) throw new Error("scheduled-policy-invalid:allowedRegistrationProvenance")

  const capacityPolicy = {
    maxQueued: nonNegativeInteger(input.capacityPolicy.maxQueued, "maxQueued"),
    maxNeedsHuman: nonNegativeInteger(input.capacityPolicy.maxNeedsHuman, "maxNeedsHuman"),
    maxOldestAgeMs: nonNegativeInteger(input.capacityPolicy.maxOldestAgeMs, "maxOldestAgeMs"),
    maxItemsWithoutSnapshot: nonNegativeInteger(input.capacityPolicy.maxItemsWithoutSnapshot, "maxItemsWithoutSnapshot"),
    maxFailedOrStaleReviews: nonNegativeInteger(input.capacityPolicy.maxFailedOrStaleReviews, "maxFailedOrStaleReviews"),
    ...(input.capacityPolicy.minReviewDecisionsLast7d === undefined
      ? {}
      : { minReviewDecisionsLast7d: nonNegativeInteger(input.capacityPolicy.minReviewDecisionsLast7d, "minReviewDecisionsLast7d") }),
    maxConcurrentScheduledExecutions: positiveInteger(input.capacityPolicy.maxConcurrentScheduledExecutions, "maxConcurrentScheduledExecutions"),
    maxOpenScheduledProposalsPerTask: positiveInteger(input.capacityPolicy.maxOpenScheduledProposalsPerTask, "maxOpenScheduledProposalsPerTask"),
  }

  const ratePolicy = {
    maxProposalsPerWindow: positiveInteger(input.ratePolicy.maxProposalsPerWindow, "maxProposalsPerWindow"),
    maxWouldAdmitPerWindow: positiveInteger(input.ratePolicy.maxWouldAdmitPerWindow, "maxWouldAdmitPerWindow"),
    windowDurationMs: positiveInteger(input.ratePolicy.windowDurationMs, "windowDurationMs"),
  }

  const base = {
    version: 1 as const,
    policyId,
    policyVersion: SCHEDULED_WORKFLOW_POLICY_VERSION,
    approvalRef,
    approvalAuthority: "human_governance" as const,
    enabled: input.enabled,
    activationMode: input.activationMode,
    targetMode: "existing_task_only" as const,
    triggerContractRef,
    triggerPolicy: {
      requireObservedEnabled: true as const,
      requireNoDrift: true as const,
      requireManagedByDcos: true as const,
      allowedRegistrationProvenance,
    },
    allowedProjectIds,
    allowedTaskStates: [ONLY_V1_TASK_STATE],
    capacityPolicy,
    ratePolicy,
    budgetPolicy: {
      cannotIncreaseTaskBudget: true as const,
      ...(microUsd(input.budgetPolicy?.maxScheduledMicrousdPerProposal, "maxScheduledMicrousdPerProposal") === undefined
        ? {}
        : { maxScheduledMicrousdPerProposal: microUsd(input.budgetPolicy?.maxScheduledMicrousdPerProposal, "maxScheduledMicrousdPerProposal")! }),
    },
    retryPolicy: {
      scheduleLevelAutoRetry: false as const,
      allowOutcomeUncertainRetry: false as const,
      allowUnknownFailureRetry: false as const,
    },
    completionPolicy: {
      maxBoardState: "review_pending" as const,
      canWriteDone: false as const,
    },
    createdAt: iso(input.createdAt, "createdAt"),
    ...(input.supersedes ? { supersedes: requiredId(input.supersedes, "supersedes") } : {}),
    authority: "scheduled_policy_only" as const,
    canCreateTask: false as const,
    canCreateExecution: false as const,
    finalTruthAuthority: false as const,
  }

  return {
    ...base,
    policyDigest: scheduledSha256(base),
  }
}

export function verifyScheduledWorkflowPolicy(policy: ScheduledWorkflowPolicy): void {
  const rebuilt = createScheduledWorkflowPolicy({
    policyId: policy.policyId,
    approvalRef: policy.approvalRef,
    enabled: policy.enabled,
    activationMode: policy.activationMode,
    triggerContractRef: policy.triggerContractRef,
    triggerPolicy: { allowedRegistrationProvenance: policy.triggerPolicy.allowedRegistrationProvenance },
    allowedProjectIds: policy.allowedProjectIds,
    allowedTaskStates: policy.allowedTaskStates,
    capacityPolicy: policy.capacityPolicy,
    ratePolicy: policy.ratePolicy,
    budgetPolicy: { maxScheduledMicrousdPerProposal: policy.budgetPolicy.maxScheduledMicrousdPerProposal },
    createdAt: policy.createdAt,
    ...(policy.supersedes ? { supersedes: policy.supersedes } : {}),
  }, { allowActivationSimulation: true })
  if (rebuilt.policyDigest !== policy.policyDigest) throw new Error("scheduled-policy-digest-mismatch")
  if (policy.authority !== "scheduled_policy_only" || policy.canCreateTask !== false || policy.canCreateExecution !== false || policy.finalTruthAuthority !== false) {
    throw new Error("scheduled-policy-authority-escalation")
  }
}

export type ScheduledWorkflowPolicyApprovalRecord = {
  decisionId: string
  decisionType: string
  actorRole: string
  decision: string
  scope: string
  evidenceRefs: string[]
  finalTruthAuthority: boolean
}

/**
 * Human policy approval is explicit, positive, policy-scoped, and digest-bound.
 * A Human-authored rejection or unrelated operational policy must never count
 * as approval merely because it mentions the same evidence.
 */
export function isHumanApprovedScheduledWorkflowPolicyDecision(
  record: ScheduledWorkflowPolicyApprovalRecord,
  policy: ScheduledWorkflowPolicy,
): boolean {
  return record.decisionId === policy.approvalRef
    && record.decisionType === "operational_policy"
    && record.actorRole === "human"
    && record.decision === "APPROVED"
    && record.scope === `scheduled-workflow-policy:${policy.policyId}`
    && record.evidenceRefs.includes(`scheduled-workflow-policy:${policy.policyDigest}`)
    && record.finalTruthAuthority === false
}
