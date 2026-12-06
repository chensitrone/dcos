/**
 * DCOS-AUTHORITY-EXECUTION-BINDING-PHASE-A-1
 * Durable-grant reload + full re-validation before an ExecutionAuthorityContext
 * is derived. Generalized from the vol REAL-pilot pattern
 * (lib/runtime-adapter/vol/current-authority.ts) WITHOUT touching vol source.
 *
 * Chain (fail-closed, in order):
 *   store readable → grant exists → lifecycle active → digest intact →
 *   expiry → identity binding (principal/actor/repo/worktree/baseCommit) →
 *   capability non-empty → context derivation.
 */
import { authorityDigest } from "@/lib/authority/digest"
import { createExecutionAuthorityContext } from "@/lib/authority/grant"
import type { AuthorityIssuanceState } from "@/lib/authority/issuance-types"
import type {
  EnforcementClass,
  ExecutionAuthorityContext,
  GrantLifecycle,
  WorkspaceAuthorityGrant,
} from "@/lib/authority/types"
import type { ExecutionBindingErrorCode, ExecutionBindingIdentity } from "./types"

/** Structural store surface so tests can inject a validated or adversarial state. */
export type GrantStoreLike = {
  loadState(): Promise<AuthorityIssuanceState>
}

export type DeriveContextResult =
  | { ok: true; grant: WorkspaceAuthorityGrant; lifecycle: GrantLifecycle; context: ExecutionAuthorityContext }
  | { ok: false; code: ExecutionBindingErrorCode; detail: string }

export type DeriveContextInput = {
  store: GrantStoreLike
  grantId: string
  executionId: string
  runtimeId: string
  enforcementClass?: EnforcementClass
  expectedIdentity: ExecutionBindingIdentity
  now?: Date
}

function deny(code: ExecutionBindingErrorCode, detail: string): DeriveContextResult {
  return { ok: false, code, detail }
}

export async function deriveCurrentExecutionAuthorityContext(
  input: DeriveContextInput,
): Promise<DeriveContextResult> {
  if (typeof input.grantId !== "string" || input.grantId.length === 0) {
    return deny("EMPTY_REQUEST", "grantId 必须是非空字符串")
  }
  if (typeof input.executionId !== "string" || input.executionId.length === 0) {
    return deny("EMPTY_REQUEST", "executionId 必须是非空字符串")
  }
  if (typeof input.runtimeId !== "string" || input.runtimeId.length === 0) {
    return deny("EMPTY_REQUEST", "runtimeId 必须是非空字符串")
  }
  const now = input.now ?? new Date()
  if (!Number.isFinite(now.getTime())) return deny("INVALID_NOW", "authorization time 无法解析")

  let state: AuthorityIssuanceState
  try {
    state = await input.store.loadState()
  } catch (error) {
    // Durable store itself failed validation (corrupt/tampered/IO) → fail closed.
    return deny("GRANT_STORE_INVALID", "authority issuance state 不可读: " + String((error as Error).message))
  }

  const record = state.records.find((candidate) => candidate.grant.grantId === input.grantId)
  if (!record) return deny("GRANT_NOT_FOUND", "authority grant 不存在: " + input.grantId)
  if (record.lifecycle.state !== "active") {
    return deny("GRANT_NOT_ACTIVE", "grant lifecycle 不是 active: " + record.lifecycle.state)
  }

  // Belt-and-braces digest verification (store already validates; this re-checks
  // on the exact record we are about to use).
  if (authorityDigest(record.grant.authority) !== record.grant.authorityDigest) {
    return deny("GRANT_TAMPERED", "grant authorityDigest 与 authority payload 不一致(tamper)")
  }

  const expiresAtMs = Date.parse(record.grant.authority.expiresAt)
  if (!Number.isFinite(expiresAtMs)) return deny("GRANT_TAMPERED", "grant expiresAt 无法解析")
  if (expiresAtMs <= now.getTime()) return deny("GRANT_EXPIRED", "authority grant 已过期")

  const authority = record.grant.authority
  const expected = input.expectedIdentity
  if (
    authority.principal.principalId !== expected.principalId ||
    authority.actorId !== expected.actorId ||
    authority.repository.repositoryId !== expected.repositoryId ||
    authority.repository.repositoryPath !== expected.repositoryPath ||
    authority.worktree.worktreeId !== expected.worktreeId ||
    authority.worktree.worktreePath !== expected.worktreePath ||
    authority.worktree.baseCommit !== expected.baseCommit
  ) {
    return deny("GRANT_IDENTITY_MISMATCH", "grant identity 与 execution 绑定身份不一致")
  }

  if (!Array.isArray(authority.capabilities) || authority.capabilities.length === 0) {
    return deny("NO_CAPABILITY", "grant 无 capability(NONE 不得进入执行边界)")
  }

  const context = createExecutionAuthorityContext({
    grant: record.grant,
    executionId: input.executionId,
    runtimeId: input.runtimeId,
    enforcementClass: input.enforcementClass ?? "admission",
  })
  if (!context.ok) return deny("GRANT_CONTEXT_INVALID", context.detail)
  return { ok: true, grant: record.grant, lifecycle: record.lifecycle, context: context.context }
}
