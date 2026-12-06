import type { CourtBoardItem } from "@/lib/types"
import { scheduledSha256, scheduledTaskStateDigest } from "@/lib/scheduled-workflow/canonical"
import type {
  ScheduledOccurrenceObservation,
  ScheduledWorkflowPolicy,
  ScheduledWorkProposal,
} from "@/lib/scheduled-workflow/types"

const REF = /^[A-Za-z0-9._:@/-]{1,240}$/

function bounded(value: string, label: string, max = 2_000): string {
  const text = value.trim()
  if (!text || text.length > max) throw new Error(`scheduled-proposal-invalid:${label}`)
  return text
}

function ref(value: string, label: string): string {
  const text = bounded(value, label, 240)
  if (!REF.test(text)) throw new Error(`scheduled-proposal-invalid:${label}`)
  return text
}

function optionalMicrousd(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value)) throw new Error("scheduled-proposal-invalid:requestedBudgetMicrousd")
  return BigInt(value).toString()
}

export function scheduledOccurrenceSlotKey(input: {
  triggerId: string
  scheduledFor: string
  taskId: string
}): string {
  return scheduledSha256([input.triggerId, input.scheduledFor, input.taskId])
}

export function scheduledOccurrenceKey(input: {
  triggerId: string
  scheduledFor: string
  policyDigest: string
  taskId: string
}): string {
  return scheduledSha256([input.triggerId, input.scheduledFor, input.policyDigest, input.taskId])
}

export function createScheduledOccurrenceObservation(input: Omit<ScheduledOccurrenceObservation, "version" | "observationDigest" | "authority" | "finalTruthAuthority">): ScheduledOccurrenceObservation {
  if (!input.triggerId.trim() || !input.sourceRef.trim()) throw new Error("scheduled-observation-invalid:identity")
  if (!Number.isFinite(Date.parse(input.scheduledFor)) || !Number.isFinite(Date.parse(input.observedAt))) {
    throw new Error("scheduled-observation-invalid:timestamp")
  }
  const base = {
    version: 1 as const,
    triggerId: input.triggerId.trim(),
    sourceRef: input.sourceRef.trim(),
    scheduledFor: input.scheduledFor,
    observedAt: input.observedAt,
    triggerContractRef: input.triggerContractRef.trim(),
    contractRefs: [...new Set(input.contractRefs.map((value) => value.trim()).filter(Boolean))].sort(),
    approvedPolicyRef: input.approvedPolicyRef?.trim() || null,
    registrationProvenance: input.registrationProvenance.trim(),
    managedByDcos: input.managedByDcos,
    observedEnabled: input.observedEnabled,
    observationStatus: input.observationStatus,
    driftCodes: [...new Set(input.driftCodes)].sort(),
    authority: "trigger_observation_only" as const,
    finalTruthAuthority: false as const,
  }
  return { ...base, observationDigest: scheduledSha256(base) }
}

export function verifyScheduledOccurrenceObservation(observation: ScheduledOccurrenceObservation): void {
  const rebuilt = createScheduledOccurrenceObservation({
    triggerId: observation.triggerId,
    sourceRef: observation.sourceRef,
    scheduledFor: observation.scheduledFor,
    observedAt: observation.observedAt,
    triggerContractRef: observation.triggerContractRef,
    contractRefs: observation.contractRefs,
    approvedPolicyRef: observation.approvedPolicyRef,
    registrationProvenance: observation.registrationProvenance,
    managedByDcos: observation.managedByDcos,
    observedEnabled: observation.observedEnabled,
    observationStatus: observation.observationStatus,
    driftCodes: observation.driftCodes,
  })
  if (rebuilt.observationDigest !== observation.observationDigest) throw new Error("scheduled-observation-digest-mismatch")
  if (observation.authority !== "trigger_observation_only" || observation.finalTruthAuthority !== false) {
    throw new Error("scheduled-observation-authority-escalation")
  }
}

export function createScheduledWorkProposal(input: {
  observation: ScheduledOccurrenceObservation
  policy: ScheduledWorkflowPolicy
  task: CourtBoardItem
  requestedWorkSummary: string
  authorityGrantRef: string
  workspaceLeaseRef: string
  requestedBudgetMicrousd?: string
  createdAt: string
}): ScheduledWorkProposal {
  verifyScheduledOccurrenceObservation(input.observation)
  if (!Number.isFinite(Date.parse(input.createdAt))) throw new Error("scheduled-proposal-invalid:createdAt")
  if (input.policy.targetMode !== "existing_task_only") throw new Error("scheduled-proposal-target-mode-invalid")
  const occurrenceSlotKey = scheduledOccurrenceSlotKey({
    triggerId: input.observation.triggerId,
    scheduledFor: input.observation.scheduledFor,
    taskId: input.task.id,
  })
  const occurrenceKey = scheduledOccurrenceKey({
    triggerId: input.observation.triggerId,
    scheduledFor: input.observation.scheduledFor,
    policyDigest: input.policy.policyDigest,
    taskId: input.task.id,
  })
  const base = {
    version: 1 as const,
    proposalId: `swp-${occurrenceKey.slice(0, 24)}`,
    occurrenceKey,
    occurrenceSlotKey,
    triggerId: input.observation.triggerId,
    scheduledFor: input.observation.scheduledFor,
    triggerObservationRef: input.observation.sourceRef,
    triggerObservationDigest: input.observation.observationDigest,
    policyRef: input.policy.policyId,
    policyDigest: input.policy.policyDigest,
    taskId: input.task.id,
    taskStateDigest: scheduledTaskStateDigest(input.task),
    taskObservedStatus: input.task.status,
    projectId: input.task.projectId,
    requestedWorkSummary: bounded(input.requestedWorkSummary, "requestedWorkSummary"),
    requestedAuthorityGrantRef: ref(input.authorityGrantRef, "authorityGrantRef"),
    requestedWorkspaceLeaseRef: ref(input.workspaceLeaseRef, "workspaceLeaseRef"),
    ...(optionalMicrousd(input.requestedBudgetMicrousd) === undefined
      ? {}
      : { requestedBudgetMicrousd: optionalMicrousd(input.requestedBudgetMicrousd)! }),
    createdAt: input.createdAt,
    state: "proposed" as const,
    authority: "scheduled_proposal_only" as const,
    canCreateTask: false as const,
    canCreateExecution: false as const,
    finalTruthAuthority: false as const,
  }
  return { ...base, proposalDigest: scheduledSha256(base) }
}

export function verifyScheduledWorkProposal(proposal: ScheduledWorkProposal): void {
  const { proposalDigest, ...base } = proposal
  if (scheduledSha256(base) !== proposalDigest) throw new Error("scheduled-proposal-digest-mismatch")
  if (proposal.proposalId !== `swp-${proposal.occurrenceKey.slice(0, 24)}`) throw new Error("scheduled-proposal-id-mismatch")
  const slot = scheduledOccurrenceSlotKey({ triggerId: proposal.triggerId, scheduledFor: proposal.scheduledFor, taskId: proposal.taskId })
  if (slot !== proposal.occurrenceSlotKey) throw new Error("scheduled-proposal-slot-mismatch")
  ref(proposal.requestedAuthorityGrantRef, "requestedAuthorityGrantRef")
  ref(proposal.requestedWorkspaceLeaseRef, "requestedWorkspaceLeaseRef")
  optionalMicrousd(proposal.requestedBudgetMicrousd)
  if (proposal.authority !== "scheduled_proposal_only" || proposal.canCreateTask !== false || proposal.canCreateExecution !== false || proposal.finalTruthAuthority !== false) {
    throw new Error("scheduled-proposal-authority-escalation")
  }
}

/**
 * Duplicate scheduler delivery may carry a fresh observation timestamp. Replay
 * compatibility therefore compares governed work semantics, not record time.
 * A changed Task state, policy, requested authority/budget, or work summary is
 * a conflict, not an idempotent replay.
 */
export function scheduledProposalReplayCompatible(left: ScheduledWorkProposal, right: ScheduledWorkProposal): boolean {
  const keys: Array<keyof ScheduledWorkProposal> = [
    "proposalId", "occurrenceKey", "occurrenceSlotKey", "triggerId", "scheduledFor",
    "policyRef", "policyDigest", "taskId", "taskStateDigest", "taskObservedStatus",
    "projectId", "requestedWorkSummary", "requestedAuthorityGrantRef",
    "requestedWorkspaceLeaseRef", "requestedBudgetMicrousd", "state", "authority",
    "canCreateTask", "canCreateExecution", "finalTruthAuthority",
  ]
  return keys.every((key) => left[key] === right[key])
}
