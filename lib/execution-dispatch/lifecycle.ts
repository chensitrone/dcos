/**
 * Dispatch Lifecycle(DCOS-EXECUTION-DISPATCH-DURABILITY-1)。
 * 关键顺序:prepared → started 持久化 → provider invocation → result observed → completed。
 * started 必须先于 provider invocation:write 失败或 store 不可用 → 绝不调用 provider。
 * started 后无结果 = outcome_uncertain,绝不盲目重放。
 */
import { createHash } from "node:crypto"
import { DISPATCH_POLICY_VERSION, type DispatchAuditEvent, type DispatchCrashPoint, type DispatchCredentialDelegationVerification, type DispatchResult, type DispatchSubstrateVerification, type DurableExecutionResultRef, type ExecutionDispatchRecord } from "@/lib/execution-dispatch/types"
import { DispatchStore } from "@/lib/execution-dispatch/store"
import { verifyCredentialDelegationEligibilityFromTrustedSource } from "@/lib/execution-credential-delegation/wiring"
import { DispatchError, type DispatchGrantValidator } from "@/lib/execution-dispatch/types"
import { verifyProviderBinding, type RuntimeInvocationBinding } from "@/lib/execution-dispatch/integrity"
import type { ExecutionModelBinding } from "@/lib/model-router/types"
import type { ExecutionResult } from "@/lib/execution-router/types"
import { enforceAuthorityAdmissionConstitution, enforceDispatchConstitution } from "@/lib/constitution/enforcement-wiring"
import type { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"
import {
  createStartedConstitutionBindingEvidence,
  startedRecordIdFor,
  validateStartedConstitutionBinding,
  type StartedConstitutionBindingEvidenceStore,
} from "@/lib/constitution/started-binding"
import { emitDispatchConstitutionBindingEvidence } from "@/lib/constitution/dispatch-binding"
import type { DispatchConstitutionBindingEvidenceStore } from "@/lib/constitution/binding-evidence"
import {
  createRuntimeEvidenceFacet,
  type RuntimeEvidenceCaptureMetadata,
  type RuntimeEvidenceFacetStore,
} from "@/lib/runtime-evidence"
import {
  RuntimeSubstrateIdentityError,
  validateRuntimeSubstratePackage,
  type RuntimeArtifactManifestV1,
  type RuntimeSubstrateBindingV1,
  type RuntimeSubstrateObservationV1,
} from "@/lib/runtime-substrate"

/** 确定性 dispatchId:one Execution → one logical dispatch。 */
export function dispatchIdFor(input: { executionId: string; runtimeId: string; modelPlanId: string; policyVersion?: string }): string {
  return createHash("sha256").update([input.executionId, input.runtimeId, input.modelPlanId, input.policyVersion ?? DISPATCH_POLICY_VERSION].join("|")).digest("hex")
}

/** result digest:覆盖足以防篡改的控制面事实(不含 raw output)。 */
export function executionResultDigest(input: {
  executionId: string
  runtimeId: string
  modelId: string
  outcome: string
  failureClass?: string
  artifactRefs: string[]
}): string {
  return createHash("sha256").update([
    input.executionId, input.runtimeId, input.modelId, input.outcome,
    input.failureClass ?? "", input.artifactRefs.slice().sort().join(","),
  ].join("|")).digest("hex")
}

export type DispatchExecutionInput = {
  store: DispatchStore
  execution: { executionId: string; taskId: string; attemptNumber: number; runtimeId: string; modelPlanId: string; modelId: string; providerId?: string; operationId?: string }
  /** PROVIDER-BINDING-INTEGRITY-1:Execution 级权威绑定(已持久化;dispatch 必须 conform to binding)。 */
  binding: ExecutionModelBinding
  /** PROVIDER-BINDING-INTEGRITY-1:Runtime adapter 声明的本次 invocation 计划(真正 spawn 前)。 */
  invocation: RuntimeInvocationBinding
  /**
   * DCOS-AUTHORITY-EXECUTION-BINDING-1:immutable authority binding for NEW
   * dispatches. When provided, validateGrant is MANDATORY and runs before any
   * provider invocation; mismatch → grant_binding_conflict (invocation count 0).
   */
  grantBinding?: { grantId: string; authorityDigest: string }
  /** DCOS-AUTHORITY-EXECUTION-BINDING-1:durable-grant reload validator (required with grantBinding). */
  validateGrant?: DispatchGrantValidator
  /** CI-01/CI-02 violation sink used before started/provider invocation. */
  constitutionEvidence?: ConstitutionViolationEvidenceStore
  /**
   * DCOS-CONSTITUTION-DISPATCH-BINDING-1:reference to the execution constitution
   * binding evidence. Required when constitutionBindingRequired=true.
   */
  constitutionBindingRef?: string
  /** Validator resolving the referenced execution constitution binding. */
  validateConstitutionBinding?: import("@/lib/constitution/dispatch-binding").DispatchConstitutionValidator
  /** Production governed path requires a valid constitution binding. */
  constitutionBindingRequired?: boolean
  /**
   * DCOS-CONSTITUTION-STARTED-BINDING-1:started constitution binding evidence
   * store(可选注入)。required 路径下 evidence 落盘失败 → fail closed,provider 不启动。
   */
  startedConstitutionBindingEvidence?: StartedConstitutionBindingEvidenceStore
  /**
   * DCOS-DISPATCH-EVIDENCE-HARDENING-1:dispatch constitution binding evidence
   * store(可选注入)。任何通过 constitution gate 的 dispatch 在 provider invocation
   * 前 emit dispatch evidence;落盘失败 → fail closed,provider 不启动。
   */
  dispatchConstitutionBindingEvidence?: DispatchConstitutionBindingEvidenceStore
  /**
   * @deprecated DCOS-LEASE-AUTHORITY-DISPOSITION-1 legacy compatibility field。
   * Lease = coordination only;legacy lease gate 保留兼容,不提供 capability/
   * execution/runtime authority。production route 与 vol adapter 已使用
   * grantBinding + validateGrant。
   */
  leaseId?: string
  /** @deprecated see leaseId(legacy compatibility only)。 */
  readLease?: (leaseId: string) => Promise<{ leaseId: string; ticketId: string; actorId: string; status: string } | null>
  /** 可选:期望的 provider-side model selector(ModelDescriptor.model);opaque 时省略。 */
  expectedProviderModelId?: string
  /**
   * P6 runtime-neutral substrate verification. Explicit required=true turns on
   * a post-authority/pre-provider fail-closed identity+ownership gate.
   */
  substrateVerification?: DispatchSubstrateVerification
  /**
   * P6 credential-delegation eligibility. Explicit required=true turns on a
   * non-secret control-plane gate after substrate verification and before
   * started/provider invocation. It does not redeem or deliver credential material.
   */
  credentialDelegationVerification?: DispatchCredentialDelegationVerification
  /** provider 边界:真实 Runtime adapter 调用。 */
  invoke: (signal?: AbortSignal) => Promise<ExecutionResult>
  /**
   * DCOS-EVIDENCE-RUNTIME-FACET-1: explicit runtime observation capture.
   * Runtime identity/version/session data must be supplied by the adapter/control
   * plane; lifecycle does not infer or fabricate them from runtimeId.
   */
  runtimeEvidence?: {
    store: RuntimeEvidenceFacetStore
    /** Adapter/control-plane resolver. null means evidence unavailable -> explanation GAP, not execution denial. */
    resolve: (result: ExecutionResult) => RuntimeEvidenceCaptureMetadata | null
  }
  /** DCOS-EXECUTION-CANCELLATION-IMPLEMENTATION-1:optional cooperative cancellation signal。 */
  signal?: AbortSignal
  crashPoint?: (point: DispatchCrashPoint) => void
  now?: () => Date
}

/**
 * dispatchExecution:prepared → started(先持久化)→ invoke → result_observed(持久化 ref)→ 返回。
 * 调用方在拿到 result 后应用 result-policy,再调用 completeDispatch。
 * 幂等/冲突/uncertain 全部 fail-closed。
 */
export async function dispatchExecution(input: DispatchExecutionInput): Promise<DispatchResult> {
  const store = input.store
  const now = input.now ?? (() => new Date())
  const ts = now().toISOString()
  const exec = input.execution
  const dispatchId = dispatchIdFor({ executionId: exec.executionId, runtimeId: exec.runtimeId, modelPlanId: exec.modelPlanId })

  // 既有记录(duplicate / conflict / uncertain / completed)
  const existing = await store.loadByExecutionId(exec.executionId)
  if (existing) {
    if (existing.runtimeId !== exec.runtimeId || existing.modelId !== exec.modelId || existing.modelPlanId !== exec.modelPlanId) {
      return { kind: "dispatch_binding_conflict", detail: "execution " + exec.executionId + " 已绑定 " + existing.runtimeId + "/" + existing.modelId + ",请求 " + exec.runtimeId + "/" + exec.modelId }
    }
    if (existing.state === "completed") return { kind: "already_completed", record: existing }
    if (existing.state === "result_observed") {
      const ref = await store.loadResultRef(existing.dispatchId)
      if (ref) return { kind: "already_observed", record: existing, resultRef: ref }
      return { kind: "durability_unavailable", detail: "result_observed 但 result ref 缺失(orphan,fail closed)" }
    }
    if (existing.state === "started") {
      return { kind: "started_uncertain", record: existing, reason: "started 后无结果;不允许自动重放" }
    }
    if (existing.state === "outcome_uncertain") return { kind: "outcome_uncertain", record: existing }
    // prepared:可继续(幂等 resume)
  }

  // DCOS-AUTHORITY-EXECUTION-BINDING-1:authority binding gate —— 必须在 prepared 持久化、
  // started 持久化与 provider invocation 之前。grant mismatch → 不持久化 prepared、
  // 不调用 provider(provider invocation count = 0);属 control-plane integrity failure,不 fallback。
  const bindingGate = await enforceDispatchBindingGate(input, existing, exec)
  if (!bindingGate.ok) {
    await enforceAuthorityAdmissionConstitution({
      grantId: input.grantBinding?.grantId,
      authorityDigest: input.grantBinding?.authorityDigest,
      bindingValid: false,
      context: {
        actor: "dcos-control-plane:dispatch",
        executionId: exec.executionId,
        runtimeId: exec.runtimeId,
        store: input.constitutionEvidence,
        now: new Date(ts),
      },
    })
    return bindingGate.kind === "grant_binding_conflict"
      ? { kind: "grant_binding_conflict", reason: bindingGate.reason, detail: bindingGate.detail }
      : { kind: "lease_binding_conflict", reason: bindingGate.reason, detail: bindingGate.detail }
  }

  // DCOS-CONSTITUTION-DISPATCH-BINDING-1:constitution binding gate —— production
  // governed path(constitutionBindingRequired=true)必须在 prepared 持久化与 provider
  // invocation 前验证 constitutionBindingRef 存在且引用的 binding digest 有效。
  let constitutionBindingRef: string | undefined
  let dispatchConstitution: { registryEvidenceRef?: string } | null = null
  if (input.constitutionBindingRequired === true) {
    // DCOS-DISPATCH-EVIDENCE-HARDENING-1:constitution 治理 dispatch 必须注入
    // dispatch evidence store —— 否则无法保证"任何 provider invocation 前都有
    // 可验证的 dispatch constitution evidence"。缺 store → fail closed。
    if (!input.dispatchConstitutionBindingEvidence) {
      return { kind: "constitution_binding_conflict", reason: "dispatch_evidence_store_missing", detail: "constitution 治理 dispatch 必须注入 dispatchConstitutionBindingEvidence store;fail closed" }
    }
    if (!input.constitutionBindingRef || input.constitutionBindingRef.trim() === "") {
      return { kind: "constitution_binding_conflict", reason: "constitution_binding_missing", detail: "dispatch 缺少 constitutionBindingRef;fail closed" }
    }
    if (!input.validateConstitutionBinding) {
      return { kind: "constitution_binding_conflict", reason: "constitution_validator_missing", detail: "constitutionBindingRef 已提供但缺少 validator;fail closed" }
    }
    const constitution = await input.validateConstitutionBinding(input.constitutionBindingRef)
    if (!constitution.ok) {
      return { kind: "constitution_binding_conflict", reason: constitution.reason, detail: constitution.detail }
    }
    constitutionBindingRef = input.constitutionBindingRef
    dispatchConstitution = constitution
  }

  // DCOS-CONSTITUTION-STARTED-BINDING-1:lifecycle compatibility —— prepared
  // resume 不得更换 constitutionBindingRef;不一致 → fail closed(provider 调用数 = 0)。
  if (existing?.constitutionBindingRef && input.constitutionBindingRef !== existing.constitutionBindingRef) {
    return {
      kind: "constitution_binding_conflict",
      reason: "constitution_binding_ref_mismatch",
      detail: "execution " + existing.executionId + " prepared 记录已绑定 constitutionBindingRef " + existing.constitutionBindingRef + ",请求 " + String(input.constitutionBindingRef) + ";fail closed",
    }
  }

  // prepared 持久化(store 不可用 → 拒绝 dispatch,绝不调用 provider)
  const record: ExecutionDispatchRecord = {
    version: 1, dispatchId,
    executionId: exec.executionId, taskId: exec.taskId, attemptNumber: exec.attemptNumber,
    runtimeId: exec.runtimeId, modelPlanId: exec.modelPlanId, modelId: exec.modelId, providerId: exec.providerId,
    ...(exec.operationId !== undefined ? { operationId: exec.operationId } : {}),
    ...(bindingGate.grantId !== undefined
      ? { bindingKind: "grant" as const, grantId: bindingGate.grantId, authorityDigest: bindingGate.authorityDigest }
      : {}),
    ...(constitutionBindingRef !== undefined ? { constitutionBindingRef } : {}),
    state: "prepared", preparedAt: ts, policyVersion: DISPATCH_POLICY_VERSION,
  }
  try {
    await store.saveRecord(record)
    await appendTransition(store, exec, dispatchId, "prepared", "prepared", ts)
  } catch (error) {
    return { kind: "durability_unavailable", detail: "prepared 持久化失败:" + String((error as Error).message) }
  }
  input.crashPoint?.("after_prepare")

  // PROVIDER-BINDING-INTEGRITY-1:preflight integrity check —— 必须在 started 持久化与 provider invocation 之前。
  // mismatch → 不持久化 started、不调用 provider(provider invocation count = 0);
  // 属 control-plane integrity failure,不 fallback。
  const integrity = verifyProviderBinding({
    binding: input.binding,
    invocation: input.invocation,
    dispatchProviderId: exec.providerId,
    expectedProviderModelId: input.expectedProviderModelId,
  })
  if (!integrity.ok) {
    return { kind: "provider_binding_conflict", reason: integrity.reason, detail: integrity.detail }
  }

  // Final Constitution boundary before started/provider invocation.
  const constitution = await enforceDispatchConstitution({
    grantId: bindingGate.grantId,
    authorityDigest: bindingGate.authorityDigest,
    bindingValid: bindingGate.grantId !== undefined && bindingGate.authorityDigest !== undefined,
    runtimeInvocation: input.invocation,
    context: {
      actor: "dcos-control-plane:dispatch",
      executionId: exec.executionId,
      runtimeId: exec.runtimeId,
      store: input.constitutionEvidence,
      now: new Date(ts),
    },
  })
  if (!constitution.allowed) {
    return {
      kind: "grant_binding_conflict",
      reason: "constitution_" + constitution.invariantId.toLowerCase().replace("-", "_"),
      detail: constitution.reason ?? "constitution dispatch guard denied",
    }
  }

  // DCOS-RUNTIME-SUBSTRATE-VERIFICATION-WIRING-1: explicit runtime-neutral
  // post-authority/pre-provider gate. Expected lineage is derived from trusted
  // dispatch control-plane facts, never from the substrate package alone.
  const substrateGate = await validateDispatchSubstrateGate({
    verification: input.substrateVerification,
    executionId: exec.executionId,
    dispatchId,
    runtimeId: exec.runtimeId,
    grantId: bindingGate.grantId,
    authorityDigest: bindingGate.authorityDigest,
    now: new Date(ts),
  })
  if (!substrateGate.ok) {
    return {
      kind: "substrate_verification_conflict",
      reason: substrateGate.reason,
      detail: substrateGate.detail,
    }
  }
  const validatedSubstrate = substrateGate.package

  // DCOS-EXECUTION-CREDENTIAL-DELEGATION-WIRING-1: optional non-secret
  // credential eligibility gate. Runs only after existing authority/provider/
  // substrate integrity gates and before started/provider invocation. A
  // credential-delegation conflict is control-plane integrity, never a runtime
  // credential_failure and never fallback-eligible.
  const credentialGate = await validateDispatchCredentialDelegationGate({
    verification: input.credentialDelegationVerification,
    executionId: exec.executionId,
    dispatchId,
    runtimeId: exec.runtimeId,
    providerId: input.invocation.providerId,
    providerFailureDomainId: input.binding.providerFailureDomainId,
    grantId: bindingGate.grantId,
    authorityDigest: bindingGate.authorityDigest,
    substrate: validatedSubstrate
      ? {
          manifestDigest: validatedSubstrate.manifest.manifestDigest,
          substrateBindingDigest: validatedSubstrate.binding.bindingDigest,
          substrateInstanceRef: validatedSubstrate.observation.substrateInstanceRef,
        }
      : undefined,
    now: new Date(ts),
  })
  if (!credentialGate.ok) {
    return {
      kind: "credential_delegation_conflict",
      reason: credentialGate.reason,
      detail: credentialGate.detail,
    }
  }

  // DCOS-CONSTITUTION-STARTED-BINDING-1:started 持久化前 constitution binding 校验。
  // 1) bindingRef exists 2) binding evidence exists 3) constitution digest matches;
  // 失败 → fail closed(started 不持久化,provider 调用数 = 0)。
  let startedConstitution: { constitutionDigest: string; constitutionVersion: string } | null = null
  if (input.constitutionBindingRequired === true) {
    const startedCheck = await validateStartedConstitutionBinding({
      record: { state: "started", constitutionBindingRef: record.constitutionBindingRef },
      required: true,
      expectedRef: input.constitutionBindingRef,
      validateConstitutionBinding: input.validateConstitutionBinding,
    })
    if (!startedCheck.ok) {
      return { kind: "constitution_binding_conflict", reason: startedCheck.reason, detail: startedCheck.detail }
    }
    startedConstitution = {
      constitutionDigest: startedCheck.constitutionDigest!,
      constitutionVersion: startedCheck.constitutionVersion!,
    }
    // started binding evidence:append-only 且 fail closed —— 证据不可写则不得
    // 进入 started / 调用 provider(任何真实 invocation 前必须可追溯)。
    const startedEvidence = createStartedConstitutionBindingEvidence({
      executionId: exec.executionId,
      dispatchId,
      startedRecordId: startedRecordIdFor({ executionId: exec.executionId, dispatchId, startedAt: ts }),
      constitutionBindingRef: record.constitutionBindingRef!,
      constitutionDigest: startedConstitution.constitutionDigest,
      boundAt: ts,
    })
    if (input.startedConstitutionBindingEvidence) {
      try {
        await input.startedConstitutionBindingEvidence.append(startedEvidence)
      } catch (error) {
        return { kind: "constitution_binding_conflict", reason: "started_evidence_persist_failed", detail: "started constitution binding evidence 落盘失败:" + String((error as Error).message) }
      }
    }
    // DCOS-DISPATCH-EVIDENCE-HARDENING-1:dispatch evidence 由 dispatch lifecycle 负责。
    // 谁创建 dispatch,谁产生 dispatch evidence —— 在 provider invocation 前 emit,
    // 覆盖 observed / outcome_uncertain / 任何通过 constitution gate 的 outcome;
    // 落盘失败 → fail closed(provider 调用数 = 0)。
    if (input.dispatchConstitutionBindingEvidence) {
      try {
        await emitDispatchConstitutionBindingEvidence({
          executionId: exec.executionId,
          dispatchId,
          constitutionBindingRef: record.constitutionBindingRef!,
          constitutionDigest: startedConstitution.constitutionDigest,
          ...(dispatchConstitution?.registryEvidenceRef !== undefined ? { registryEvidenceRef: dispatchConstitution.registryEvidenceRef } : {}),
          store: input.dispatchConstitutionBindingEvidence,
          now: new Date(ts),
        })
      } catch (error) {
        return { kind: "constitution_binding_conflict", reason: "dispatch_evidence_persist_failed", detail: "dispatch constitution binding evidence 落盘失败:" + String((error as Error).message) }
      }
    }
  }

  // started 先持久化;失败 → 绝不调用 provider
  const started: ExecutionDispatchRecord = { ...record, state: "started", startedAt: ts }
  try {
    await store.saveRecord(started)
    await appendTransition(store, exec, dispatchId, "prepared", "started", ts)
  } catch (error) {
    return { kind: "started_persist_failed", detail: "started 持久化失败:" + String((error as Error).message) }
  }
  input.crashPoint?.("after_started")

  // provider invocation(此刻起 Runtime 可能已被调用)
  let result: ExecutionResult
  try {
    result = await input.invoke(input.signal)
  } catch {
    // invoke 自身抛错:未知(无结果)→ outcome_uncertain(不伪装 failed)
    const uncertain = await markOutcomeUncertain(store, exec.executionId, "provider invoke threw without result", now)
    return { kind: "outcome_uncertain", record: uncertain }
  }
  input.crashPoint?.("after_provider_result_before_observed")

  // result observed:持久化 normalized ref + digest;失败 → 表面 durability 错误(不假装 completed)
  const failureClass = result.error?.code
  const artifactRefs = result.evidence?.filter((e) => e.type === "file").map((e) => e.summary) ?? []
  const digest = executionResultDigest({
    executionId: exec.executionId, runtimeId: exec.runtimeId, modelId: exec.modelId,
    outcome: result.status, failureClass, artifactRefs,
  })
  const ref: DurableExecutionResultRef = {
    version: 1, executionId: exec.executionId, dispatchId,
    outcome: result.status, failureClass, resultDigest: digest, artifactRefs, observedAt: ts,
  }
  const observed: ExecutionDispatchRecord = {
    ...started,
    ...(result.providerExecutionRef !== undefined ? { providerExecutionRef: result.providerExecutionRef } : {}),
    state: "result_observed", resultObservedAt: ts, resultDigest: digest,
  }
  try {
    await store.saveResultRef(ref)
    await store.saveRecord(observed)
    await appendTransition(store, exec, dispatchId, "started", "result_observed", ts, digest)
  } catch (error) {
    // provider 已执行过:结果持久化不确定 → 保持 started/uncertain(fail closed,不假装 completed)
    await markOutcomeUncertain(store, exec.executionId, "result persistence failed after provider ran:" + String((error as Error).message), now)
    const rec = await store.loadByExecutionId(exec.executionId)
    return { kind: rec && rec.state === "outcome_uncertain" ? "outcome_uncertain" : "started_uncertain", record: rec ?? observed, reason: "result persistence uncertain" }
  }

  // DCOS-EVIDENCE-RUNTIME-FACET-1: runtime observation is recorded after
  // durable result observation. It is evidence only and never a truth source.
  if (input.runtimeEvidence) {
    try {
      const metadata = input.runtimeEvidence.resolve(result)
      if (metadata) {
        await input.runtimeEvidence.store.append(createRuntimeEvidenceFacet({
          executionId: exec.executionId,
          dispatchId,
          runtimeId: exec.runtimeId,
          providerId: exec.providerId ?? exec.runtimeId,
          runtimeVersion: metadata.runtimeVersion,
          sessionRef: metadata.sessionRef,
          lifecycleState: result.status === "succeeded" ? "completed" : result.status === "failed" ? "failed" : "unknown",
          outputRef: digest,
          observedAt: ts,
          ...(metadata.sourceEvidenceRef !== undefined ? { sourceEvidenceRef: metadata.sourceEvidenceRef } : {}),
          ...(validatedSubstrate !== undefined
            ? {
                substrateEvidence: {
                  manifestDigest: validatedSubstrate.manifest.manifestDigest,
                  bindingDigest: validatedSubstrate.binding.bindingDigest,
                  observationDigest: validatedSubstrate.observation.observationDigest,
                  substrateInstanceRef: validatedSubstrate.observation.substrateInstanceRef,
                },
              }
            : {}),
          ...(metadata.adapterExtension !== undefined
            ? { adapterExtension: { [metadata.adapterId]: metadata.adapterExtension } }
            : {}),
        }))
      }
    } catch (error) {
      return {
        kind: "durability_unavailable",
        detail: "runtime evidence facet capture failed after result_observed:" + String((error as Error).message),
      }
    }
  }
  input.crashPoint?.("after_observed")
  return { kind: "observed", record: observed, result }
}

/** 显式转为 outcome_uncertain(started 无结果)。 */
export async function markOutcomeUncertain(
  store: DispatchStore,
  executionId: string,
  reason: string,
  now?: () => Date,
): Promise<ExecutionDispatchRecord> {
  const existing = await store.loadByExecutionId(executionId)
  if (!existing) throw new DispatchError("execution 无 dispatch record:" + executionId, "dispatch-error")
  if (existing.state === "outcome_uncertain") return existing
  if (existing.state === "completed" || existing.state === "result_observed") return existing
  const ts = (now ?? (() => new Date()))().toISOString()
  const updated: ExecutionDispatchRecord = { ...existing, state: "outcome_uncertain", uncertainReason: reason }
  await store.saveRecord(updated)
  await appendTransition(store, { executionId: existing.executionId, taskId: existing.taskId, attemptNumber: existing.attemptNumber, runtimeId: existing.runtimeId, modelPlanId: existing.modelPlanId, modelId: existing.modelId }, existing.dispatchId, "started", "outcome_uncertain", ts, undefined, reason)
  return updated
}

/** 完成(result_observed → completed;幂等)。 */
export async function completeDispatch(
  store: DispatchStore,
  executionId: string,
  now?: () => Date,
): Promise<ExecutionDispatchRecord | null> {
  const existing = await store.loadByExecutionId(executionId)
  if (!existing) return null
  if (existing.state === "completed") return existing
  if (existing.state === "cancelled") return existing
  if (existing.state !== "result_observed") return existing
  const ts = (now ?? (() => new Date()))().toISOString()
  const updated: ExecutionDispatchRecord = { ...existing, state: "completed", completedAt: ts }
  await store.saveRecord(updated)
  await appendTransition(store, { executionId: existing.executionId, taskId: existing.taskId, attemptNumber: existing.attemptNumber, runtimeId: existing.runtimeId, modelPlanId: existing.modelPlanId, modelId: existing.modelId }, existing.dispatchId, "result_observed", "completed", ts)
  return updated
}

/** DCOS-EXECUTION-CANCELLATION-IMPLEMENTATION-1:deterministic cancellation identity。 */
export function cancellationIdFor(input: { executionId: string; attemptNumber: number; policyVersion?: string }): string {
  return createHash("sha256").update([input.executionId, String(input.attemptNumber), input.policyVersion ?? DISPATCH_POLICY_VERSION].join("|")).digest("hex")
}

/** DCOS-EXECUTION-CANCELLATION-IMPLEMENTATION-1:cancel_requested transition with idempotency。 */
export async function requestCancel(
  store: DispatchStore,
  exec: { executionId: string; taskId: string; attemptNumber: number; runtimeId: string; modelPlanId: string; modelId: string },
  dispatchId: string,
  requestedBy: string,
  reason?: string,
  now?: () => Date,
): Promise<
  { ok: true; state: "cancel_requested" | "cancellation_pending" | "cancelled" }
  | { ok: false; reason: string; detail: string }
> {
  const ts = (now ?? (() => new Date))().toISOString()
  const existing = await store.loadByExecutionId(exec.executionId)
  if (!existing) return { ok: false, reason: "execution_not_found", detail: `execution ${exec.executionId} 无 dispatch record。` }
  if (existing.state === "completed" || existing.state === "result_observed") {
    return { ok: false, reason: "execution_terminal", detail: `execution ${exec.executionId} 已进入终态 ${existing.state}，不允许 cancel。` }
  }
  const cid = cancellationIdFor({ executionId: exec.executionId, attemptNumber: exec.attemptNumber })
  if (existing.state === "cancel_requested" || existing.state === "cancellation_pending" || existing.state === "cancelled") {
    return { ok: true, state: existing.state }
  }
  const updated: ExecutionDispatchRecord = {
    ...existing,
    state: "cancel_requested",
    preparedAt: existing.preparedAt,
    policyVersion: existing.policyVersion,
    cancelRequestedAt: ts,
    cancellationId: cid,
  }
  await store.saveRecord(updated)
  await appendTransition(store, exec, dispatchId, existing.state, "cancel_requested", ts, undefined, reason)
  await store.appendAudit({
    version: 1,
    seq: await store.nextAuditSeq(exec.taskId),
    taskId: exec.taskId,
    dispatchId,
    executionId: exec.executionId,
    attemptNumber: exec.attemptNumber,
    runtimeId: exec.runtimeId,
    modelId: exec.modelId,
    transition: { from: existing.state, to: "cancel_requested" },
    timestamp: ts,
    uncertainReason: reason ?? `cancellation requested by ${requestedBy}`,
  })
  return { ok: true, state: "cancel_requested" }
}

/** DCOS-EXECUTION-CANCELLATION-IMPLEMENTATION-1:confirm cancellation from runtime/provider evidence。 */
export async function confirmCancellation(
  store: DispatchStore,
  executionId: string,
  evidence: { stopped: boolean; providerStatus?: string; exitCode?: number; observedAt: string },
  options: {
    /** DCOS-EXECUTION-CANCELLATION-IMPLEMENTATION-1:runtime capability gate。 */
    supportsCancellation?: boolean
  } = {},
  now?: () => Date,
): Promise<
  ExecutionDispatchRecord
> {
  const existing = await store.loadByExecutionId(executionId)
  if (!existing) throw new DispatchError("execution 无 dispatch record:" + executionId, "dispatch-error")
  const ts = (now ?? (() => new Date))().toISOString()
  if (existing.state === "cancelled") return existing
  if (existing.state !== "cancel_requested" && existing.state !== "cancellation_pending") {
    throw new DispatchError("execution " + executionId + " 当前状态 " + existing.state + " 不允许确认 cancellation。", "dispatch-error")
  }
  if (evidence.stopped && options.supportsCancellation !== true) {
    throw new DispatchError("execution " + executionId + " runtime 不支持 cancellation(supportsCancellation != true)，不能确认 cancelled。", "cancellation-not-supported")
  }
  const nextState = evidence.stopped ? "cancelled" : "outcome_uncertain"
  const updated: ExecutionDispatchRecord = {
    ...existing,
    state: nextState,
    ...(nextState === "cancelled" ? { cancelledAt: ts } : {}),
    ...(nextState === "outcome_uncertain" ? { uncertainReason: "cancellation confirmation failed:" + (evidence.providerStatus ?? "unknown") } : {}),
  }
  await store.saveRecord(updated)
  await appendTransition(store, { executionId: existing.executionId, taskId: existing.taskId, attemptNumber: existing.attemptNumber, runtimeId: existing.runtimeId, modelPlanId: existing.modelPlanId, modelId: existing.modelId }, existing.dispatchId, existing.state, nextState, ts)
  return updated
}

/** DCOS-EXECUTION-CANCELLATION-IMPLEMENTATION-1:timeout fallback for cancellation_pending。 */
export async function cancelTimeoutFallback(
  store: DispatchStore,
  executionId: string,
  reason: string,
  now?: () => Date,
): Promise<
  ExecutionDispatchRecord
> {
  const existing = await store.loadByExecutionId(executionId)
  if (!existing) throw new DispatchError("execution 无 dispatch record:" + executionId, "dispatch-error")
  if (existing.state !== "cancel_requested" && existing.state !== "cancellation_pending") return existing
  const ts = (now ?? (() => new Date))().toISOString()
  const updated: ExecutionDispatchRecord = { ...existing, state: "outcome_uncertain", uncertainReason: "cancellation timeout:" + reason }
  await store.saveRecord(updated)
  await appendTransition(store, { executionId: existing.executionId, taskId: existing.taskId, attemptNumber: existing.attemptNumber, runtimeId: existing.runtimeId, modelPlanId: existing.modelPlanId, modelId: existing.modelId }, existing.dispatchId, existing.state, "outcome_uncertain", ts, undefined, reason)
  return updated
}

async function appendTransition(
  store: DispatchStore,
  exec: { executionId: string; taskId: string; attemptNumber: number; runtimeId: string; modelPlanId: string; modelId: string },
  dispatchId: string,
  from: string,
  to: string,
  ts: string,
  resultDigest?: string,
  uncertainReason?: string,
) {
  const event: DispatchAuditEvent = {
    version: 1, seq: await store.nextAuditSeq(exec.taskId), taskId: exec.taskId, dispatchId, executionId: exec.executionId,
    attemptNumber: exec.attemptNumber, runtimeId: exec.runtimeId, modelId: exec.modelId,
    transition: { from: from as DispatchAuditEvent["transition"]["from"], to: to as DispatchAuditEvent["transition"]["to"] },
    timestamp: ts, resultDigest, uncertainReason,
  }
  await store.appendAudit(event)
}

type ValidatedDispatchSubstratePackage = {
  manifest: RuntimeArtifactManifestV1
  binding: RuntimeSubstrateBindingV1
  observation: RuntimeSubstrateObservationV1
}

type DispatchSubstrateGateResult =
  | { ok: true; package?: ValidatedDispatchSubstratePackage }
  | { ok: false; reason: string; detail: string }

type DispatchCredentialDelegationGateResult =
  | { ok: true }
  | { ok: false; reason: string; detail: string }

async function validateDispatchCredentialDelegationGate(input: {
  verification?: DispatchCredentialDelegationVerification
  executionId: string
  dispatchId: string
  runtimeId: string
  providerId: string
  providerFailureDomainId?: string
  grantId?: string
  authorityDigest?: string
  substrate?: {
    manifestDigest: string
    substrateBindingDigest: string
    substrateInstanceRef: string
  }
  now: Date
}): Promise<DispatchCredentialDelegationGateResult> {
  const verification = input.verification
  if (!verification?.required) return { ok: true }
  if (!verification.delegationId?.trim()) {
    return { ok: false, reason: "credential_delegation_missing", detail: "credential delegation required but delegationId is missing" }
  }
  if (!verification.expectedExecutionBindingRef?.trim()) {
    return { ok: false, reason: "credential_delegation_binding_mismatch", detail: "credential delegation requires trusted expectedExecutionBindingRef" }
  }
  if (!verification.expectedCredentialProfileRef?.trim()) {
    return { ok: false, reason: "credential_delegation_profile_mismatch", detail: "credential delegation requires trusted expectedCredentialProfileRef" }
  }
  if (!verification.expectedConsumerBindingRef?.trim()) {
    return { ok: false, reason: "credential_delegation_consumer_mismatch", detail: "credential delegation requires trusted expectedConsumerBindingRef" }
  }
  if (!input.grantId || !input.authorityDigest) {
    return { ok: false, reason: "credential_delegation_binding_mismatch", detail: "credential delegation requires an already-valid grant binding" }
  }
  if (!input.providerId?.trim()) {
    return { ok: false, reason: "credential_delegation_provider_mismatch", detail: "credential delegation requires an already-valid provider binding" }
  }
  if (!verification.source) {
    return { ok: false, reason: "credential_delegation_store_error", detail: "credential delegation requires a module-issued trusted source capability" }
  }

  const result = await verifyCredentialDelegationEligibilityFromTrustedSource(verification.source, {
    delegationId: verification.delegationId,
    executionId: input.executionId,
    dispatchId: input.dispatchId,
    executionBindingRef: verification.expectedExecutionBindingRef,
    grantId: input.grantId,
    authorityDigest: input.authorityDigest,
    runtimeId: input.runtimeId,
    providerId: input.providerId,
    ...(input.providerFailureDomainId !== undefined ? { providerFailureDomainId: input.providerFailureDomainId } : {}),
    credentialProfileRef: verification.expectedCredentialProfileRef,
    consumerBindingRef: verification.expectedConsumerBindingRef,
    ...(input.substrate !== undefined ? { substrate: input.substrate } : {}),
    ...(verification.expectedAudienceService !== undefined ? { expectedAudienceService: verification.expectedAudienceService } : {}),
    ...(verification.requestedNetworkOrigin !== undefined ? { requestedNetworkOrigin: verification.requestedNetworkOrigin } : {}),
    ...(verification.requestedCredentialScopes !== undefined ? { requestedCredentialScopes: verification.requestedCredentialScopes } : {}),
    now: input.now,
  })
  return result.ok ? { ok: true } : result
}

/**
 * Runtime-neutral substrate gate. The trusted caller supplies only expected
 * intended-manifest / execution-binding / optional lease+instance references;
 * execution/dispatch/runtime/grant lineage is derived by dispatchExecution.
 */
async function validateDispatchSubstrateGate(input: {
  verification?: DispatchSubstrateVerification
  executionId: string
  dispatchId: string
  runtimeId: string
  grantId?: string
  authorityDigest?: string
  now: Date
}): Promise<DispatchSubstrateGateResult> {
  const verification = input.verification
  if (!verification?.required) return { ok: true }
  if (!verification.package) {
    return { ok: false, reason: "substrate_package_missing", detail: "substrate verification required but package is missing" }
  }
  if (!verification.expectedManifestDigest?.trim()) {
    return { ok: false, reason: "substrate_expected_manifest_missing", detail: "substrate verification requires trusted expectedManifestDigest" }
  }
  if (!verification.expectedExecutionBindingRef?.trim()) {
    return { ok: false, reason: "substrate_execution_binding_ref_missing", detail: "substrate verification requires trusted expectedExecutionBindingRef" }
  }
  if (!input.grantId || !input.authorityDigest) {
    return { ok: false, reason: "substrate_authority_lineage_missing", detail: "substrate verification requires an already-valid grant binding" }
  }
  if (!verification.validateExecutionBindingRef) {
    return { ok: false, reason: "substrate_execution_binding_validator_missing", detail: "substrate verification requires execution-binding ref reload validation" }
  }

  let bindingRefValidation: Awaited<ReturnType<NonNullable<DispatchSubstrateVerification["validateExecutionBindingRef"]>>>
  try {
    bindingRefValidation = await verification.validateExecutionBindingRef({
      executionBindingRef: verification.expectedExecutionBindingRef,
      executionId: input.executionId,
      grantId: input.grantId,
      authorityDigest: input.authorityDigest,
    })
  } catch (error) {
    return {
      ok: false,
      reason: "substrate_execution_binding_validation_error",
      detail: "execution-binding ref validation failed closed: " + (error instanceof Error ? error.message : String(error)),
    }
  }
  if (!bindingRefValidation.ok) {
    return {
      ok: false,
      reason: bindingRefValidation.reason,
      detail: bindingRefValidation.detail,
    }
  }

  try {
    const packageResult = validateRuntimeSubstratePackage({
      manifest: verification.package.manifest,
      binding: verification.package.binding,
      observation: verification.package.observation,
      expectedLineage: {
        manifestDigest: verification.expectedManifestDigest,
        executionId: input.executionId,
        dispatchId: input.dispatchId,
        runtimeId: input.runtimeId,
        executionBindingRef: verification.expectedExecutionBindingRef,
        grantId: input.grantId,
        authorityDigest: input.authorityDigest,
        ...(verification.expectedLeaseId !== undefined ? { leaseId: verification.expectedLeaseId } : {}),
      },
      ...(verification.expectedSubstrateInstanceRef !== undefined
        ? { expectedSubstrateInstanceRef: verification.expectedSubstrateInstanceRef }
        : {}),
      now: input.now,
      requireManagedOwnership: true,
    })
    return { ok: true, package: packageResult }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof RuntimeSubstrateIdentityError ? error.code : "substrate_verification_error",
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

type DispatchBindingGateResult =
  | { ok: true; grantId?: string; authorityDigest?: string }
  | { ok: false; kind: "grant_binding_conflict" | "lease_binding_conflict"; reason: string; detail: string }

/**
 * DCOS-AUTHORITY-EXECUTION-BINDING-1:dispatch binding gate.
 * - Existing non-prepared records (started/outcome_uncertain/cancel states) are
 *   RECOVERY-ONLY: allowed to continue without pretending an authority binding.
 * - New/prepared dispatches require grantBinding + validateGrant (authority path),
 *   or the transitional legacy lease path (leaseId + readLease).
 * - Omitting BOTH fails closed (authority_binding_required) — no silent skip.
 */
async function enforceDispatchBindingGate(
  input: DispatchExecutionInput,
  existing: ExecutionDispatchRecord | null,
  exec: DispatchExecutionInput["execution"],
): Promise<DispatchBindingGateResult> {
  if (existing && existing.state !== "prepared") {
    // recovery-only: no new provider invocation; the existing state machine
    // already returned for started/result_observed/completed/outcome_uncertain.
    return { ok: true }
  }
  if (existing?.grantId) {
    if (
      !input.grantBinding ||
      existing.grantId !== input.grantBinding.grantId ||
      existing.authorityDigest !== input.grantBinding.authorityDigest
    ) {
      return {
        ok: false,
        kind: "grant_binding_conflict",
        reason: "grant_binding_mismatch",
        detail: `execution ${existing.executionId} 已绑定 grant ${existing.grantId},与请求 binding 不一致`,
      }
    }
  }
  if (input.grantBinding) {
    if (!input.validateGrant) {
      return { ok: false, kind: "grant_binding_conflict", reason: "grant_validator_missing", detail: "grantBinding 已提供但缺少 validateGrant;fail closed" }
    }
    const validation = await input.validateGrant({
      grantId: input.grantBinding.grantId,
      authorityDigest: input.grantBinding.authorityDigest,
      executionId: exec.executionId,
      runtimeId: exec.runtimeId,
      now: input.now ? input.now() : undefined,
    })
    if (!validation.ok) {
      return { ok: false, kind: "grant_binding_conflict", reason: validation.reason, detail: validation.detail }
    }
    return { ok: true, grantId: input.grantBinding.grantId, authorityDigest: input.grantBinding.authorityDigest }
  }
  // DCOS-AUTHORITY-BOUNDARY-CLOSURE-1:Lease-only provider invocation 路径已删除。
  // leaseId/readLease 仅保留为 legacy recovery / inspection 兼容字段,绝不进入
  // provider invocation —— 新 dispatch 缺少 grant binding 一律 fail closed。
  return {
    ok: false,
    kind: "grant_binding_conflict",
    reason: "authority_binding_required",
    detail: `execution ${exec.executionId} 新 dispatch 必须提供 grantBinding+validateGrant;lease 不能授予执行权`,
  }
}
