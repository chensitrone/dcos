import type { CapabilityProjection } from "@/lib/execution-binding/projection"

/** Minimal valid projection for tests that construct ExecutionRequest literals. */
/** Projection that also grants repository-wide filesystem.write (harness artifact tests). */
export function fixtureWriteProjection(overrides: Partial<CapabilityProjection> = {}): CapabilityProjection {
  return {
    version: "v1",
    authorityGrantId: "grant-fixture-write",
    authorityDigest: "b".repeat(64),
    effectiveCapabilities: ["filesystem.read", "filesystem.write"],
    allowed: [
      { capability: "filesystem.read", allowedScopes: [{ kind: "repository-wide" }] },
      { capability: "filesystem.write", allowedScopes: [{ kind: "repository-wide" }] },
    ],
    deniedCapabilities: [],
    reason: "test fixture write projection",
    overlayRole: "defense-in-depth-narrowing",
    ...overrides,
  }
}

export function fixtureProjection(overrides: Partial<CapabilityProjection> = {}): CapabilityProjection {
  return {
    version: "v1",
    authorityGrantId: "grant-fixture",
    authorityDigest: "a".repeat(64),
    effectiveCapabilities: ["filesystem.read"],
    allowed: [{ capability: "filesystem.read", allowedScopes: [{ kind: "repository-wide" }] }],
    deniedCapabilities: [],
    reason: "test fixture projection",
    overlayRole: "defense-in-depth-narrowing",
    ...overrides,
  }
}