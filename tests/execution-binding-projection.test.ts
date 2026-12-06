import { describe, expect, it } from "vitest"

import { canonicalScopeKey } from "@/lib/authority/path"
import { cpath } from "./helpers/authority-fixtures"
import type { AuthorityCapability, ExecutionAuthorityContext } from "@/lib/authority/types"
import { buildCapabilityProjection, type CapabilityProjection } from "@/lib/execution-binding/projection"
import { classifyRuntimeEvidence, executeUnderProjection } from "@/lib/execution-binding/runtime-gate"

const GRANT_ID = "grant-c"
const DIGEST = "a".repeat(64)

function context(overrides: Partial<ExecutionAuthorityContext> = {}): ExecutionAuthorityContext {
  const base: ExecutionAuthorityContext = {
    version: 1,
    executionId: "exec-c",
    grantId: GRANT_ID,
    authorityDigest: DIGEST,
    requestKey: "request-1",
    principalId: "principal-1",
    actorId: "actor-1",
    repository: { repositoryId: "repo-1", repositoryPath: "/srv/repos/dcos", resolvedAt: "2026-08-22T04:00:00.000Z", resolutionSource: "server" },
    worktree: { worktreeId: "worktree-1", worktreePath: "/srv/worktrees/wt-1", repositoryId: "repo-1", baseCommit: "abc123def4567890abcdef1234567890abcdef12", resolvedAt: "2026-08-22T04:00:00.000Z", resolutionSource: "server" },
    effectiveCapabilities: ["filesystem.read", "filesystem.write"],
    resourceScopes: [{ kind: "directory", prefix: cpath("src") }, { kind: "file", path: cpath("README.md") }],
    issuedAt: "2026-08-22T04:00:00.000Z",
    expiresAt: "2026-08-22T05:00:00.000Z",
    policyProvenance: "authority-policy-test/v1",
    runtimeId: "deepseek-harness",
    enforcementClass: "dispatch",
    ...overrides,
  }
  return base
}

function allowedCaps(projection: CapabilityProjection): AuthorityCapability[] {
  return projection.allowed.map((entry) => entry.capability)
}

function scopeKeys(projection: CapabilityProjection, capability: AuthorityCapability): string[] {
  const entry = projection.allowed.find((candidate) => candidate.capability === capability)
  return entry ? entry.allowedScopes.map(canonicalScopeKey) : []
}

describe("runtime projection boundary (Phase C)", () => {
  it("exact projection: effective capabilities + allowed scopes + identity/digest preserved", () => {
    const result = buildCapabilityProjection({ context: context() })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const p = result.projection
    expect(p.authorityGrantId).toBe(GRANT_ID)
    expect(p.authorityDigest).toBe(DIGEST)
    expect(p.overlayRole).toBe("defense-in-depth-narrowing")
    expect([...p.effectiveCapabilities].sort()).toEqual(["filesystem.read", "filesystem.write"])
    expect(allowedCaps(p).sort()).toEqual(["filesystem.read", "filesystem.write"])
    expect(p.deniedCapabilities).toEqual([])
    expect(scopeKeys(p, "filesystem.read")).toEqual(["README.md", "src/**"])
    expect(p.reason.length).toBeGreaterThan(0)
  })

  it("narrowing: excluded capability lands in deniedCapabilities and leaves allowed", () => {
    const result = buildCapabilityProjection({
      context: context(),
      narrowing: { allowedCapabilities: ["filesystem.read"] },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const p = result.projection
    expect(allowedCaps(p)).toEqual(["filesystem.read"])
    expect(p.deniedCapabilities).toEqual([{ capability: "filesystem.write", reason: "excluded by narrowing allowlist" }])
    // effective capabilities still list the full grant (runtime allowlist view)
    expect(p.effectiveCapabilities).toContain("filesystem.write")
  })

  it("expansion rejected: unrequested/un-granted capabilities and scopes never appear", () => {
    const result = buildCapabilityProjection({
      context: context(),
      narrowing: { allowedCapabilities: ["filesystem.read", "filesystem.write", "network.connect", "process.execute"] },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const p = result.projection
    // network.connect / process.execute are NOT granted → must not appear in allowed
    expect(allowedCaps(p)).not.toContain("network.connect")
    expect(allowedCaps(p)).not.toContain("process.execute")
    // every allowed capability ⊆ effective capabilities
    for (const capability of allowedCaps(p)) {
      expect(p.effectiveCapabilities).toContain(capability)
    }
    // every allowed scope ⊆ grant scopes (canonical key subset)
    const grantedKeys = new Set(context().resourceScopes.map(canonicalScopeKey))
    for (const entry of p.allowed) {
      for (const key of entry.allowedScopes.map(canonicalScopeKey)) {
        expect(grantedKeys.has(key)).toBe(true)
      }
    }
  })

  it("empty projection is a deny — never an empty overlay; providerInvocationCount = 0", async () => {
    const built = buildCapabilityProjection({ context: context(), narrowing: { allowedCapabilities: [] } })
    expect(built.ok).toBe(false)
    if (built.ok) return
    expect(built.code).toBe("EMPTY_PROJECTION")

    let invoked = false
    const gate = await executeUnderProjection({
      context: context(),
      narrowing: { allowedCapabilities: [] },
      invoke: async () => {
        invoked = true
        return { outcome: "succeeded" }
      },
    })
    expect(invoked).toBe(false)
    expect(gate).toMatchObject({ ok: false, kind: "denied", reasonCode: "EMPTY_PROJECTION", providerInvocationCount: 0, autoRetryAllowed: false })
  })

  it("denied capability: scopeFilter removing every scope denies the capability", () => {
    const result = buildCapabilityProjection({
      context: context(),
      narrowing: { scopeFilter: (capability) => !(capability === "filesystem.write") },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const p = result.projection
    expect(allowedCaps(p)).toContain("filesystem.read")
    expect(allowedCaps(p)).not.toContain("filesystem.write")
    expect(p.deniedCapabilities.some((d) => d.capability === "filesystem.write")).toBe(true)
  })

  it("runtime receives projection ONLY — no grant/context fields leak", async () => {
    let received: unknown = null
    const gate = await executeUnderProjection({
      context: context(),
      invoke: async (projection) => {
        received = projection
        return { outcome: "succeeded", evidence: [{ summary: "agent ran" }] }
      },
    })
    expect(gate.ok).toBe(true)
    const p = received as CapabilityProjection
    expect(p).toBeDefined()
    expect(p.authorityGrantId).toBe(GRANT_ID)
    expect(p.authorityDigest).toBe(DIGEST)
    // projection surface only — context-only fields must not leak
    for (const forbidden of ["requestKey", "principalId", "actorId", "repository", "worktree", "issuedAt", "expiresAt", "policyProvenance", "authority", "executionId"]) {
      expect(Object.keys(p)).not.toContain(forbidden)
    }
  })

  it("evidence stays supporting_runtime_receipt: observed, finalTruthAuthority=false", async () => {
    const gate = await executeUnderProjection({
      context: context(),
      invoke: async () => ({ outcome: "succeeded", evidence: [{ summary: "AgentComplete", rawRef: "ref-1" }] }),
    })
    expect(gate.ok).toBe(true)
    if (!gate.ok) return
    expect(gate.outcome).toBe("succeeded")
    expect(gate.evidence.length).toBe(1)
    expect(gate.evidence[0]).toMatchObject({ kind: "supporting_runtime_receipt", trustLevel: "observed", finalTruthAuthority: false, summary: "AgentComplete", rawRef: "ref-1" })
  })

  it("evidence truth escalation is denied (finalTruthAuthority=true / verified)", async () => {
    const gate = await executeUnderProjection({
      context: context(),
      invoke: async () => ({ outcome: "succeeded", evidence: [{ summary: "completed", finalTruthAuthority: true }] }),
    })
    expect(gate).toMatchObject({ ok: false, kind: "denied", reasonCode: "evidence_truth_escalation", providerInvocationCount: 1, autoRetryAllowed: false })

    const classified = classifyRuntimeEvidence([{ summary: "x", trustLevel: "verified" }])
    expect(classified.ok).toBe(false)
  })

  it("UNKNOWN semantics: throw or unknown outcome → outcome_uncertain, no auto retry, invoke once", async () => {
    let calls = 0
    const thrown = await executeUnderProjection({
      context: context(),
      invoke: async () => {
        calls += 1
        throw new Error("connection lost")
      },
    })
    expect(thrown).toMatchObject({ ok: false, kind: "outcome_uncertain", providerInvocationCount: 1, autoRetryAllowed: false })
    expect(calls).toBe(1)

    let calls2 = 0
    const unknown = await executeUnderProjection({
      context: context(),
      invoke: async () => {
        calls2 += 1
        return { outcome: "unknown" as const }
      },
    })
    expect(unknown).toMatchObject({ ok: false, kind: "outcome_uncertain", providerInvocationCount: 1, autoRetryAllowed: false })
    expect(calls2).toBe(1)
  })

  it("malformed context fails closed (MALFORMED_CONTEXT)", () => {
    const bad = buildCapabilityProjection({ context: { version: 1, grantId: "", authorityDigest: "", executionId: "" } as unknown as ExecutionAuthorityContext })
    expect(bad).toMatchObject({ ok: false, code: "MALFORMED_CONTEXT" })
    const none = buildCapabilityProjection({ context: context({ effectiveCapabilities: [] }) })
    expect(none).toMatchObject({ ok: false, code: "MALFORMED_CONTEXT" })
  })
})