import { describe, expect, it } from "vitest"
import {
  canonicalizeRuntimeArtifacts,
  createRuntimeArtifactManifest,
  createRuntimeSubstrateBinding,
  createRuntimeSubstrateObservation,
  validateRuntimeArtifactManifest,
  validateRuntimeSubstrateBindingLineage,
  validateRuntimeSubstrateObservation,
  validateRuntimeSubstrateObservationFreshness,
  validateRuntimeSubstratePackage,
  type RuntimeArtifactManifestV1,
  type RuntimeSubstrateBindingV1,
  type RuntimeSubstrateObservationV1,
} from "@/lib/runtime-substrate"

const A = "a".repeat(64)
const B = "b".repeat(64)
const C = "c".repeat(64)
const D = "d".repeat(64)
const OBSERVED_AT = "2026-08-25T09:00:00.000Z"
const VALID_UNTIL = "2026-08-25T10:00:00.000Z"
const NOW = "2026-08-25T09:30:00.000Z"

function manifest(): RuntimeArtifactManifestV1 {
  return createRuntimeArtifactManifest({
    runtimeId: "rakazo",
    runtimeKind: "container",
    adapterId: "rakazo",
    protocolVersion: "runtime-substrate/1",
    artifacts: [
      {
        role: "runtime-image",
        artifactType: "oci_image",
        digestAlgorithm: "sha256",
        digest: A,
        immutableRef: `rakazo/computer@sha256:${A}`,
        provenanceRefs: ["build:rakazo-v1"],
      },
      {
        role: "tool-bundle",
        artifactType: "runnable_bundle",
        digestAlgorithm: "sha256",
        digest: B,
        provenanceRefs: ["source:tool-bundle", "build:tool-bundle"],
      },
    ],
  })
}

function binding(m = manifest()): RuntimeSubstrateBindingV1 {
  return createRuntimeSubstrateBinding({
    manifestDigest: m.manifestDigest,
    executionId: "exec-substrate-1",
    dispatchId: "dispatch-substrate-1",
    runtimeId: m.runtimeId,
    executionBindingRef: "execution-binding:exec-substrate-1",
    grantId: "grant-substrate-1",
    authorityDigest: C,
    leaseId: "lease-substrate-1",
  })
}

function observation(m = manifest(), overrides: Partial<Parameters<typeof createRuntimeSubstrateObservation>[0]> = {}): RuntimeSubstrateObservationV1 {
  return createRuntimeSubstrateObservation({
    executionId: "exec-substrate-1",
    dispatchId: "dispatch-substrate-1",
    runtimeId: m.runtimeId,
    providerId: "rakazo",
    manifestDigest: m.manifestDigest,
    substrateInstanceRef: "container:sha256:instance-1",
    observedArtifacts: m.artifacts.map((artifact) => ({
      role: artifact.role,
      digestAlgorithm: "sha256" as const,
      digest: artifact.digest,
      sourceEvidenceRef: `readback:${artifact.role}`,
    })),
    ownershipState: "dcos_managed",
    ownershipEvidenceRef: "ownership:exec-substrate-1",
    observedAt: OBSERVED_AT,
    validUntil: VALID_UNTIL,
    ...overrides,
  })
}

function packageInput() {
  const m = manifest()
  const b = binding(m)
  const o = observation(m)
  return {
    manifest: m,
    binding: b,
    observation: o,
    expectedLineage: {
      manifestDigest: m.manifestDigest,
      executionId: b.executionId,
      dispatchId: b.dispatchId,
      runtimeId: b.runtimeId,
      executionBindingRef: b.executionBindingRef,
      grantId: b.grantId,
      authorityDigest: b.authorityDigest,
      leaseId: b.leaseId,
    },
    expectedSubstrateInstanceRef: o.substrateInstanceRef,
    now: NOW,
    requireManagedOwnership: true,
  }
}

describe("DCOS-RUNTIME-SUBSTRATE-IDENTITY-PRIMITIVES-1", () => {
  it("canonicalizes artifact sets deterministically regardless of input order", () => {
    const first = manifest()
    const second = createRuntimeArtifactManifest({
      runtimeId: first.runtimeId,
      runtimeKind: first.runtimeKind,
      adapterId: first.adapterId,
      protocolVersion: first.protocolVersion,
      artifacts: [...first.artifacts].reverse(),
    })

    expect(second.artifacts.map((artifact) => artifact.role)).toEqual(["runtime-image", "tool-bundle"])
    expect(second.manifestDigest).toBe(first.manifestDigest)
  })

  it("merges exact duplicate artifact identities and canonicalizes provenance refs", () => {
    const artifacts = canonicalizeRuntimeArtifacts([
      {
        role: "runtime-image",
        artifactType: "oci_image",
        digestAlgorithm: "sha256",
        digest: A,
        provenanceRefs: ["z", "a"],
      },
      {
        role: "runtime-image",
        artifactType: "oci_image",
        digestAlgorithm: "sha256",
        digest: A,
        provenanceRefs: ["b", "a"],
      },
    ])

    expect(artifacts).toHaveLength(1)
    expect(artifacts[0].provenanceRefs).toEqual(["a", "b", "z"])
  })

  it("fails closed on conflicting duplicate artifact roles", () => {
    expect(() => canonicalizeRuntimeArtifacts([
      { role: "runtime-image", artifactType: "oci_image", digestAlgorithm: "sha256", digest: A, provenanceRefs: [] },
      { role: "runtime-image", artifactType: "oci_image", digestAlgorithm: "sha256", digest: B, provenanceRefs: [] },
    ])).toThrow(/conflicting duplicate artifact role/)
  })

  it("changes manifest digest when immutable artifact identity changes", () => {
    const first = manifest()
    const second = createRuntimeArtifactManifest({
      runtimeId: first.runtimeId,
      runtimeKind: first.runtimeKind,
      adapterId: first.adapterId,
      protocolVersion: first.protocolVersion,
      artifacts: first.artifacts.map((artifact) => artifact.role === "runtime-image" ? { ...artifact, digest: D } : artifact),
    })
    expect(second.manifestDigest).not.toBe(first.manifestDigest)
  })

  it.each([
    ["mutable image tag", "image_tag"],
    ["runtime version", "runtime_version"],
    ["filesystem path", "filesystem_path"],
    ["process name", "process_name"],
    ["git commit alone", "source_commit"],
    ["container id", "container_id"],
    ["Vol node id", "node_id"],
    ["Harness ownership marker", "ownership_marker"],
    ["Edge model tag", "model_tag"],
  ])("rejects %s as an artifact identity type", (_label, artifactType) => {
    expect(() => validateRuntimeArtifactManifest({
      schemaVersion: 1,
      runtimeId: "runtime-1",
      runtimeKind: "test",
      artifacts: [{
        role: "runtime",
        artifactType,
        digestAlgorithm: "sha256",
        digest: A,
        provenanceRefs: [],
      }],
      manifestDigest: A,
    })).toThrow(/unsupported artifactType/)
  })

  it("rejects source inventory as the sole runtime identity even with an exact Git ref", () => {
    expect(() => createRuntimeArtifactManifest({
      runtimeId: "local-process-runtime",
      runtimeKind: "local-process",
      artifacts: [{
        role: "runtime-source",
        artifactType: "source_inventory",
        digestAlgorithm: "sha256",
        digest: A,
        immutableRef: "git:deadbeef",
        provenanceRefs: ["source:reviewed"],
      }],
    })).toThrow(/requires at least one execution artifact identity.*source_inventory is provenance only/)
  })

  it("accepts source provenance when a runnable artifact identity is also present", () => {
    const m = createRuntimeArtifactManifest({
      runtimeId: "local-process-runtime",
      runtimeKind: "local-process",
      artifacts: [
        {
          role: "runtime-source",
          artifactType: "source_inventory",
          digestAlgorithm: "sha256",
          digest: A,
          immutableRef: "git:deadbeef",
          provenanceRefs: ["source:reviewed"],
        },
        {
          role: "runtime-bundle",
          artifactType: "runnable_bundle",
          digestAlgorithm: "sha256",
          digest: B,
          provenanceRefs: ["build:source-to-bundle"],
        },
      ],
    })

    expect(validateRuntimeArtifactManifest(m)).toEqual(m)
    expect(m.artifacts.map((artifact) => artifact.artifactType)).toEqual(["runnable_bundle", "source_inventory"])
  })

  it("rejects missing, malformed and unsupported artifact digests", () => {
    expect(() => canonicalizeRuntimeArtifacts([
      { role: "runtime", artifactType: "executable_binary", digestAlgorithm: "sha256", digest: "not-a-digest", provenanceRefs: [] },
    ])).toThrow(/SHA-256 hex digest/)

    expect(() => canonicalizeRuntimeArtifacts([
      { role: "runtime", artifactType: "executable_binary", digestAlgorithm: "sha512", digest: A, provenanceRefs: [] },
    ])).toThrow(/digestAlgorithm must be sha256/)
  })

  it("strictly validates manifest shape and digest", () => {
    const m = manifest()
    expect(validateRuntimeArtifactManifest(m)).toEqual(m)
    expect(() => validateRuntimeArtifactManifest({ ...m, unexpected: true })).toThrow(/unknown field unexpected/)
    expect(() => validateRuntimeArtifactManifest({ ...m, manifestDigest: D })).toThrow(/manifest digest mismatch/)
  })

  it("creates a binding that binds both grant instance and authority semantics", () => {
    const b = binding()
    expect(b.grantId).toBe("grant-substrate-1")
    expect(b.authorityDigest).toBe(C)
    expect(b.leaseId).toBe("lease-substrate-1")
    expect((b as Record<string, unknown>).canInvokeProvider).toBeUndefined()
    expect((b as Record<string, unknown>).canCreateExecution).toBeUndefined()
  })

  it("fails lineage validation on wrong grantId or authorityDigest", () => {
    const m = manifest()
    const b = binding(m)
    const expected = {
      manifestDigest: m.manifestDigest,
      executionId: b.executionId,
      dispatchId: b.dispatchId,
      runtimeId: b.runtimeId,
      executionBindingRef: b.executionBindingRef,
      grantId: b.grantId,
      authorityDigest: b.authorityDigest,
      leaseId: b.leaseId,
    }

    expect(() => validateRuntimeSubstrateBindingLineage(b, { ...expected, grantId: "different-grant" })).toThrow(/grantId/)
    expect(() => validateRuntimeSubstrateBindingLineage(b, { ...expected, authorityDigest: D })).toThrow(/authorityDigest/)
  })

  it("fails lineage validation on a lease mismatch and never treats lease as authority", () => {
    const m = manifest()
    const b = binding(m)
    expect(() => validateRuntimeSubstrateBindingLineage(b, {
      manifestDigest: m.manifestDigest,
      executionId: b.executionId,
      dispatchId: b.dispatchId,
      runtimeId: b.runtimeId,
      executionBindingRef: b.executionBindingRef,
      grantId: b.grantId,
      authorityDigest: b.authorityDigest,
      leaseId: "different-lease",
    })).toThrow(/leaseId/)
    expect((b as Record<string, unknown>).canPerformExternalWrite).toBeUndefined()
  })

  it("creates observation evidence as observed-only and never final truth", () => {
    const o = observation()
    expect(o.trustLevel).toBe("observed")
    expect(o.finalTruthAuthority).toBe(false)
    expect((o as Record<string, unknown>).canFinalize).toBeUndefined()
  })

  it("rejects attempts to elevate observation trust or final truth authority", () => {
    const o = observation()
    expect(() => validateRuntimeSubstrateObservation({ ...o, trustLevel: "verified" })).toThrow(/trustLevel must be observed/)
    expect(() => validateRuntimeSubstrateObservation({ ...o, finalTruthAuthority: true })).toThrow(/finalTruthAuthority must be false/)
  })

  it("rejects stale and future-dated observations when freshness is invoked", () => {
    const m = manifest()
    const stale = observation(m, { observedAt: "2026-08-25T08:00:00.000Z", validUntil: "2026-08-25T09:00:00.000Z" })
    const future = observation(m, { observedAt: "2026-08-25T10:00:00.000Z", validUntil: "2026-08-25T11:00:00.000Z" })
    expect(() => validateRuntimeSubstrateObservationFreshness(stale, NOW)).toThrow(/stale/)
    expect(() => validateRuntimeSubstrateObservationFreshness(future, NOW)).toThrow(/future-dated/)
  })

  it("requires execution-scoped dispatch lineage for dcos_managed ownership", () => {
    const m = manifest()
    expect(() => createRuntimeSubstrateObservation({
      executionId: "exec-substrate-1",
      runtimeId: m.runtimeId,
      manifestDigest: m.manifestDigest,
      substrateInstanceRef: "container:1",
      observedArtifacts: [{ role: "runtime-image", digestAlgorithm: "sha256", digest: A, sourceEvidenceRef: "inspect:1" }],
      ownershipState: "dcos_managed",
      ownershipEvidenceRef: "ownership:1",
      observedAt: OBSERVED_AT,
      validUntil: VALID_UNTIL,
    })).toThrow(/requires execution-scoped dispatchId/)
  })

  it("allows foreign observation without claiming destructive lifecycle ownership", () => {
    const m = manifest()
    const o = createRuntimeSubstrateObservation({
      executionId: "exec-foreign-1",
      runtimeId: m.runtimeId,
      manifestDigest: m.manifestDigest,
      substrateInstanceRef: "ollama:local",
      observedArtifacts: m.artifacts.map((artifact) => ({
        role: artifact.role,
        digestAlgorithm: "sha256",
        digest: artifact.digest,
        sourceEvidenceRef: `readback:${artifact.role}`,
      })),
      ownershipState: "foreign",
      ownershipEvidenceRef: "ownership:external-user-managed",
      observedAt: OBSERVED_AT,
      validUntil: VALID_UNTIL,
    })
    expect(o.ownershipState).toBe("foreign")
    expect((o as Record<string, unknown>).canStop).toBeUndefined()
    expect((o as Record<string, unknown>).canTakeover).toBeUndefined()
  })

  it("accepts an exact intended/binding/observed package", () => {
    const validated = validateRuntimeSubstratePackage(packageInput())
    expect(validated.observation.ownershipState).toBe("dcos_managed")
    expect(validated.manifest.manifestDigest).toBe(validated.binding.manifestDigest)
  })

  it("fails closed when an observed artifact digest mismatches", () => {
    const input = packageInput()
    const m = input.manifest
    input.observation = observation(m, {
      observedArtifacts: m.artifacts.map((artifact) => ({
        role: artifact.role,
        digestAlgorithm: "sha256",
        digest: artifact.role === "runtime-image" ? D : artifact.digest,
        sourceEvidenceRef: `readback:${artifact.role}`,
      })),
    })
    expect(() => validateRuntimeSubstratePackage(input)).toThrow(/observed artifact digest mismatch/)
  })

  it("fails closed on missing or unexpected observed artifacts", () => {
    const missing = packageInput()
    missing.observation = observation(missing.manifest, {
      observedArtifacts: [{ role: "runtime-image", digestAlgorithm: "sha256", digest: A, sourceEvidenceRef: "inspect:image" }],
    })
    expect(() => validateRuntimeSubstratePackage(missing)).toThrow(/artifact set mismatch/)

    const extra = packageInput()
    extra.observation = observation(extra.manifest, {
      observedArtifacts: [
        ...extra.manifest.artifacts.map((artifact) => ({ role: artifact.role, digestAlgorithm: "sha256" as const, digest: artifact.digest, sourceEvidenceRef: `readback:${artifact.role}` })),
        { role: "unexpected", digestAlgorithm: "sha256", digest: D, sourceEvidenceRef: "readback:unexpected" },
      ],
    })
    expect(() => validateRuntimeSubstratePackage(extra)).toThrow(/artifact set mismatch|unexpected observed artifact/)
  })

  it("fails closed on manifest, execution, dispatch and runtime linkage drift", () => {
    const base = packageInput()
    const otherManifest = createRuntimeArtifactManifest({
      runtimeId: "other-runtime",
      runtimeKind: "container",
      artifacts: [{ role: "runtime-image", artifactType: "oci_image", digestAlgorithm: "sha256", digest: D, provenanceRefs: [] }],
    })

    expect(() => validateRuntimeSubstratePackage({ ...base, observation: observation(base.manifest, { executionId: "other-exec" }) })).toThrow(/execution mismatch/)
    expect(() => validateRuntimeSubstratePackage({ ...base, observation: observation(base.manifest, { dispatchId: "other-dispatch" }) })).toThrow(/dispatch mismatch/)
    expect(() => validateRuntimeSubstratePackage({ ...base, observation: observation(base.manifest, { runtimeId: "other-runtime" }) })).toThrow(/runtime mismatch/)
    expect(() => validateRuntimeSubstratePackage({ ...base, manifest: otherManifest })).toThrow(/manifest\/binding mismatch/)
  })

  it("fails managed-required validation for foreign or unknown ownership", () => {
    const foreign = packageInput()
    foreign.observation = observation(foreign.manifest, { ownershipState: "foreign" })
    expect(() => validateRuntimeSubstratePackage(foreign)).toThrow(/managed ownership required/)

    const unknown = packageInput()
    unknown.observation = observation(unknown.manifest, { ownershipState: "unknown" })
    expect(() => validateRuntimeSubstratePackage(unknown)).toThrow(/managed ownership required/)
  })

  it("rejects substrate instance substitution against the pinned instance", () => {
    const input = packageInput()
    input.observation = observation(input.manifest, { substrateInstanceRef: "container:sha256:replacement" })
    expect(() => validateRuntimeSubstratePackage(input)).toThrow(/substrate instance mismatch/)
  })

  it("maps MCP-style source/build/runnable provenance without granting authority", () => {
    const mcp = createRuntimeArtifactManifest({
      runtimeId: "dcos-mcp",
      runtimeKind: "local-process",
      artifacts: [
        {
          role: "runnable-bundle",
          artifactType: "runnable_bundle",
          digestAlgorithm: "sha256",
          digest: A,
          provenanceRefs: ["source-digest:44616f69", "build-contract:e3b396c8"],
        },
        {
          role: "source-inventory",
          artifactType: "source_inventory",
          digestAlgorithm: "sha256",
          digest: B,
          immutableRef: "git:fabf8a4ac44da1282ed6966cd64e4903118220ef",
          provenanceRefs: ["reviewed-source"],
        },
      ],
    })
    expect(mcp.artifacts.map((artifact) => artifact.artifactType)).toEqual(["runnable_bundle", "source_inventory"])
    expect((mcp as Record<string, unknown>).canInvokeProvider).toBeUndefined()
    expect((mcp as Record<string, unknown>).finalTruthAuthority).toBeUndefined()
  })

  it("manifest and lease evidence never become execution authority primitives", () => {
    const m = manifest()
    const b = binding(m)
    for (const record of [m as Record<string, unknown>, b as Record<string, unknown>]) {
      expect(record.canInvokeProvider).toBeUndefined()
      expect(record.canCreateExecution).toBeUndefined()
      expect(record.canPerformExternalWrite).toBeUndefined()
      expect(record.canActivateCanary).toBeUndefined()
      expect(record.canFinalize).toBeUndefined()
      expect(record.finalTruthAuthority).toBeUndefined()
    }
  })
})
