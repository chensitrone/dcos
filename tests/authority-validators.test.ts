import { describe, expect, it } from "vitest"
import {
  isServerDerivedPrincipal,
  isServerResolvedRepositoryIdentity,
  isServerResolvedWorktreeIdentity,
  validateCapabilitySet,
  validateExecutionAuthorityContextBinding,
  validateGrantAuthorityPayload,
  validateGrantLifecycle,
  validateScopeSet,
  validateScopeStrings,
  validateWorkspaceAuthorityGrant,
} from "@/lib/authority/validators"
import { createExecutionAuthorityContext } from "@/lib/authority/grant"
import { cpath, makeAuthority, makeGrant, makeLifecycle, makePrincipal, makeRepository, makeWorktree, T0 } from "./helpers/authority-fixtures"

describe("DCOS-AUTHORITY-PRIMITIVES-1 — TASK 11 validators", () => {
  it("TEST-VAL-1:capability set — 空 → NO_CAPABILITY,重复 → DUPLICATE_CAPABILITY,未知 → UNKNOWN_CAPABILITY", () => {
    expect(validateCapabilitySet([]).ok).toBe(false)
    const empty = validateCapabilitySet([])
    if (!empty.ok) expect(empty.code).toBe("NO_CAPABILITY")
    const dup = validateCapabilitySet(["filesystem.read", "filesystem.read"])
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.code).toBe("DUPLICATE_CAPABILITY")
    const unknown = validateCapabilitySet(["filesystem.magic"])
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.code).toBe("UNKNOWN_CAPABILITY")
    expect(validateCapabilitySet(["filesystem.read"]).ok).toBe(true)
  })

  it("TEST-VAL-2:scope — malformed 拒绝,重复拒绝", () => {
    const rawDup = validateScopeStrings(["docs/**", "docs/**"])
    expect(rawDup.ok).toBe(false)
    if (!rawDup.ok) expect(rawDup.code).toBe("DUPLICATE_SCOPE")
    const rawBad = validateScopeStrings(["../x"])
    expect(rawBad.ok).toBe(false)
    if (!rawBad.ok) expect(rawBad.code).toBe("MALFORMED_SCOPE")

    const parsedDup = validateScopeSet([
      { kind: "file", path: cpath("docs/a.ts") },
      { kind: "file", path: cpath("docs/a.ts") },
    ])
    expect(parsedDup.ok).toBe(false)
    if (!parsedDup.ok) expect(parsedDup.code).toBe("DUPLICATE_SCOPE")

    const badShape = validateScopeSet([{ kind: "weird" }])
    expect(badShape.ok).toBe(false)
    if (!badShape.ok) expect(badShape.code).toBe("MALFORMED_SCOPE")

    const nonCanonical = validateScopeSet([{ kind: "file", path: "docs/../x" }])
    expect(nonCanonical.ok).toBe(false)
    if (!nonCanonical.ok) expect(nonCanonical.code).toBe("MALFORMED_SCOPE")
  })

  it("TEST-VAL-3:payload — expiresAt <= issuedAt / 非法时间 / repository-worktree mismatch / 非 server-derived identity", () => {
    const expired = validateGrantAuthorityPayload(makeAuthority({ issuedAt: T0, expiresAt: T0 }))
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.code).toBe("EXPIRES_BEFORE_ISSUED")

    const badTime = validateGrantAuthorityPayload(makeAuthority({ expiresAt: "yesterday" }))
    expect(badTime.ok).toBe(false)
    if (!badTime.ok) expect(badTime.code).toBe("INVALID_TIMESTAMP")

    const mismatch = validateGrantAuthorityPayload(makeAuthority({ worktree: makeWorktree({ repositoryId: "repo-2" }) }))
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.code).toBe("REPOSITORY_WORKTREE_MISMATCH")

    const callerClaim = validateGrantAuthorityPayload(makeAuthority({ principal: { principalId: "p", principalType: "agent", authProvider: "x", authMethod: "y", authenticatedAt: T0 } as never }))
    expect(callerClaim.ok).toBe(false)
    if (!callerClaim.ok) expect(callerClaim.code).toBe("MALFORMED_IDENTITY")
  })

  it("TEST-VAL-4:grant — requestKey == grantId / malformed digest / digest mismatch", () => {
    const grant = makeGrant()
    const collision = validateWorkspaceAuthorityGrant({ ...grant, requestKey: grant.grantId })
    expect(collision.ok).toBe(false)
    if (!collision.ok) expect(collision.code).toBe("IDEMPOTENCY_KEY_COLLISION")

    const malformed = validateWorkspaceAuthorityGrant({ ...grant, authorityDigest: "zzz" })
    expect(malformed.ok).toBe(false)
    if (!malformed.ok) expect(malformed.code).toBe("MALFORMED_DIGEST")

    const mismatch = validateWorkspaceAuthorityGrant({ ...grant, authorityDigest: "0".repeat(64) })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.code).toBe("DIGEST_MISMATCH")

    expect(validateWorkspaceAuthorityGrant(grant).ok).toBe(true)
  })

  it("TEST-VAL-5:lifecycle — superseded/revoked 缺少必填字段 → MALFORMED_GRANT", () => {
    const noSupersededBy = validateGrantLifecycle({ version: 1, grantId: "g", state: "superseded", updatedAt: T0 })
    expect(noSupersededBy.ok).toBe(false)
    if (!noSupersededBy.ok) expect(noSupersededBy.code).toBe("MALFORMED_GRANT")
    const noRevokedBy = validateGrantLifecycle({ version: 1, grantId: "g", state: "revoked", updatedAt: T0 })
    expect(noRevokedBy.ok).toBe(false)
    if (!noRevokedBy.ok) expect(noRevokedBy.code).toBe("MALFORMED_GRANT")
    expect(validateGrantLifecycle(makeLifecycle("g")).ok).toBe(true)
  })

  it("TEST-VAL-6:context binding — 只允许 grant 的 effective authority", () => {
    const grant = makeGrant()
    const result = createExecutionAuthorityContext({ grant, executionId: "exec-1", runtimeId: "runtime-1", enforcementClass: "admission" })
    if (!result.ok) throw new Error("context failed")
    expect(validateExecutionAuthorityContextBinding({ context: result.context, grant }).ok).toBe(true)
  })

  it("TEST-VAL-7:identity guards — caller claims 不能通过 server-derived 判定", () => {
    expect(isServerDerivedPrincipal(makePrincipal())).toBe(true)
    expect(isServerDerivedPrincipal({ principalId: "x" })).toBe(false)
    expect(isServerResolvedRepositoryIdentity(makeRepository())).toBe(true)
    expect(isServerResolvedRepositoryIdentity({ repositoryId: "x", repositoryPath: "/x", resolvedAt: T0 })).toBe(false)
    expect(isServerResolvedWorktreeIdentity(makeWorktree())).toBe(true)
    expect(isServerResolvedWorktreeIdentity({ worktreeId: "x" })).toBe(false)
  })
});
