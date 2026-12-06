/**
 * DCOS-AGENT-DISPATCH-1:Agent Dispatch V1 types。
 * AgentAssignment 只表达"选谁",不等于 execution permission,不等于 model selection。
 */
export const AGENT_DISPATCH_POLICY_VERSION = "v1" as const
export const AGENT_DISPATCH_STORE_VERSION = 1

export type AgentDispatchState =
  | "assigned"
  | "admission_requested"
  | "admitted"
  | "dispatch_started"
  | "execution_uncertain"
  | "completed"
  | "failed"

export type AgentSufficiency = "sufficient" | "insufficient" | "unknown"

export type AgentDriftState = "active" | "suspect" | "stale" | "invalidated" | undefined

export interface AgentSnapshot {
  officialId: string
  runtimeId: string
  providerId: string
  modelId: string
  costLevel: "low" | "medium" | "high"
  executionType: string
  capabilities: string[]
  reliability?: { class: string; score?: number }
  healthStatus?: "healthy" | "degraded" | "unhealthy" | "unknown"
}

export interface TaskRequirement {
  taskId: string
  requiredCapabilities: string[]
  minimumReliability?: string
  bannedExecutionTypes?: string[]
  preferredExecutionTypes?: string[]
  /** tool-heavy 需要 terminal/file/browser 至少一个 */
  toolClasses?: string[]
  /** coding-heavy 需要 strong code capability */
  codeIntensity?: "none" | "light" | "medium" | "heavy"
}

export interface AgentEligibilityInput {
  agent: AgentSnapshot
  requirement: TaskRequirement
  driftState: AgentDriftState
  /** 是否允许 suspect/stale(默认只允许 active) */
  allowSuspect?: boolean
  allowStale?: boolean
}

export interface AgentEligibilityResult {
  eligible: boolean
  reason?: string
  sufficiency: AgentSufficiency
  hardBlock?: boolean
}

export interface AgentScoreInput {
  agent: AgentSnapshot
  requirement: TaskRequirement
  eligibility: AgentEligibilityResult
  costWeight?: number
  reliabilityWeight?: number
}

export interface AgentScoreResult {
  score: number
  rank: number
  tieBreakKey: string
}

export interface AgentSelectionInput {
  candidates: AgentSnapshot[]
  requirement: TaskRequirement
  driftStateByAgent: Record<string, AgentDriftState>
  policy?: {
    allowSuspect?: boolean
    allowStale?: boolean
    costWeight?: number
    reliabilityWeight?: number
    maxSelected?: number
  }
}

export interface AgentSelectionResult {
  outcome: "selected" | "no_sufficient_agent" | "no_eligible_agent"
  selected?: AgentSnapshot
  sufficientSet: AgentSnapshot[]
  rejected: Array<{ agent: AgentSnapshot; reason: string }>
  attribution: {
    requirementDigest: string
    candidateDigests: string[]
    policyVersion: string
  }
}

export interface DurableAgentAssignment {
  version: 1
  assignmentId: string
  executionId: string
  taskId: string
  attemptNumber: number
  ticketId?: string
  /** 不等于 execution permission(由 Admission 独立授予) */
  selectedAgentId: string
  selectedRuntimeId: string
  selectedModelId: string
  selectedProviderId: string
  sufficiency: AgentSufficiency
  eligibilityReasons: string[]
  driftState: AgentDriftState
  score: number
  rank: number
  bindingDigest: string
  state: AgentDispatchState
  assignedAt: string
  admittedAt?: string
  startedAt?: string
  resultObservedAt?: string
  completedAt?: string
  policyVersion: string
}

export type AssignmentTransition =
  | { transition: "assigned"; assignment: DurableAgentAssignment }
  | { transition: "admission_requested"; assignmentId: string; admissionId: string }
  | { transition: "admitted"; assignmentId: string; leaseId?: string }
  | { transition: "dispatch_started"; assignmentId: string; dispatchId: string }
  | { transition: "execution_uncertain"; assignmentId: string; reason: string }
  | { transition: "completed"; assignmentId: string; resultDigest: string }
  | { transition: "failed"; assignmentId: string; failureClass: string }
