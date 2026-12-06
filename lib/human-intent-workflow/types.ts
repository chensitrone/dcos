export type HumanIntentSourceKind =
  | "chat"
  | "command"
  | "task_surface"
  | "review_surface"
  | "other"

export type HumanIntentGovernanceVerb =
  | "inspect"
  | "propose"
  | "submit"
  | "continue"
  | "approve"
  | "release"
  | "execute"
  | "finalize"
  | "cancel"
  | "unknown"

export type HumanIntentEffectExpectation =
  | "information_only"
  | "read_only"
  | "governed_mutation_requested"
  | "unknown"

export type HumanIntentEnvironmentExpectation =
  | "local"
  | "test"
  | "staging"
  | "production"
  | "unspecified"

export type HumanIntentCredentialExpectation =
  | "none"
  | "may_be_required"
  | "explicitly_requested"

export interface HumanIntentDraftV1 {
  schemaVersion: 1
  intentId: string
  sourceRef: string
  sourceKind: HumanIntentSourceKind
  sourceActorRef: string | null
  capturedAt: string
  humanGoal: string
  requestedOutcome: string
  requestedGovernanceVerb: HumanIntentGovernanceVerb
  explicitActions: readonly string[]
  explicitConstraints: readonly string[]
  explicitExclusions: readonly string[]
  referencedProjectRefs: readonly string[]
  referencedTaskRefs: readonly string[]
  referencedTicketRefs: readonly string[]
  referencedProposalRefs: readonly string[]
  derivedAssumptions: readonly string[]
  ambiguities: readonly string[]
  inferredDependencies: readonly string[]
  prohibitedOrUnreleasedNeeds: readonly string[]
  effectExpectation: HumanIntentEffectExpectation
  environmentExpectation: HumanIntentEnvironmentExpectation
  credentialExpectation: HumanIntentCredentialExpectation
  destructiveExpectation: boolean | "unknown"
  observedContextRef: string
  observedAt: string
  authorityEffect: "none"
  finalTruthAuthority: false
}

export type WorkflowStepClass =
  | "information"
  | "read_only_observation"
  | "prepare_artifact"
  | "propose_governed_work"
  | "submit_governed_work"
  | "request_existing_execution"
  | "wait_for_review"
  | "wait_for_reconciliation"
  | "human_decision"

export type WorkflowSideEffectClass =
  | "none"
  | "local_read"
  | "local_write"
  | "repository_write"
  | "board_or_control_plane_write"
  | "credential_bearing"
  | "network_read"
  | "network_write"
  | "provider_action"
  | "production_write"
  | "scheduler_mutation"
  | "destructive_or_irreversible"
  | "unknown"

export type WorkflowEnvironmentClass =
  | "local"
  | "test"
  | "staging"
  | "production"
  | "unknown"

export type WorkflowCredentialClass = "none" | "required" | "unknown"

export type WorkflowReversibilityClass =
  | "reversible"
  | "partially_reversible"
  | "irreversible"
  | "unknown"

export interface WorkflowDependencyV1 {
  fromStepId: string
  toStepId: string
  dependencyKind: string
  dependencyOrder: number | null
}

export interface HumanDecisionRequirementV1 {
  decisionKind: string
  actionScope: string
  targetRefs: readonly string[]
}

export interface WorkflowStepV1 {
  stepId: string
  ordinal: number
  title: string
  purpose: string
  stepClass: WorkflowStepClass
  expectedOutput: string
  targetRefs: readonly string[]
  sideEffectClass: WorkflowSideEffectClass
  environmentClass: WorkflowEnvironmentClass
  credentialClass: WorkflowCredentialClass
  reversibilityClass: WorkflowReversibilityClass
  existingDcosOwner: string
  requiredExistingAuthorityRefs: readonly string[]
  requiredHumanDecision: HumanDecisionRequirementV1 | "none"
  requiredReview: string | "none"
  requiredCurrentnessChecks: readonly string[]
  blockedReason: string | null
  unreleasedCapability: string | null
  addedBy: "human_explicit" | "machine_derived"
}

export interface WorkflowProposalV1 {
  schemaVersion: 1
  proposalId: string
  proposalVersion: number
  intentRef: string
  supersedesProposalRef: string | null
  createdAt: string
  summary: string
  expectedHumanOutcome: string
  steps: readonly WorkflowStepV1[]
  dependencies: readonly WorkflowDependencyV1[]
  assumptions: readonly string[]
  unresolvedQuestions: readonly string[]
  targetRefs: readonly string[]
  observedContextRef: string
  observedTargetStateRefs: readonly string[]
  observedAt: string
  requiredHumanDecisions: readonly HumanDecisionRequirementV1[]
  unreleasedCapabilities: readonly string[]
  blockedReasons: readonly string[]
  proposalDigest: string
  authorityEffect: "none"
  taskMutationAuthority: false
  executionAuthority: false
  finalTruthAuthority: false
}

export type ProposalFieldClassification = "A" | "B" | "C"

export interface HumanIntentContextFactV1 {
  key: string
  value: string | number | boolean | null
}

export interface HumanIntentContextSnapshotV1 {
  schemaVersion: 1
  snapshotRef: string
  observedAt: string
  targetRefs: readonly string[]
  targetStateRefs: readonly string[]
  authorityRefs: readonly string[]
  reviewRefs: readonly string[]
  evidenceRefs: readonly string[]
  facts: readonly HumanIntentContextFactV1[]
}

export type HumanIntentWorkState =
  | "draft"
  | "proposed"
  | "submitted"
  | "admitted"
  | "running"
  | "blocked"
  | "controlled_closed"
  | "unknown"

export type HumanIntentExecutionTruth =
  | "not_started"
  | "running"
  | "reported_success"
  | "reported_failure"
  | "uncertain"
  | "reconciled_success"
  | "reconciled_failure"
  | "reconciled_uncertain"

export type HumanIntentReviewState =
  | "not_required"
  | "pending"
  | "pass"
  | "request_revision"
  | "blocked"
  | "unknown"

export type HumanIntentHumanAttention =
  | "none"
  | "clarification_required"
  | "decision_required"
  | "review_result_available"
  | "reconciliation_required"

export interface HumanIntentResultProjectionV1 {
  proposalId: string
  proposalVersion: number
  proposalDigest: string
  workState: HumanIntentWorkState
  executionTruth: HumanIntentExecutionTruth
  reviewState: HumanIntentReviewState
  humanAttention: HumanIntentHumanAttention
  finalGovernedOutcome:
    | "not_established"
    | "reconciled_success"
    | "reconciled_failure"
    | "reconciled_uncertain"
  finalTruthAuthority: false
}
