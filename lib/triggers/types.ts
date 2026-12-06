export type TriggerSource = "windows_task" | "runtime_schedule" | "manual" | "other"

export type TriggerAllowedEffect = {
  canCreateTask: boolean
  canCreateExecution: boolean
  canWriteBoardSuggestion: boolean
  canChangeBoardStatus: boolean
  canRunReviewer: boolean
  canFinalize: boolean
  canInvokeProvider: boolean
  condition?: string
}

export type TriggerDriftCode =
  | "observation_unavailable"
  | "task_missing"
  | "task_disabled"
  | "action_mismatch"
  | "cadence_mismatch"
  | "run_level_mismatch"

export type TriggerProvenanceGap =
  | "approved_policy_ref_missing"
  | "registration_provenance_unmanaged"

export type TriggerObservationStatus = "observed" | "missing" | "unavailable"

export type PublicTriggerRecord = {
  triggerId: string
  source: TriggerSource
  sourceRef: string
  observationStatus: TriggerObservationStatus
  observedEnabled: boolean | null
  hostState: string | null
  cadence: string | null
  owner: string | null
  actionRef: string | null
  lastRunAt: string | null
  nextRunAt: string | null
  lastResult: number | null
  missedRuns: number | null
  observedAt: string
  contractRefs: string[]
  approvedPolicyRef: string | null
  registrationProvenance: "host_observed_unmanaged"
  managedByDcos: false
  allowedEffect: TriggerAllowedEffect
  driftCodes: TriggerDriftCode[]
  provenanceGaps: TriggerProvenanceGap[]
  observationError?: string
}

export type PublicTriggerRegistry = {
  schemaVersion: 1
  generatedAt: string
  authority: {
    mode: "observe_only"
    canMutateSchedules: false
    canCreateTask: false
    canCreateExecution: false
    canFinalize: false
  }
  metrics: {
    total: number
    observed: number
    missing: number
    unavailable: number
    withDrift: number
    missingApprovedPolicyRef: number
    unmanagedRegistration: number
  }
  triggers: PublicTriggerRecord[]
}
