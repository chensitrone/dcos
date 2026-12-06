import { describe, expect, it } from "vitest"
import { createExecutionAuthorityContext, createGrantLifecycle, createWorkspaceAuthorityGrant, transitionGrantLifecycle } from "@/lib/authority/grant"
import { authorityDigest } from "@/lib/authority/digest"
import { canonicalScopeKey } from "@/lib/authority/path"
import { validateExecutionAuthorityContextBinding, validateWorkspaceAuthorityGrant } from "@/lib/authority/validators"
import { cpath, makeAuthority, makeGrant, makeLifecycle, scopesFor, T0, T1, T2 } from "./helpers/authority-fixtures"
import type { AuthorityCapability, AuthorityScope, WorkspaceAuthorityGrant } from "@/lib/authority/types"

describe("DCOS-AUTHORITY-PRIMITIVES-1 — TASK 6 immutable grant", () => {
  it("TEST-GRANT-1:grant 与 authority 深度冻结(immutable by construction)", () => {
    const result = createWorkspaceAuthorityGrant({ grantId: "grant-1", requestKey: "key-1", authority: makeAuthority() })
    if (!result.ok) throw new Error("factory failed: " + result.detail)
    const g = result.grant
    expect(Object.isFrozen(g)).toBe(true)
    expect(Object.isFrozen(g.authority)).toBe(true)
    expect(Object.isFrozen(g.authority.capabilities)).toBe(true)
    expect(Object.isFrozen(g.authority.scopes)).toBe(true)
    for (const scope of g.authority.scopes) expect(Object.isFrozen(scope)).toBe(true)
    expect(() => { (g as unknown as { grantId: string }).grantId = "tampered" }).toThrow()
    expect(() => { (g.authority as unknown as { actorId: string }).actorId = "tampered" }).toThrow()
    expect(() => { (g.authority.capabilities as unknown as string[])[0] = "network.connect" }).toThrow()
  })

  it("TEST-GRANT-2:capability/scopes 作为 set 被 canonicalize(去重 + 确定顺序)", () => {
    const authority = makeAuthority({
      capabilities: ["filesystem.write", "filesystem.read", "filesystem.write"] as AuthorityCapability[],
      scopes: [
        { kind: "file", path: cpath("docs/a.ts") },
        { kind: "directory", prefix: cpath("docs") },
        { kind: "file", path: cpath("docs/a.ts") },
      ] as AuthorityScope[],
    })
    const result = createWorkspaceAuthorityGrant({ grantId: "grant-1", requestKey: "key-1", authority })
    if (!result.ok) throw new Error("factory failed: " + result.detail)
    expect(result.grant.authority.capabilities).toEqual(["filesystem.read", "filesystem.write"])
    expect(result.grant.authority.scopes.map(canonicalScopeKey)).toEqual(["docs/**", "docs/a.ts"])
    expect(result.grant.authorityDigest).toBe(authorityDigest(result.grant.authority))
  })

  it("TEST-GRANT-3:空 capability → NO_CAPABILITY;未知 capability → UNKNOWN_CAPABILITY;requestKey == grantId → IDEMPOTENCY_KEY_COLLISION", () => {
    const empty = createWorkspaceAuthorityGrant({ grantId: "g", requestKey: "k", authority: makeAuthority({ capabilities: [] }) })
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.code).toBe("NO_CAPABILITY")

    const unknown = createWorkspaceAuthorityGrant({ grantId: "g", requestKey: "k", authority: makeAuthority({ capabilities: ["filesystem.magic"] as unknown as AuthorityCapability[] }) })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.code).toBe("UNKNOWN_CAPABILITY")

    const collision = createWorkspaceAuthorityGrant({ grantId: "same", requestKey: "same", authority: makeAuthority() })
    expect(collision.ok).toBe(false)
    if (!collision.ok) expect(collision.code).toBe("IDEMPOTENCY_KEY_COLLISION")
  })

  it("TEST-GRANT-4:lifecycle 单独表达,transition 纯函数不修改原记录", () => {
    const grant = makeGrant()
    const active = makeLifecycle(grant.grantId)
    expect(active.state).toBe("active")

    const superseded = transitionGrantLifecycle(active, { type: "supersede", at: T1, supersededByGrantId: "grant-2", reason: "renewal" })
    expect(superseded.ok).toBe(true)
    if (superseded.ok) {
      expect(superseded.lifecycle.state).toBe("superseded")
      expect(superseded.lifecycle.supersededByGrantId).toBe("grant-2")
    }
    // 原 active 未被修改(纯函数)
    expect(active.state).toBe("active")

    // 终态不可再 transition
    if (superseded.ok) {
      const again = transitionGrantLifecycle(superseded.lifecycle, { type: "expire", at: T2 })
      expect(again.ok).toBe(false)
    }
    // 同 grant 不允许 supersede 给自己
    const selfSupersede = transitionGrantLifecycle(active, { type: "supersede", at: T1, supersededByGrantId: grant.grantId })
    expect(selfSupersede.ok).toBe(false)
  })

  it("TEST-GRANT-5:revoke/expire 需要对应字段并产生新 lifecycle", () => {
    const grant = makeGrant()
    const revoked = transitionGrantLifecycle(makeLifecycle(grant.grantId), { type: "revoke", at: T1, revokedBy: "operator-1" })
    expect(revoked.ok).toBe(true)
    if (revoked.ok) {
      expect(revoked.lifecycle.state).toBe("revoked")
      expect(revoked.lifecycle.revokedBy).toBe("operator-1")
    }
    const expired = transitionGrantLifecycle(makeLifecycle(grant.grantId), { type: "expire", at: T1 })
    expect(expired.ok).toBe(true)
    if (expired.ok) expect(expired.lifecycle.state).toBe("expired")
    const missingRevoker = transitionGrantLifecycle(makeLifecycle(grant.grantId), { type: "revoke", at: T1, revokedBy: "" })
    expect(missingRevoker.ok).toBe(false)
  })

  it("TEST-GRANT-6:renewal ≠ replay — 同 requestKey 不同 grantId 是新实例(renewal),不是 replay", () => {
    const original = makeGrant({ grantId: "grant-1", requestKey: "key-1" })
    const renewal = makeGrant({ grantId: "grant-2", requestKey: "key-1", authority: makeAuthority({ issuedAt: T1, expiresAt: T2 }) })
    expect(renewal.grantId).not.toBe(original.grantId)
    expect(renewal.requestKey).toBe(original.requestKey)
    expect(renewal.authorityDigest).not.toBe(original.authorityDigest)
    // replay 语义 = 同一 idempotencyKey 返回同一 grant 实例;本票无 persistence,不实现去重
    expect(original.grantId).toBe("grant-1")
  })

  it("TEST-GRANT-7:createGrantLifecycle 校验 superseded/revoked 必填字段", () => {
    const badSuperseded = createGrantLifecycle("grant-1", "superseded", T0)
    expect(badSuperseded.ok).toBe(false)
    const badRevoked = createGrantLifecycle("grant-1", "revoked", T0)
    expect(badRevoked.ok).toBe(false)
    const okLifecycle = createGrantLifecycle("grant-1", "active", T0)
    expect(okLifecycle.ok).toBe(true)
  })

  it("TEST-GRANT-8:validateWorkspaceAuthorityGrant 接受 factory 产物", () => {
    expect(validateWorkspaceAuthorityGrant(makeGrant()).ok).toBe(true)
  })
})

describe("DCOS-AUTHORITY-PRIMITIVES-1 — TASK 8 ExecutionAuthorityContext", () => {
  it("TEST-CTX-1:context 从 grant 派生,只含 effective authority,冻结,无 requestedCapabilities", () => {
    const grant = makeGrant()
    const result = createExecutionAuthorityContext({ grant, executionId: "exec-1", runtimeId: "runtime-1", enforcementClass: "dispatch" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("context failed: " + result.detail)
    const context = result.context
    expect(Object.isFrozen(context)).toBe(true)
    expect(context.grantId).toBe(grant.grantId)
    expect(context.authorityDigest).toBe(grant.authorityDigest)
    expect(context.requestKey).toBe(grant.requestKey)
    expect(context.principalId).toBe(grant.authority.principal.principalId)
    expect(context.actorId).toBe(grant.authority.actorId)
    expect(context.effectiveCapabilities).toEqual(grant.authority.capabilities)
    expect(context.resourceScopes).toEqual(grant.authority.scopes)
    expect(context.runtimeId).toBe("runtime-1")
    expect(context.enforcementClass).toBe("dispatch")
    expect((context as unknown as Record<string, unknown>).requestedCapabilities).toBeUndefined()
    expect(validateExecutionAuthorityContextBinding({ context, grant }).ok).toBe(true)
  })

  it("TEST-CTX-2:executionId == grantId / 空 runtimeId / 未知 enforcementClass 拒绝", () => {
    const grant = makeGrant()
    const collision = createExecutionAuthorityContext({ grant, executionId: grant.grantId, runtimeId: "r", enforcementClass: "dispatch" })
    expect(collision.ok).toBe(false)
    if (!collision.ok) expect(collision.code).toBe("GRANT_EXECUTION_COLLISION")
    const emptyRuntime = createExecutionAuthorityContext({ grant, executionId: "exec-1", runtimeId: "", enforcementClass: "dispatch" })
    expect(emptyRuntime.ok).toBe(false)
    const badClass = createExecutionAuthorityContext({ grant, executionId: "exec-1", runtimeId: "r", enforcementClass: "bogus" as "runtime" })
    expect(badClass.ok).toBe(false)
  })

  it("TEST-CTX-3:篡改的 context(额外/缺失 capability、scope 不一致)被 validator 拒绝", () => {
    const grant = makeGrant()
    const result = createExecutionAuthorityContext({ grant, executionId: "exec-1", runtimeId: "runtime-1", enforcementClass: "runtime" })
    if (!result.ok) throw new Error("context failed")
    const extra = { ...result.context, effectiveCapabilities: [...result.context.effectiveCapabilities, "network.connect"] as AuthorityCapability[] }
    const extraCheck = validateExecutionAuthorityContextBinding({ context: extra, grant })
    expect(extraCheck.ok).toBe(false)
    if (!extraCheck.ok) expect(extraCheck.code).toBe("CONTEXT_AUTHORITY_MISMATCH")

    const missing = { ...result.context, effectiveCapabilities: ["filesystem.read"] as AuthorityCapability[] }
    const missingCheck = validateExecutionAuthorityContextBinding({ context: missing, grant })
    expect(missingCheck.ok).toBe(false)
    if (!missingCheck.ok) expect(missingCheck.code).toBe("CONTEXT_AUTHORITY_MISMATCH")

    const scopeMismatch = { ...result.context, resourceScopes: scopesFor("lib/other/**") }
    const scopeCheck = validateExecutionAuthorityContextBinding({ context: scopeMismatch, grant })
    expect(scopeCheck.ok).toBe(false)
    if (!scopeCheck.ok) expect(scopeCheck.code).toBe("CONTEXT_AUTHORITY_MISMATCH")

    const execCollision = { ...result.context, executionId: grant.grantId }
    const collisionCheck = validateExecutionAuthorityContextBinding({ context: execCollision, grant })
    expect(collisionCheck.ok).toBe(false)
    if (!collisionCheck.ok) expect(collisionCheck.code).toBe("GRANT_EXECUTION_COLLISION")
  })
})

describe("DCOS-AUTHORITY-PRIMITIVES-1 — fixture sanity", () => {
  it("helper 产物类型正确", () => {
    const g: WorkspaceAuthorityGrant = makeGrant()
    expect(g.grantId).toBe("grant-1")
  })
})
