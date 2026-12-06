import type { CourtBoardStatus } from "@/lib/types"
import type { ReviewQueueMetrics } from "@/lib/review/queue"

export const SCHEDULED_WORKFLOW_STORE_VERSION = 1 as const
export const SCHEDULED_WORKFLOW_POLICY_VERSION = "scheduled-workflow-policy/v1" as const
export const SCHEDULED_WORKFLOW_ADMISSION_SCHEMA = "scheduled-work-admission/v1" as const

export type ScheduledWorkflowActivationMode = "disabled" | "proposal_only" | "admitted_execution_enabled"
export type ScheduledWorkflowCapacityPolicy = { maxQueued:number; maxNeedsHuman:number; maxOldestAgeMs:number; maxItemsWithoutSnapshot:number; maxFailedOrStaleReviews:number; minReviewDecisionsLast7d?:number; maxConcurrentScheduledExecutions:number; maxOpenScheduledProposalsPerTask:number }
export type ScheduledWorkflowRatePolicy = { maxProposalsPerWindow:number; maxWouldAdmitPerWindow:number; windowDurationMs:number }
export type ScheduledWorkflowTriggerPolicy = { requireObservedEnabled:true; requireNoDrift:true; requireManagedByDcos:true; allowedRegistrationProvenance:string[] }
export type ScheduledWorkflowBudgetPolicy = { cannotIncreaseTaskBudget:true; maxScheduledMicrousdPerProposal?:string }

export type ScheduledWorkflowPolicy = {
  version:1; policyId:string; policyVersion:typeof SCHEDULED_WORKFLOW_POLICY_VERSION; policyDigest:string; approvalRef:string; approvalAuthority:"human_governance"; enabled:boolean; activationMode:ScheduledWorkflowActivationMode; targetMode:"existing_task_only"; triggerContractRef:string; triggerPolicy:ScheduledWorkflowTriggerPolicy; allowedProjectIds:string[]; allowedTaskStates:CourtBoardStatus[]; capacityPolicy:ScheduledWorkflowCapacityPolicy; ratePolicy:ScheduledWorkflowRatePolicy; budgetPolicy:ScheduledWorkflowBudgetPolicy; retryPolicy:{scheduleLevelAutoRetry:false;allowOutcomeUncertainRetry:false;allowUnknownFailureRetry:false}; completionPolicy:{maxBoardState:"review_pending";canWriteDone:false}; createdAt:string; supersedes?:string; authority:"scheduled_policy_only"; canCreateTask:false; canCreateExecution:false; finalTruthAuthority:false
}

export type ScheduledOccurrenceObservation = { version:1; triggerId:string; sourceRef:string; scheduledFor:string; observedAt:string; observationDigest:string; triggerContractRef:string; contractRefs:string[]; approvedPolicyRef:string|null; registrationProvenance:string; managedByDcos:boolean; observedEnabled:boolean|null; observationStatus:"observed"|"missing"|"unavailable"; driftCodes:string[]; authority:"trigger_observation_only"; finalTruthAuthority:false }

export type ScheduledWorkProposal = { version:1; proposalId:string; occurrenceKey:string; occurrenceSlotKey:string; triggerId:string; scheduledFor:string; triggerObservationRef:string; triggerObservationDigest:string; policyRef:string; policyDigest:string; taskId:string; taskStateDigest:string; taskObservedStatus:CourtBoardStatus; projectId:string; requestedWorkSummary:string; requestedAuthorityGrantRef:string; requestedWorkspaceLeaseRef:string; requestedBudgetMicrousd?:string; createdAt:string; proposalDigest:string; state:"proposed"; authority:"scheduled_proposal_only"; canCreateTask:false; canCreateExecution:false; finalTruthAuthority:false }

export type ScheduledCapacitySnapshot = { version:1; snapshotId:string; capturedAt:string; source:"human_review_queue"; metrics:ReviewQueueMetrics; snapshotDigest:string }
export type ScheduledWorkflowCounters = { proposalsInWindow:number; wouldAdmitInWindow:number; concurrentScheduledExecutions:number; openProposalsForTask:number }
export type ScheduledAutonomySnapshot = ({status:"available";capturedAt:string;unresolvedOutcomeUncertain:boolean}&ScheduledWorkflowCounters)|{status:"unavailable";capturedAt:string;reason:string}
export type ScheduledAuthoritySnapshot = {status:"available";capturedAt:string;authorityGrantRef:string;authorityGrantActive:boolean;workspaceLeaseRef:string;workspaceLeaseActive:boolean}|{status:"unavailable";capturedAt:string;reason:string}
export type ScheduledBudgetSnapshot = {status:"available";capturedAt:string;taskBudgetBindingRef?:string|null;taskBudgetMaximumMicrousd:string|null;taskBudgetRemainingMicrousd:string|null;requestedMicrousd:string|null}|{status:"unavailable";capturedAt:string;reason:string}

export type ScheduledAdmissionDecisionCode =
 | "would_admit_dry_run" | "paused_policy_missing" | "paused_policy_unapproved" | "paused_policy_disabled" | "paused_activation_not_enabled" | "denied_policy_superseded"
 | "denied_trigger_unobserved" | "denied_trigger_disabled" | "denied_trigger_contract" | "denied_trigger_drift" | "denied_trigger_policy_mismatch" | "denied_trigger_provenance"
 | "denied_task_missing" | "denied_task_project" | "denied_task_state" | "stale_task_state"
 | "paused_capacity_unavailable" | "paused_capacity_unknown" | "paused_queue_limit" | "paused_needs_human" | "paused_oldest_age" | "paused_no_snapshot" | "paused_failed_or_stale_review" | "paused_throughput_floor" | "paused_concurrency_limit" | "paused_existing_open_proposal" | "paused_rate_limit" | "denied_unresolved_execution_truth"
 | "paused_authority_unavailable" | "denied_authority_grant_missing" | "denied_workspace_lease_missing"
 | "paused_budget_unavailable" | "denied_budget_invalid" | "denied_budget_policy_exceeded" | "denied_budget_task_ceiling"
export type ScheduledAdmissionReason = ScheduledAdmissionDecisionCode

export type ScheduledWorkAdmissionDecision = { version:1; schema:typeof SCHEDULED_WORKFLOW_ADMISSION_SCHEMA; admissionDecisionId:string; evaluationKey:string; proposalId:string; proposalDigest:string; policyRef:string; policyDigest:string; capacitySnapshotRef:string|null; capacitySnapshotDigest:string|null; triggerObservationRef:string; triggerObservationDigest:string; taskStateDigest:string; authorityPrerequisiteRefs:string[]; budgetPrerequisiteRefs:string[]; decision:"would_admit"|"paused"|"denied"|"stale"; reasonCodes:ScheduledAdmissionDecisionCode[]; decidedAt:string; decisionDigest:string; authority:"scheduled_admission_dry_run_only"; activationAuthorized:false; canCreateExecution:false; requiresExistingExecutionAdmission:true; providerInvocationCount:0; finalTruthAuthority:false }

export type ScheduledWorkflowProjection = { schemaVersion:1; generatedAt:string; authority:{mode:"dry_run_control_plane";scheduledDeveloperAuthorized:false;canCreateTask:false;canCreateExecution:false;canMutateScheduler:false;canInvokeProvider:false;canRunReviewer:false;canFinalize:false;finalTruthAuthority:false}; metrics:{policies:number;proposals:number;admissionDecisions:number;wouldAdmitDryRuns:number;activePromotionReservations:0}; policies:ScheduledWorkflowPolicy[]; proposals:ScheduledWorkProposal[]; admissionDecisions:ScheduledWorkAdmissionDecision[] }

export type ScheduledWorkflowEvaluationInput = { policyId:string; triggerId:string; scheduledFor:string; taskId:string; requestedWorkSummary:string; authorityGrantRef:string; workspaceLeaseRef:string; requestedBudgetMicrousd?:string }
export type ScheduledWorkflowEvaluation = { proposal:ScheduledWorkProposal|null; proposalReused:boolean; decision:ScheduledWorkAdmissionDecision|null; decisionReused:boolean; terminalCode:ScheduledAdmissionDecisionCode; providerInvocationCount:0; canCreateExecution:false }
