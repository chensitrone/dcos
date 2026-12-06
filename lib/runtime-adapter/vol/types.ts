import type { ExecutionAuthorityContext, AuthorityCapability } from "@/lib/authority/types"
import type { ExecutionModelBinding } from "@/lib/model-router/types"
import type { DispatchGrantValidator } from "@/lib/execution-dispatch/types"
import type { WorkspaceLease } from "@/lib/workspace-lease/types"
import type { ConstitutionBindingEvidenceStore, DispatchConstitutionBindingEvidenceStore } from "@/lib/constitution/binding-evidence"
import type { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"
import type { ConstitutionRegistryStore } from "@/lib/constitution/registry"
import type { StartedConstitutionBindingEvidenceStore } from "@/lib/constitution/started-binding"

export const VOL_CONTRACT_VERSION = "vol-runtime-contract/v1" as const
export const VOL_PROTOCOL = "agent-server/1" as const
export const VOL_PACKAGE_VERSION = "0.1.0" as const
export const VOL_PINNED_COMMIT = "b34f4ab3d81c806faec1b6829ad7461e7b9645b1" as const
export const VOL_DEPLOYMENT_PROFILE = "DCOS-VOL-PILOT-PROFILE-1" as const
export const VOL_DISCOVERY_TTL_MS = 60_000

export type VolServerType = "ControlPlane" | "DataPlane"
export type VolChannelKind = "control-plane" | "data-plane"

export type VolSystemConnected = {
  server_type: VolServerType
  version: string
  capabilities: string[]
}

export type VolCompatibilityProvenance = {
  protocol: typeof VOL_PROTOCOL
  packageVersion: string
  commit: string
  imageDigest?: string
}

export type VolDeploymentEvidence = {
  dedicatedDataPlane: boolean
  adapterExclusiveConnection: boolean
  privilegedBypassBlocked: boolean
  evidenceRef: string
}

export type VolRpcResponse = {
  protocol: string
  message_id: string
  sender: string
  receiver: string
  kind: "ack" | "result" | "error" | "event"
  operation: string
  payload: unknown
}

export interface VolRpcTransport {
  readonly channel: VolChannelKind
  readonly compatibility: VolCompatibilityProvenance
  readonly deployment?: VolDeploymentEvidence
  connected(): Promise<VolSystemConnected>
  request(method: string, params: unknown, messageId: string): Promise<VolRpcResponse>
  waitForRunEvents?(runId: string): Promise<readonly VolNativeRunEvent[]>
}

export type VolNativeRunEvent = {
  message_id: string
  /** JSON-RPC notifications have no native id; REAL transport records adapter synthesis explicitly. */
  messageIdSource?: "native" | "adapter-generated"
  sender: string
  /** Native JSON-RPC drops sender; REAL dedicated single-Agent topology makes this derivation explicit. */
  senderSource?: "native" | "dedicated-single-agent-topology"
  operation: "agent.event"
  run_id: string
  event_type: "AgentStart" | "AgentComplete" | "AgentAborted" | "ConnectionClose"
  event: unknown
  observed_at: string
}

export type VolDiscoveredNode = {
  nodeId: string
  wsUrl: string
  advertisedAgents: string[]
  advertisedTools: string[]
  advertisedSkills: string[]
  advertisedMcpServers: string[]
  lastObservedAt: string
  validUntil: string
  lastSeenAt?: string
  capabilityRevision?: number
  snapshotGeneratedAt?: string
  source: "vol-control-plane"
}

export type VolCapabilityKind = "tool" | "skill" | "mcp"
export type VolCapabilityEffect = "read" | "write" | "execute" | "network" | "mutation"

export type ReviewedVolCapabilityMapping = {
  dcosCapability: AuthorityCapability
  volKind: VolCapabilityKind
  volName: string
  effects: readonly VolCapabilityEffect[]
  resource?: string
}

export type VolAuthorityProjection = {
  contractVersion: typeof VOL_CONTRACT_VERSION
  authorityGrantId: string
  authorityDigest: string
  tools: string[]
  skills: string[]
  mcpServers: string[]
  denied: Array<{ name: string; reason: string }>
  overlayRole: "defense-in-depth-narrowing"
}

export type VolRuntimeBinding = {
  version: 1
  contractVersion: typeof VOL_CONTRACT_VERSION
  protocol: typeof VOL_PROTOCOL
  expectedVolVersion: typeof VOL_PACKAGE_VERSION
  expectedVolCommit: typeof VOL_PINNED_COMMIT
  taskId: string
  attemptId: string
  attemptNumber: number
  executionId: string
  dispatchId: string
  runtimeId: string
  nodeId: string
  agentId: string
  volRunId: string
  volSessionId: string
  requestMessageId: string
  discoveryObservedAt: string
  discoveryRevision?: number
  authorityGrantId: string
  authorityDigest: string
  workspaceLeaseId?: string
  expectedProviderId: string
  expectedModelId: string
  modelPlanId: string
  deploymentProfile: typeof VOL_DEPLOYMENT_PROFILE
  bindingCreatedAt: string
}

export type VolEvidenceType =
  | "submit_ack"
  | "runtime_event"
  | "agent_start"
  | "agent_complete"
  | "agent_aborted"
  | "run_log"
  | "session_entry"
  | "connection_close"
  | "protocol_mismatch"
  | "discovery_observation"
  | "cancel_ack"

export type VolRuntimeEvidence = {
  version: 1
  evidenceId: string
  contractVersion: typeof VOL_CONTRACT_VERSION
  evidenceType: VolEvidenceType
  taskId: string
  executionId: string
  attemptId: string
  dispatchId: string
  runtimeId: string
  nodeId: string
  agentId: string
  volRunId: string
  volSessionId: string
  requestMessageId?: string
  observedAt: string
  source: "vol-data-plane" | "vol-control-plane" | "dcos-adapter"
  nativeEvidenceDigest: string
  nativeFields: string[]
  bindingAnnotations: string[]
  rawEvidenceRef?: string
}

/**
 * A vol terminal event is a runtime self-report bound to a durable DCOS execution.
 * It is supporting evidence only: independent process/artifact/provider/operator
 * evidence is still required before DCOS may confirm an execution outcome.
 */
export type VolSupportingRuntimeReceipt = {
  type: "supporting_runtime_receipt"
  evidenceId: string
  taskId: string
  executionId: string
  dispatchId: string
  runtimeId: string
  providerId: string
  trustLevel: "observed"
  candidateOutcome: "succeeded" | "failed"
  finalTruthAuthority: false
  nativeEvidenceDigest: string
  observedAt: string
}

export type VolAdapterOutcome = "succeeded" | "failed_known" | "outcome_uncertain" | "denied"

export type VolAdapterResultEnvelope = {
  contractVersion: typeof VOL_CONTRACT_VERSION
  executionId: string
  dispatchId: string
  volRunId?: string
  outcome: VolAdapterOutcome
  reasonCode?: string
  detail?: string
  evidenceIds: string[]
  providerInvocationCount: 0 | 1
  autoRetryAllowed: false
  dcosDispatchState?: "result_observed" | "outcome_uncertain"
}

export type VolPilotExecutionRequest = {
  taskId: string
  attemptId: string
  attemptNumber: number
  executionId: string
  dispatchId: string
  runtimeId: string
  nodeId: string
  agentId: string
  instruction: string
  authority: ExecutionAuthorityContext
  workspaceLease: WorkspaceLease
  modelBinding: ExecutionModelBinding
  expectedProviderId: string
  expectedModelId: string
  reviewedMappings: readonly ReviewedVolCapabilityMapping[]
  /** Untrusted caller claim used only by CI-17 conflict detection. */
  constitutionVersion?: unknown
}

export type VolPilotDependencies = {
  controlPlane: VolRpcTransport
  openDataPlane(wsUrl: string): Promise<VolRpcTransport>
  bindingRoot: string
  evidenceRoot: string
  dispatchRoot: string
  /**
   * DCOS-AUTHORITY-EXECUTION-BINDING:durable-grant reload validator wired from
   * the unified execution-binding layer (createDispatchGrantValidator). The
   * adapter never touches the grant itself; it only supplies grantId +
   * authorityDigest to the dispatch binding.
   */
  validateGrant: DispatchGrantValidator
  /**
   * Required at runtime for every new vol execution. Optional in the TypeScript
   * shape only so historical callers compile and fail closed instead of
   * silently continuing without Constitution lineage.
   */
  constitution?: {
    registry: ConstitutionRegistryStore
    executionBindingEvidence: ConstitutionBindingEvidenceStore
    startedBindingEvidence: StartedConstitutionBindingEvidenceStore
    dispatchBindingEvidence: DispatchConstitutionBindingEvidenceStore
    violationEvidence: ConstitutionViolationEvidenceStore
  }
  now?: () => Date
  randomId?: () => string
}

export class VolContractError extends Error {
  constructor(readonly code: string, message: string, readonly postSubmit = false) {
    super(message)
    this.name = "VolContractError"
  }
}
