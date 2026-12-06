import type { WorkflowProposalV1 } from "@/lib/human-intent-workflow"

export type LocalMvpProposal = WorkflowProposalV1

export interface LocalMvpDraft {
  readonly schemaVersion: 1
  readonly draftId: string
  readonly intentText: string
  readonly capturedAt: string
  readonly targetProjectId: string
  readonly effectExpectation?: "read_only" | "governed_mutation_requested" | "unknown"
  readonly normalizedIntent: {
    readonly summary: string
    readonly targetArea: string
    readonly estimatedComplexity: "low" | "medium" | "high"
  }
  readonly clarificationRequired: boolean
  readonly clarificationReasons: readonly string[]
}

/**
 * Domain Separation Constants for Canonical Evidence Digest
 */
export const EXECUTOR_EVIDENCE_DOMAIN_V1 = "dcos:local-mvp:executor-evidence:v1" as const
export const REVIEWER_EVIDENCE_DOMAIN_V1 = "dcos:local-mvp:reviewer-evidence:v1" as const

/**
 * Local MVP Lifecycle States (Strictly matching §5):
 * draft -> needs_clarification | ready
 * ready -> human_started
 * human_started -> dispatching
 * dispatching -> running | blocked
 * running -> execution_failed | review_pending
 * review_pending -> review_running
 * review_running -> human_decision_pending | review_failed
 * human_decision_pending -> human_approved | human_rejected
 */
export const LOCAL_MVP_LIFECYCLE_STATES = [
  "draft",
  "needs_clarification",
  "ready",
  "human_started",
  "dispatching",
  "running",
  "blocked",
  "execution_failed",
  "review_pending",
  "review_running",
  "human_decision_pending",
  "review_failed",
  "human_approved",
  "human_rejected",
] as const

export type LocalMvpLifecycleState = typeof LOCAL_MVP_LIFECYCLE_STATES[number]

export const LOCAL_MVP_ALLOWED_TRANSITIONS: Record<LocalMvpLifecycleState, readonly LocalMvpLifecycleState[]> = {
  draft: ["needs_clarification", "ready"],
  needs_clarification: ["draft", "ready"],
  ready: ["human_started"],
  human_started: ["dispatching"],
  dispatching: ["running", "blocked"],
  running: ["execution_failed", "review_pending", "blocked"],
  blocked: ["ready", "dispatching", "human_started"],
  execution_failed: ["ready"],
  review_pending: ["review_running", "blocked"],
  review_running: ["human_decision_pending", "review_failed", "blocked"],
  review_failed: ["review_running", "human_decision_pending", "blocked"],
  human_decision_pending: ["human_approved", "human_rejected"],
  human_approved: [],
  human_rejected: ["ready"],
}

export function isValidLifecycleTransition(
  from: LocalMvpLifecycleState,
  to: LocalMvpLifecycleState,
): boolean {
  if (from === to) return true
  const allowed = LOCAL_MVP_ALLOWED_TRANSITIONS[from]
  return allowed ? allowed.includes(to) : false
}

/**
 * Observed AgentDock Environment Configuration
 */
export interface ObservedAgentDockEnvironment {
  readonly defaultServiceBind: "127.0.0.1:8765"
  readonly loopbackOnly: true
  readonly executionAuthority: "NONE"
  readonly supportedRoles: readonly ["executor", "reviewer"]
}

export const OBSERVED_AGENTDOCK_ENVIRONMENT: ObservedAgentDockEnvironment = {
  defaultServiceBind: "127.0.0.1:8765",
  loopbackOnly: true,
  executionAuthority: "NONE",
  supportedRoles: ["executor", "reviewer"] as const,
}

/**
 * Sanitized AgentDock Service Identity
 */
export interface AgentDockServiceIdentity {
  readonly endpoint: string
  readonly version: string
  readonly commit: string
  readonly status: string
  readonly verifiedAt: string
}

/**
 * Preflight Check Result
 */
export interface LocalMvpPreflightResult {
  readonly ready: boolean
  readonly identity?: AgentDockServiceIdentity
  readonly reasonZh?: string
  readonly observedServiceBind?: string
}

/**
 * Frozen Executor Evidence
 */
export interface LocalMvpExecutorEvidence {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly changedFiles: readonly string[]
  readonly diffStat: string
  readonly unifiedDiff: string
  readonly exitCode: number
  readonly outputSummary: string
  readonly frozenAt: string
  readonly evidenceDigest: string
  readonly agentDockIdentity?: AgentDockServiceIdentity
}

/**
 * Reviewer Verification Finding
 */
export interface LocalMvpReviewFinding {
  readonly ruleId: string
  readonly status: "PASS" | "WARN" | "FAIL"
  readonly messageZh: string
  readonly fileRef?: string
}

/**
 * Frozen Reviewer Evidence
 */
export interface LocalMvpReviewerEvidence {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly verdict: "PASS" | "FAIL"
  readonly summaryZh: string
  readonly findings: readonly LocalMvpReviewFinding[]
  readonly reviewedAt: string
  readonly evidenceDigest: string
  readonly agentDockIdentity?: AgentDockServiceIdentity
}

/**
 * Human Final Decision
 */
export type LocalMvpDecisionKind = "approve" | "reject"

export interface LocalMvpHumanDecision {
  readonly decision: LocalMvpDecisionKind
  readonly decidedAt: string
  readonly actor: string
  readonly operatorNote?: string
  readonly boundProposalDigest: string
  readonly boundExecutorEvidenceDigest: string
  readonly boundReviewerEvidenceDigest: string
}

/**
 * Local MVP Run Record
 */
// Startup-only correlation for ONE pre-registered creation acceptance task.
// No launch command, environment, cwd, credential or state root belongs here.
export interface ManagedAcceptanceRegistration {
  readonly endpoint: string
  readonly runId: string
  readonly proposalDigest: string
  readonly policyDigest: string
  readonly reservationId: string
  readonly ownerId: string
  readonly role: "executor" | "reviewer"
  readonly attemptId: string
  readonly registrationId: string
  readonly expiresAt: string
  readonly isolationRunId?: string
}

export interface ManagedDomainObservation {
  readonly reservationId: string
  readonly ownerId: string
  readonly role: "executor" | "reviewer"
  readonly attemptId: string
  readonly registrationId: string
  readonly domainId: string
  readonly state: "creating" | "created_inactive" | "uncertain" | "closed"
  readonly agentDockSessionId?: string
  readonly remoteSessionId?: string
  readonly processId?: number // diagnostic only, never a recovery/kill capability
  readonly reason?: string
  readonly cleanupFailed?: boolean
  readonly startupCleanup?: "not_started" | "cleaned" | "failed"
  readonly isolationRunId?: string
}

export interface ManagedCreationRecord {
  readonly registration: ManagedAcceptanceRegistration
  readonly state: "create_claimed" | "created_inactive" | "uncertain" | "closed"
  readonly claimedAt: string
  readonly observation?: ManagedDomainObservation
  readonly observedAt?: string
  readonly failureCode?: string
}

const managedRegistrationRequiredKeys = [
  "endpoint", "runId", "proposalDigest", "policyDigest", "reservationId", "ownerId",
  "role", "attemptId", "registrationId", "expiresAt",
] as const
const managedRegistrationOptionalKeys = ["isolationRunId"] as const
const managedRegistrationKeys = [...managedRegistrationRequiredKeys, ...managedRegistrationOptionalKeys] as const

function managedRecordShape(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false
  const allowed = new Set([...required, ...optional])
  return required.every((key) => Object.hasOwn(value, key)) && Reflect.ownKeys(value).every((key) => {
    if (typeof key !== "string" || !allowed.has(key)) return false
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return Boolean(descriptor?.enumerable && Object.hasOwn(descriptor, "value"))
  })
}

function managedReference(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value)
}

function managedTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

export function isManagedAcceptanceRegistration(value: unknown): value is ManagedAcceptanceRegistration {
  if (!managedRecordShape(value, managedRegistrationRequiredKeys, managedRegistrationOptionalKeys)) return false
  if (typeof value.endpoint !== "string" || value.endpoint.length > 2048 ||
      typeof value.runId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(value.runId) ||
      typeof value.proposalDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.proposalDigest) ||
      typeof value.policyDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.policyDigest) ||
      !managedTimestamp(value.expiresAt) || (value.role !== "executor" && value.role !== "reviewer") ||
      (value.isolationRunId !== undefined && (typeof value.isolationRunId !== "string" || !/^[a-f0-9]{32}$/.test(value.isolationRunId)))) return false
  return [value.reservationId, value.ownerId, value.attemptId, value.registrationId].every(managedReference)
}

export function sameManagedRegistration(a: ManagedAcceptanceRegistration, b: ManagedAcceptanceRegistration): boolean {
  return managedRegistrationKeys.every((key) => a[key] === b[key])
}

export function isManagedDomainObservation(value: unknown): value is ManagedDomainObservation {
  if (!managedRecordShape(value,
    ["reservationId", "ownerId", "role", "attemptId", "registrationId", "domainId", "state"],
    ["agentDockSessionId", "remoteSessionId", "processId", "reason", "cleanupFailed", "startupCleanup", "isolationRunId"])) return false
  if (![value.reservationId, value.ownerId, value.attemptId, value.registrationId, value.domainId].every(managedReference) ||
      (value.role !== "executor" && value.role !== "reviewer") ||
      !["creating", "created_inactive", "uncertain", "closed"].includes(value.state as string)) return false
  for (const key of ["agentDockSessionId", "remoteSessionId"] as const) {
    const id = value[key]
    if (id !== undefined && (typeof id !== "string" || !id || id.length > 1024 || id.trim() !== id || /[\x00-\x1f\x7f]/.test(id))) return false
  }
  if (value.agentDockSessionId && value.agentDockSessionId === value.remoteSessionId) return false
  if (value.processId !== undefined && (!Number.isSafeInteger(value.processId) || (value.processId as number) < 1)) return false
  if (value.reason !== undefined && (typeof value.reason !== "string" || !/^[a-z_]{1,80}$/.test(value.reason))) return false
  if (value.cleanupFailed !== undefined && typeof value.cleanupFailed !== "boolean") return false
  if (value.startupCleanup !== undefined && !["not_started", "cleaned", "failed"].includes(value.startupCleanup as string)) return false
  if (value.isolationRunId !== undefined && (typeof value.isolationRunId !== "string" || !/^[a-f0-9]{32}$/.test(value.isolationRunId))) return false
  return value.state !== "created_inactive" || (typeof value.agentDockSessionId === "string" &&
    typeof value.remoteSessionId === "string" && value.cleanupFailed !== true && value.startupCleanup === undefined)
}

export function managedObservationMatches(registration: ManagedAcceptanceRegistration, observation: ManagedDomainObservation): boolean {
  return registration.reservationId === observation.reservationId && registration.ownerId === observation.ownerId &&
    registration.role === observation.role && registration.attemptId === observation.attemptId &&
    registration.registrationId === observation.registrationId && registration.isolationRunId === observation.isolationRunId
}

export function managedIsolationCorrelationVerified(
  registration: ManagedAcceptanceRegistration, observation: ManagedDomainObservation,
): boolean {
  return typeof registration.isolationRunId === "string" && /^[a-f0-9]{32}$/.test(registration.isolationRunId) &&
    observation.isolationRunId === registration.isolationRunId
}

export function isManagedCreationRecord(value: unknown): value is ManagedCreationRecord {
  if (!managedRecordShape(value, ["registration", "state", "claimedAt"], ["observation", "observedAt", "failureCode"]) ||
      !isManagedAcceptanceRegistration(value.registration) || !managedTimestamp(value.claimedAt) ||
      !["create_claimed", "created_inactive", "uncertain", "closed"].includes(value.state as string)) return false
  if (value.failureCode !== undefined && (typeof value.failureCode !== "string" || !/^[A-Z0-9_]{1,96}$/.test(value.failureCode))) return false
  if (value.observation !== undefined && (!isManagedDomainObservation(value.observation) ||
      !managedObservationMatches(value.registration, value.observation) || !managedTimestamp(value.observedAt))) return false
  if (value.observation === undefined && value.observedAt !== undefined) return false
  if (value.state === "create_claimed") return value.observation === undefined && value.failureCode === undefined
  if (value.state === "created_inactive" || value.state === "closed") {
    return isManagedDomainObservation(value.observation) && value.observation.state === value.state
  }
  return true
}

export interface LocalMvpRun {
  readonly managedCreation?: ManagedCreationRecord
  readonly schemaVersion?: 1
  readonly runId: string
  readonly state: LocalMvpLifecycleState
  readonly intentInput: string
  readonly workspaceRef: string
  readonly workspaceRoot: string
  readonly realWorkspaceRoot: string
  readonly proposalDigest: string
  readonly proposal?: LocalMvpProposal
  readonly draft?: LocalMvpDraft
  readonly projection?: unknown
  readonly clarificationReasons?: readonly string[]
  readonly humanStartEvent?: {
    readonly startedAt: string
    readonly actor: string
    readonly eventId: string
  }
  readonly boardItemId?: string
  readonly courtBoardSyncedAt?: string
  readonly courtBoardStatus?: string
  readonly executorSessionId?: string
  readonly executorEvidence?: LocalMvpExecutorEvidence
  readonly reviewerSessionId?: string
  readonly reviewerEvidence?: LocalMvpReviewerEvidence
  readonly reviewVerdictId?: string
  readonly retryCount?: number
  readonly agentDockIdentity?: AgentDockServiceIdentity
  readonly humanDecision?: LocalMvpHumanDecision
  readonly blockedReason?: string
  readonly blockedPhase?: "preflight" | "dispatch" | "execution" | "validation" | "review"
  readonly failureReasonZh?: string
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * Strict Allowed Keys for LocalMvpRun validation on load
 */
export const LOCAL_MVP_RUN_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "managedCreation",
  "schemaVersion",
  "runId",
  "state",
  "intentInput",
  "workspaceRef",
  "workspaceRoot",
  "realWorkspaceRoot",
  "proposalDigest",
  "proposal",
  "draft",
  "projection",
  "clarificationReasons",
  "humanStartEvent",
  "boardItemId",
  "courtBoardSyncedAt",
  "courtBoardStatus",
  "executorSessionId",
  "executorEvidence",
  "reviewerSessionId",
  "reviewerEvidence",
  "reviewVerdictId",
  "retryCount",
  "agentDockIdentity",
  "humanDecision",
  "blockedReason",
  "blockedPhase",
  "failureReasonZh",
  "createdAt",
  "updatedAt",
])

/**
 * Narrowed patch type for external synchronization:
 * Strictly limited to authoritative external projection metadata.
 * Prohibits mutating state, humanDecision, session identities, digests, or evidence!
 */
export interface LocalMvpExternalSyncPatch {
  readonly boardItemId?: string
  readonly courtBoardStatus?: string
  readonly courtBoardSyncedAt?: string
  readonly agentDockIdentity?: AgentDockServiceIdentity
}

/**
 * Explicit forbidden keys for external sync to prevent authority escape hatches
 */
export const FORBIDDEN_EXTERNAL_SYNC_KEYS: ReadonlySet<string> = new Set([
  "managedCreation",
  "state",
  "humanDecision",
  "proposalDigest",
  "proposal",
  "draft",
  "projection",
  "clarificationReasons",
  "humanStartEvent",
  "executorSessionId",
  "executorEvidence",
  "reviewerSessionId",
  "reviewerEvidence",
  "reviewVerdictId",
  "retryCount",
  "blockedPhase",
  "blockedReason",
  "failureReasonZh",
  "createdAt",
  "updatedAt",
  "workspaceRef",
  "workspaceRoot",
  "realWorkspaceRoot",
  "intentInput",
])

/**
 * Single-Operator Presentation View Model
 */
export interface LocalMvpPresentationViewModel {
  readonly runId: string
  readonly state: LocalMvpLifecycleState
  readonly humanRequest: {
    readonly naturalLanguageInput: string
    readonly capturedAt: string
  }
  readonly dcosUnderstanding: {
    readonly summaryZh: string
    readonly expectedOutcome: string
    readonly workspaceRef: string
    readonly workspaceRoot: string
    readonly proposalDigest: string
    readonly stepsCount: number
    readonly sideEffectAssessmentZh: string
  }
  readonly executionReport: {
    readonly executorSessionId?: string
    readonly statusZh: string
    readonly changedFiles: readonly string[]
    readonly diffStat?: string
    readonly hasDiff: boolean
    readonly unifiedDiffSummary?: string
    readonly validationsPassed: boolean
    readonly frozenDigest?: string
  }
  readonly reviewReport: {
    readonly reviewerSessionId?: string
    readonly verdict: "PASS" | "FAIL" | "PENDING"
    readonly verdictZh: string
    readonly advisoryNoticeZh: string
    readonly findings: readonly LocalMvpReviewFinding[]
    readonly reviewDigest?: string
  }
  readonly governanceAssessment: {
    readonly unresolvedUncertaintyZh: string
    readonly attentionRequiredZh: string
    readonly consequencesOfApproveZh: string
    readonly consequencesOfRejectZh: string
    readonly reviewerPassDoesNotSettleNoticeZh: string
  }
  readonly rawEvidenceRefs: {
    readonly proposalDigest: string
    readonly executorEvidenceDigest?: string
    readonly reviewerEvidenceDigest?: string
    readonly boardItemId?: string
  }
  readonly humanDecisionOutcome?: {
    readonly decision: LocalMvpDecisionKind
    readonly decidedAt: string
    readonly actor: string
    readonly note?: string
  }
}
