export type ExternalBridgePlane = "p4_external_bridge" | "runtime_plane"

export type ExternalBridgeDirection = "inbound" | "outbound" | "bidirectional" | "local"

export type ExternalBridgeCapabilityState = "contract_only" | "implemented"

export type ExternalBridgeActivationState =
  | "contract_only"
  | "available_default_off"
  | "available_controlled"
  | "per_invocation_opt_in"
  | "runtime_controlled"

export type ExternalBridgeTechnicalEffect =
  | "none"
  | "controlled_dcos_mutation"
  | "local_json_mutation"
  | "external_publish"
  | "runtime_evidence_ingest"
  | "runtime_execution"

export type ExternalBridgeProvenanceGap =
  | "p4_external_action_admission_missing"
  | "direct_write_path_unmanaged"
  | "real_observation_adapter_missing"
  | "runnable_artifact_provenance_missing"

export type ExternalBridgeAuthority = {
  canCreateTask: false
  canCreateExecution: false
  canChangeBoardStatus: false
  canFinalize: false
  canInvokeProvider: false
  canMutateScheduler: false
  canWriteExternal: false
  finalTruthAuthority: false
}

export type ExternalBridgeActivation = {
  state: ExternalBridgeActivationState
  gateRefs: string[]
  observedGateEnabled: boolean | null
  p4Authorized: false
  detail: string
}

export type ExternalBridgeProvenance = {
  contractRefs: string[]
  governanceRefs: string[]
  approvedPolicyRef: null
  gaps: ExternalBridgeProvenanceGap[]
}

export type PublicExternalBridgeRecord = {
  bridgeId: string
  displayName: string
  plane: ExternalBridgePlane
  direction: ExternalBridgeDirection
  capabilityState: ExternalBridgeCapabilityState
  technicalEffect: ExternalBridgeTechnicalEffect
  sideEffectCapable: boolean
  requiredAuth: string[]
  activation: ExternalBridgeActivation
  provenance: ExternalBridgeProvenance
  authority: ExternalBridgeAuthority
}

export type PublicExternalBridgeRegistry = {
  schemaVersion: 1
  generatedAt: string
  authority: {
    mode: "observe_only"
    canActivateBridge: false
    canWriteExternal: false
    canCreateExecution: false
    canChangeBoardStatus: false
    canFinalize: false
    finalTruthAuthority: false
  }
  metrics: {
    total: number
    p4ExternalBridges: number
    runtimePlaneAssets: number
    sideEffectCapable: number
    p4Authorized: number
    withProvenanceGaps: number
  }
  bridges: PublicExternalBridgeRecord[]
}
