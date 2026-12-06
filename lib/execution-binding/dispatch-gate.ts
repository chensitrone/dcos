/**
 * DCOS-AUTHORITY-EXECUTION-BINDING-PHASE-B-1
 * Dispatch-time grant binding gate.
 *
 * Reloads the durable grant and re-validates lifecycle, digest, expiry and
 * identity binding BEFORE any provider invocation. The incoming dispatch
 * binding (grantId + authorityDigest) must equal the derived context digest —
 * a digest mismatch is a control-plane integrity failure, never a runtime
 * failure (provider invocation count = 0, no fallback, no retry).
 */
import type { DispatchExecutionBindingRefValidator, DispatchGrantValidator } from "@/lib/execution-dispatch/types"
import type { ExecutionAuthorityContext } from "@/lib/authority/types"
import { deriveCurrentExecutionAuthorityContext, type GrantStoreLike } from "./context"
import type { AuthorityDecisionEvidenceStore } from "./evidence"
import type { ExecutionBindingIdentity } from "./types"

export type DispatchGrantValidationResult =
  | { ok: true; context: ExecutionAuthorityContext }
  | { ok: false; reason: string; detail: string }

export type ValidateGrantForDispatchInput = {
  store: GrantStoreLike
  grantId: string
  authorityDigest: string
  executionId: string
  runtimeId: string
  expectedIdentity: ExecutionBindingIdentity
  now?: Date
}

/**
 * Reload + full re-validation of the durable grant for dispatch.
 * Maps the Phase-A derive codes onto dispatch-gate failure reasons.
 */
export async function validateGrantForDispatch(input: ValidateGrantForDispatchInput): Promise<DispatchGrantValidationResult> {
  const derived = await deriveCurrentExecutionAuthorityContext({
    store: input.store,
    grantId: input.grantId,
    executionId: input.executionId,
    runtimeId: input.runtimeId,
    enforcementClass: "dispatch",
    expectedIdentity: input.expectedIdentity,
    now: input.now,
  })
  if (!derived.ok) {
    return { ok: false, reason: derived.code, detail: derived.detail }
  }
  if (derived.context.authorityDigest !== input.authorityDigest) {
    return { ok: false, reason: "grant_digest_mismatch", detail: "dispatch grantId/authorityDigest 与 durable grant digest 不一致" }
  }
  return { ok: true, context: derived.context }
}

/**
 * Factory for the DispatchGrantValidator consumed by dispatchExecution.
 * Callers wire this from the trusted server-side identity resolution.
 */
export function createDispatchGrantValidator(input: {
  store: GrantStoreLike
  expectedIdentity: ExecutionBindingIdentity
}): DispatchGrantValidator {
  return async (request) => {
    const result = await validateGrantForDispatch({
      store: input.store,
      grantId: request.grantId,
      authorityDigest: request.authorityDigest,
      executionId: request.executionId,
      runtimeId: request.runtimeId,
      expectedIdentity: input.expectedIdentity,
      now: request.now,
    })
    return result.ok
      ? { ok: true, context: result.context }
      : { ok: false, reason: result.reason, detail: result.detail }
  }
}

/**
 * P6 substrate verification wiring: reload the referenced existing execution
 * admission evidence and prove that it is the authorized decision for the same
 * execution/grant/digest before substrate evidence can matter.
 */
export function createDispatchExecutionBindingRefValidator(
  store: Pick<AuthorityDecisionEvidenceStore, "load">,
): DispatchExecutionBindingRefValidator {
  return async (input) => {
    const evidence = await store.load(input.executionBindingRef)
    if (!evidence) {
      return { ok: false, reason: "execution_binding_ref_not_found", detail: "execution binding evidence ref not found" }
    }
    if (evidence.outcome !== "AUTHORIZED") {
      return { ok: false, reason: "execution_binding_not_authorized", detail: "execution binding evidence is not AUTHORIZED" }
    }
    if (evidence.executionId !== input.executionId) {
      return { ok: false, reason: "execution_binding_execution_mismatch", detail: "execution binding evidence executionId mismatch" }
    }
    if (evidence.grantId !== input.grantId) {
      return { ok: false, reason: "execution_binding_grant_mismatch", detail: "execution binding evidence grantId mismatch" }
    }
    if (evidence.authorityDigest !== input.authorityDigest) {
      return { ok: false, reason: "execution_binding_authority_mismatch", detail: "execution binding evidence authorityDigest mismatch" }
    }
    return { ok: true }
  }
}
