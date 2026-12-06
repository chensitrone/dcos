import type { ExecutionAuthorityContext } from "@/lib/authority/types"
import type {
  RuntimeArtifactManifestV1,
  RuntimeSubstrateBindingV1,
  RuntimeSubstrateObservationV1,
} from "@/lib/runtime-substrate"
import type { CredentialDelegationTrustedSourceCapability } from "@/lib/execution-credential-delegation/wiring"

/**
 * DCOS-EXECUTION-DISPATCH-DURABILITY-1 真实 Dispatch 持久化与不确定执行结果。
 * started 必须先于 provider invocation 持久化:从 started 起 DCOS 不能再安全假设
 * Runtime 未被调用;started 后无结果 = outcome_uncertain,绝不盲目重放。
 */

export const DISPATCH_POLICY_VERSION = "v1"
export const DISPATCH_STORE_VERSION = 1

export type DispatchState =
  | "prepared"
  | "started"
  | "result_observed"
  | "completed"
  | "outcome_uncertain"
  | "cancel_requested"
  | "cancellation_pending"
  | "cancelled"

/**
 * 每个 Execution 一个 logical dispatch(dispatchId 确定性)。
 * 只存控制面 metadata / digest;绝不存 prompt/reasoning/secret/session/continuation/raw output。
 */
export type ExecutionDispatchRecord = {
  version: 1
  dispatchId: string
  executionId: string
  taskId: string
  attemptNumber: number
  runtimeId: string
  modelPlanId: string
  modelId: string
  /** PROVIDER-DIVERSITY-1 additive:本次 provider 调用的 provider id。 */
  providerId?: string
  /** PROVIDER-RECONCILIATION-1 additive:本次 Execution 的 provider operation id(operation identity 链)。 */
  operationId?: string
  /** PROVIDER-RECONCILIATION-1 additive:provider 侧真实执行引用(Rakazo runId 等;有则存)。 */
  providerExecutionRef?: string
  /**
   * DCOS-AUTHORITY-EXECUTION-BINDING-1:immutable authority binding of this
   * execution. New grant-bound records always carry grantId + authorityDigest
   * AND bindingKind:"grant". Old persisted records (no grant fields, no
   * bindingKind) are classified legacy_recovery by classifyDispatchBinding —
   * recovery-only, never a real authority binding.
   */
  bindingKind?: "grant" | "legacy_recovery"
  grantId?: string
  authorityDigest?: string
  /** DCOS-CONSTITUTION-DISPATCH-BINDING-1:reference to the execution constitution binding. */
  constitutionBindingRef?: string
  state: DispatchState
  preparedAt: string
  startedAt?: string
  resultObservedAt?: string
  completedAt?: string
  resultDigest?: string
  uncertainReason?: string
  /** DCOS-EXECUTION-CANCELLATION-IMPLEMENTATION-1 additive:cancellation identity and timestamps。 */
  cancellationId?: string
  cancelRequestedAt?: string
  cancelledAt?: string
  policyVersion: string
}

/**
 * DCOS-AUTHORITY-BOUNDARY-CLOSURE-1:explicit authority-binding classification.
 * New records are marked "grant"; old records without a marker are surfaced as
 * "legacy_recovery" — callers must NEVER infer authority from field absence.
 */
export type DispatchBindingKind = "grant" | "legacy_recovery"

export function classifyDispatchBinding(record: Pick<ExecutionDispatchRecord, "bindingKind" | "grantId" | "authorityDigest">): DispatchBindingKind {
  if (record.bindingKind === "grant") return "grant"
  if (record.bindingKind === "legacy_recovery") return "legacy_recovery"
  // old persisted file without a marker: explicitly surfaced, never treated as authority
  return "legacy_recovery"
}

/** 最小 durable normalized result(供 result_observed 恢复;不写 raw output)。 */
export type DurableExecutionResultRef = {
  version: 1
  executionId: string
  dispatchId: string
  outcome: "succeeded" | "failed" | "canceled"
  failureClass?: string
  resultDigest: string
  artifactRefs: string[]
  observedAt: string
}

export type DispatchAuditEvent = {
  version: 1
  seq: number
  taskId: string
  dispatchId: string
  executionId: string
  attemptNumber: number
  runtimeId: string
  modelId: string
  transition: { from: DispatchState; to: DispatchState }
  timestamp: string
  resultDigest?: string
  uncertainReason?: string
}

/**
 * DCOS-AUTHORITY-EXECUTION-BINDING-1:dispatch-time grant validator contract.
 * Implementation reloads the durable grant and re-validates lifecycle, digest,
 * expiry and identity binding; returns the derived context on success.
 */
export type DispatchGrantValidator = (input: {
  grantId: string
  authorityDigest: string
  executionId: string
  runtimeId: string
  now?: Date
}) => Promise<
  | { ok: true; context: ExecutionAuthorityContext }
  | { ok: false; reason: string; detail: string }
>

/** Reload/verify the referenced existing execution-binding evidence. */
export type DispatchExecutionBindingRefValidator = (input: {
  executionBindingRef: string
  executionId: string
  grantId: string
  authorityDigest: string
}) => Promise<
  | { ok: true }
  | { ok: false; reason: string; detail: string }
>

/**
 * P6 runtime-neutral substrate package supplied by a trusted control-plane
 * caller. The package is evidence only; the lifecycle derives the expected
 * execution/grant lineage independently before validating it.
 */
export type DispatchSubstrateVerification = {
  /** Explicit opt-in gate. Absent/false preserves legacy non-required paths. */
  required: boolean
  package?: {
    manifest: RuntimeArtifactManifestV1
    binding: RuntimeSubstrateBindingV1
    observation: RuntimeSubstrateObservationV1
  }
  /** Trusted intended manifest identity, not self-derived from package.manifest. */
  expectedManifestDigest?: string
  /** Trusted reference to the already-existing execution binding. */
  expectedExecutionBindingRef?: string
  /** Mandatory reload validator when the substrate gate is required. */
  validateExecutionBindingRef?: DispatchExecutionBindingRefValidator
  /** Coordination lineage only; never capability authority. */
  expectedLeaseId?: string
  /** Optional exact instance pin for TOCTOU-sensitive callers. */
  expectedSubstrateInstanceRef?: string
}

/**
 * P6 credential-delegation eligibility gate. Explicit opt-in preserves legacy
 * paths. Release-grade verification consumes a module-issued trusted-source
 * capability plus trusted expected facts; arbitrary callbacks, STORE roots and
 * raw records cannot establish eligibility.
 */
export type DispatchCredentialDelegationVerification = {
  required: boolean
  delegationId?: string
  expectedExecutionBindingRef?: string
  expectedCredentialProfileRef?: string
  expectedConsumerBindingRef?: string
  expectedAudienceService?: string
  requestedNetworkOrigin?: string
  requestedCredentialScopes?: string[]
  source?: CredentialDelegationTrustedSourceCapability
}

export type DispatchCrashPoint =
  | "after_prepare"
  | "after_started"
  | "after_provider_result_before_observed"
  | "after_observed"
  | "before_completed"

export type DispatchResult =
  | { kind: "observed"; record: ExecutionDispatchRecord; result: import("@/lib/execution-router/types").ExecutionResult }
  | { kind: "already_completed"; record: ExecutionDispatchRecord }
  | { kind: "already_observed"; record: ExecutionDispatchRecord; resultRef: DurableExecutionResultRef }
  | { kind: "started_uncertain"; record: ExecutionDispatchRecord; reason: string }
  | { kind: "outcome_uncertain"; record: ExecutionDispatchRecord }
  | { kind: "dispatch_binding_conflict"; detail: string }
  /** PROVIDER-BINDING-INTEGRITY-1:binding/invocation mismatch,provider 尚未被调用,dispatch 未进入 started。 */
  | { kind: "provider_binding_conflict"; reason: string; detail: string }
  /** DCOS-WORKSPACE-LEASE-EXECUTION-ENFORCEMENT-1:lease invalid/mismatch,provider 尚未被调用,dispatch 未进入 started。 */
  | { kind: "lease_binding_conflict"; reason: string; detail: string }
  /** DCOS-AUTHORITY-EXECUTION-BINDING-1:grant binding invalid/missing/mismatch,provider 尚未被调用,dispatch 未进入 started。 */
  | { kind: "grant_binding_conflict"; reason: string; detail: string }
  /** DCOS-CONSTITUTION-DISPATCH-BINDING-1:constitution binding invalid/missing,provider 尚未被调用,dispatch 未进入 started。 */
  | { kind: "constitution_binding_conflict"; reason: string; detail: string }
  /** P6 substrate identity/ownership integrity failure; provider 尚未被调用。 */
  | { kind: "substrate_verification_conflict"; reason: string; detail: string }
  /** P6 credential-delegation control-plane integrity failure; never a runtime credential_failure. */
  | { kind: "credential_delegation_conflict"; reason: string; detail: string }
  | { kind: "durability_unavailable"; detail: string }
  | { kind: "started_persist_failed"; detail: string }

export class DispatchError extends Error {
  constructor(message: string, readonly code = "dispatch-error") {
    super(message)
    this.name = "DispatchError"
  }
}

export class DispatchCrashError extends Error {
  constructor(readonly point: DispatchCrashPoint) {
    super("injected dispatch crash at " + point)
    this.name = "DispatchCrashError"
  }
}
