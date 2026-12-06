import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import type { ExecutionAuthorityContext } from "@/lib/authority/types"
import { createDispatchExecutionBindingRefValidator } from "@/lib/execution-binding/dispatch-gate"
import { AuthorityDecisionEvidenceStore } from "@/lib/execution-binding/evidence"
import { dispatchExecution, dispatchIdFor } from "@/lib/execution-dispatch/lifecycle"
import { DispatchStore } from "@/lib/execution-dispatch/store"
import type { DispatchExecutionBindingRefValidator, DispatchGrantValidator, DispatchSubstrateVerification } from "@/lib/execution-dispatch/types"
import type { RuntimeInvocationBinding } from "@/lib/execution-dispatch/integrity"
import type { ExecutionModelBinding } from "@/lib/model-router/types"
import type { ExecutionResult } from "@/lib/execution-router/types"
import { RuntimeEvidenceFacetStore } from "@/lib/runtime-evidence"
import {
  createRuntimeArtifactManifest,
  createRuntimeSubstrateBinding,
  createRuntimeSubstrateObservation,
  type RuntimeArtifactManifestV1,
  type RuntimeSubstrateBindingV1,
  type RuntimeSubstrateObservationV1,
} from "@/lib/runtime-substrate"

const NOW_ISO = "2026-08-25T12:00:00.000Z"
const NOW = () => new Date(NOW_ISO)
const A = "a".repeat(64)
const B = "b".repeat(64)
const C = "c".repeat(64)
const TASK = "DCOS-RUNTIME-SUBSTRATE-VERIFICATION-WIRING-1"
const EXECUTION_BINDING_REF = "execution-binding:substrate-wiring-1"
const SUBSTRATE_INSTANCE_REF = "substrate-instance:runtime-1"
const LEASE_ID = "lease-substrate-wiring-1"

const EXEC = {
  executionId: "exec-substrate-wiring-1",
  taskId: TASK,
  attemptNumber: 1,
  runtimeId: "deepseek-harness",
  modelPlanId: "plan-substrate-wiring-1",
  modelId: "deepseek-harness-default",
  providerId: "deepseek",
}

const MODEL_BINDING: ExecutionModelBinding = {
  version: 1,
  executionId: EXEC.executionId,
  runtimePlanId: "runtime-plan-substrate-wiring-1",
  modelPlanId: EXEC.modelPlanId,
  runtimeId: EXEC.runtimeId,
  modelId: EXEC.modelId,
  provider: "deepseek",
  modelDescriptorVersion: 1,
  requirementsDigest: C,
  policyVersion: "v1",
  createdAt: NOW_ISO,
  providerFailureDomainId: "deepseek",
}

const INVOCATION: RuntimeInvocationBinding = {
  executionId: EXEC.executionId,
  runtimeId: EXEC.runtimeId,
  modelId: "runtime-default",
  providerId: "deepseek",
}

const GRANT_BINDING = { grantId: "grant-substrate-wiring-1", authorityDigest: C }
const VALIDATE_GRANT_OK: DispatchGrantValidator = async () => ({ ok: true, context: {} as ExecutionAuthorityContext })
const VALIDATE_GRANT_DENY: DispatchGrantValidator = async () => ({ ok: false, reason: "grant_denied", detail: "injected grant denial" })
const VALIDATE_BINDING_REF_OK: DispatchExecutionBindingRefValidator = async (input) => input.executionBindingRef === EXECUTION_BINDING_REF
  ? { ok: true }
  : { ok: false, reason: "execution_binding_ref_invalid", detail: "unexpected execution binding ref" }

function makeStore(): { store: DispatchStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "dcos-substrate-wiring-"))
  return { store: new DispatchStore(root), root }
}

function successResult(): ExecutionResult {
  return {
    executionId: EXEC.executionId,
    runtimeId: EXEC.runtimeId,
    status: "succeeded",
    evidence: [{ type: "file", summary: "result.txt", trustLevel: "verified" }],
  }
}

function makeInvoke(counter: { n: number }) {
  return async () => {
    counter.n += 1
    return successResult()
  }
}

type PackageOverrides = {
  runtimeId?: string
  executionId?: string
  dispatchId?: string
  executionBindingRef?: string
  grantId?: string
  authorityDigest?: string
  leaseId?: string | null
  ownershipState?: "dcos_managed" | "foreign" | "unknown"
  substrateInstanceRef?: string
  observedDigest?: string
  observedAt?: string
  validUntil?: string
}

function makePackage(overrides: PackageOverrides = {}): {
  manifest: RuntimeArtifactManifestV1
  binding: RuntimeSubstrateBindingV1
  observation: RuntimeSubstrateObservationV1
} {
  const runtimeId = overrides.runtimeId ?? EXEC.runtimeId
  const executionId = overrides.executionId ?? EXEC.executionId
  const dispatchId = overrides.dispatchId ?? dispatchIdFor(EXEC)
  const manifest = createRuntimeArtifactManifest({
    runtimeId,
    runtimeKind: "local-process",
    artifacts: [{
      role: "runtime-bundle",
      artifactType: "runnable_bundle",
      digestAlgorithm: "sha256",
      digest: A,
      provenanceRefs: ["build:deterministic-test"],
    }],
  })
  const leaseId = overrides.leaseId === null ? undefined : overrides.leaseId ?? LEASE_ID
  const binding = createRuntimeSubstrateBinding({
    manifestDigest: manifest.manifestDigest,
    executionId,
    dispatchId,
    runtimeId,
    executionBindingRef: overrides.executionBindingRef ?? EXECUTION_BINDING_REF,
    grantId: overrides.grantId ?? GRANT_BINDING.grantId,
    authorityDigest: overrides.authorityDigest ?? GRANT_BINDING.authorityDigest,
    ...(leaseId !== undefined ? { leaseId } : {}),
  })
  const observation = createRuntimeSubstrateObservation({
    executionId,
    dispatchId,
    runtimeId,
    providerId: "deepseek",
    manifestDigest: manifest.manifestDigest,
    substrateInstanceRef: overrides.substrateInstanceRef ?? SUBSTRATE_INSTANCE_REF,
    observedArtifacts: [{
      role: "runtime-bundle",
      digestAlgorithm: "sha256",
      digest: overrides.observedDigest ?? A,
      sourceEvidenceRef: "readback:runtime-bundle",
    }],
    ownershipState: overrides.ownershipState ?? "dcos_managed",
    ownershipEvidenceRef: "ownership:execution-scoped",
    observedAt: overrides.observedAt ?? "2026-08-25T11:59:00.000Z",
    validUntil: overrides.validUntil ?? "2026-08-25T12:10:00.000Z",
  })
  return { manifest, binding, observation }
}

function verification(
  pkg = makePackage(),
  overrides: Partial<DispatchSubstrateVerification> = {},
): DispatchSubstrateVerification {
  return {
    required: true,
    package: pkg,
    expectedManifestDigest: pkg.manifest.manifestDigest,
    expectedExecutionBindingRef: EXECUTION_BINDING_REF,
    validateExecutionBindingRef: VALIDATE_BINDING_REF_OK,
    expectedLeaseId: LEASE_ID,
    expectedSubstrateInstanceRef: SUBSTRATE_INSTANCE_REF,
    ...overrides,
  }
}

async function run(input: {
  substrateVerification?: DispatchSubstrateVerification
  validateGrant?: DispatchGrantValidator
  runtimeEvidence?: Parameters<typeof dispatchExecution>[0]["runtimeEvidence"]
  counter?: { n: number }
}) {
  const { store, root } = makeStore()
  const counter = input.counter ?? { n: 0 }
  try {
    const result = await dispatchExecution({
      store,
      execution: EXEC,
      binding: MODEL_BINDING,
      invocation: INVOCATION,
      grantBinding: GRANT_BINDING,
      validateGrant: input.validateGrant ?? VALIDATE_GRANT_OK,
      substrateVerification: input.substrateVerification,
      invoke: makeInvoke(counter),
      runtimeEvidence: input.runtimeEvidence,
      now: NOW,
    })
    return { result, counter }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("DCOS-RUNTIME-SUBSTRATE-VERIFICATION-WIRING-1", () => {
  it("keeps a valid substrate package subordinate to the existing grant gate", async () => {
    const counter = { n: 0 }
    const { result } = await run({
      substrateVerification: verification(),
      validateGrant: VALIDATE_GRANT_DENY,
      counter,
    })
    expect(result).toMatchObject({ kind: "grant_binding_conflict", reason: "grant_denied" })
    expect(counter.n).toBe(0)
  })

  it("fails closed when substrate verification is required but the package is missing", async () => {
    const counter = { n: 0 }
    const { result } = await run({
      substrateVerification: {
        required: true,
        expectedManifestDigest: A,
        expectedExecutionBindingRef: EXECUTION_BINDING_REF,
      },
      counter,
    })
    expect(result).toMatchObject({ kind: "substrate_verification_conflict", reason: "substrate_package_missing" })
    expect(counter.n).toBe(0)
  })

  it("fails closed when the execution-binding ref cannot be independently reloaded", async () => {
    const counter = { n: 0 }
    const pkg = makePackage()
    const { result } = await run({
      substrateVerification: verification(pkg, { validateExecutionBindingRef: undefined }),
      counter,
    })
    expect(result).toMatchObject({
      kind: "substrate_verification_conflict",
      reason: "substrate_execution_binding_validator_missing",
    })
    expect(counter.n).toBe(0)
  })

  it("converts a throwing execution-binding ref validator into a structured substrate conflict", async () => {
    const counter = { n: 0 }
    const throwingValidator: DispatchExecutionBindingRefValidator = async () => {
      throw new Error("binding-store-corrupt")
    }
    const { result } = await run({
      substrateVerification: verification(makePackage(), {
        validateExecutionBindingRef: throwingValidator,
      }),
      counter,
    })
    expect(result).toMatchObject({
      kind: "substrate_verification_conflict",
      reason: "substrate_execution_binding_validation_error",
    })
    expect(counter.n).toBe(0)
  })

  it("converts corrupt durable execution-binding evidence into a structured substrate conflict", async () => {
    const evidenceRoot = mkdtempSync(join(tmpdir(), "dcos-substrate-corrupt-binding-evidence-"))
    const corruptRef = "d".repeat(64)
    try {
      mkdirSync(join(evidenceRoot, "decisions"), { recursive: true })
      writeFileSync(join(evidenceRoot, "decisions", corruptRef + ".json"), "{not-json", "utf8")
      const evidenceStore = new AuthorityDecisionEvidenceStore(evidenceRoot)
      const validator = createDispatchExecutionBindingRefValidator(evidenceStore)
      const counter = { n: 0 }
      const { result } = await run({
        substrateVerification: verification(makePackage({ executionBindingRef: corruptRef }), {
          expectedExecutionBindingRef: corruptRef,
          validateExecutionBindingRef: validator,
        }),
        counter,
      })
      expect(result).toMatchObject({
        kind: "substrate_verification_conflict",
        reason: "substrate_execution_binding_validation_error",
      })
      expect(counter.n).toBe(0)
    } finally {
      rmSync(evidenceRoot, { recursive: true, force: true })
    }
  })

  it("reloads the existing authorized execution-binding evidence instead of trusting a self-declared ref", async () => {
    const evidenceRoot = mkdtempSync(join(tmpdir(), "dcos-substrate-binding-evidence-"))
    try {
      const evidenceStore = new AuthorityDecisionEvidenceStore(evidenceRoot)
      const evidence = await evidenceStore.append({
        version: 1,
        outcome: "AUTHORIZED",
        grantId: GRANT_BINDING.grantId,
        authorityDigest: GRANT_BINDING.authorityDigest,
        executionId: EXEC.executionId,
        principalId: "principal-substrate-wiring",
        actorId: "actor-substrate-wiring",
        repositoryId: "repo-substrate-wiring",
        worktreeId: "worktree-substrate-wiring",
        at: NOW_ISO,
      })
      const validator = createDispatchExecutionBindingRefValidator(evidenceStore)
      const validPackage = makePackage({ executionBindingRef: evidence.evidenceId })
      const valid = await run({
        substrateVerification: verification(validPackage, {
          expectedExecutionBindingRef: evidence.evidenceId,
          validateExecutionBindingRef: validator,
        }),
      })
      expect(valid.result.kind).toBe("observed")
      expect(valid.counter.n).toBe(1)

      const forgedRef = "f".repeat(64)
      const forgedPackage = makePackage({ executionBindingRef: forgedRef })
      const forgedCounter = { n: 0 }
      const forged = await run({
        substrateVerification: verification(forgedPackage, {
          expectedExecutionBindingRef: forgedRef,
          validateExecutionBindingRef: validator,
        }),
        counter: forgedCounter,
      })
      expect(forged.result).toMatchObject({
        kind: "substrate_verification_conflict",
        reason: "execution_binding_ref_not_found",
      })
      expect(forgedCounter.n).toBe(0)
    } finally {
      rmSync(evidenceRoot, { recursive: true, force: true })
    }
  })

  it("accepts exact trusted lineage and invokes the provider once", async () => {
    const counter = { n: 0 }
    const { result } = await run({ substrateVerification: verification(), counter })
    expect(result.kind).toBe("observed")
    expect(counter.n).toBe(1)
  })

  it("preserves the legacy non-required path when no substrate gate is configured", async () => {
    const counter = { n: 0 }
    const { result } = await run({ counter })
    expect(result.kind).toBe("observed")
    expect(counter.n).toBe(1)
  })

  it("rejects source_inventory as the sole runnable identity after wiring", () => {
    expect(() => createRuntimeArtifactManifest({
      runtimeId: EXEC.runtimeId,
      runtimeKind: "local-process",
      artifacts: [{
        role: "runtime-source",
        artifactType: "source_inventory",
        digestAlgorithm: "sha256",
        digest: A,
        immutableRef: "git:deadbeef",
        provenanceRefs: [],
      }],
    })).toThrow(/source_inventory is provenance only/)
  })

  it.each([
    ["trusted manifest", verification(makePackage(), { expectedManifestDigest: B }), /manifestDigest/],
    ["execution id", verification(makePackage({ executionId: "other-execution" })), /executionId/],
    ["dispatch id", verification(makePackage({ dispatchId: "other-dispatch" })), /dispatchId/],
    ["runtime id", verification(makePackage({ runtimeId: "other-runtime" })), /runtimeId/],
    ["execution binding ref", verification(makePackage({ executionBindingRef: "execution-binding:other" })), /executionBindingRef/],
    ["grant id", verification(makePackage({ grantId: "grant-other" })), /grantId/],
    ["authority digest", verification(makePackage({ authorityDigest: B })), /authorityDigest/],
    ["lease id", verification(makePackage({ leaseId: "lease-other" })), /leaseId/],
  ])("fails closed before provider invocation on %s mismatch", async (_label, substrateVerification, detail) => {
    const counter = { n: 0 }
    const { result } = await run({ substrateVerification, counter })
    expect(result.kind).toBe("substrate_verification_conflict")
    if (result.kind === "substrate_verification_conflict") expect(result.detail).toMatch(detail)
    expect(counter.n).toBe(0)
  })

  it.each([
    ["stale", makePackage({ observedAt: "2026-08-25T11:00:00.000Z", validUntil: "2026-08-25T11:59:59.000Z" }), /stale/],
    ["future", makePackage({ observedAt: "2026-08-25T12:00:01.000Z", validUntil: "2026-08-25T12:10:00.000Z" }), /future-dated/],
    ["foreign", makePackage({ ownershipState: "foreign" }), /managed ownership required, got foreign/],
    ["unknown", makePackage({ ownershipState: "unknown" }), /managed ownership required, got unknown/],
    ["artifact digest", makePackage({ observedDigest: B }), /artifact digest mismatch/],
    ["substrate instance", makePackage({ substrateInstanceRef: "substrate-instance:replacement" }), /substrate instance mismatch/],
  ])("fails closed before provider invocation on %s substrate evidence", async (_label, pkg, detail) => {
    const counter = { n: 0 }
    const { result } = await run({ substrateVerification: verification(pkg), counter })
    expect(result.kind).toBe("substrate_verification_conflict")
    if (result.kind === "substrate_verification_conflict") expect(result.detail).toMatch(detail)
    expect(counter.n).toBe(0)
  })

  it("links validated substrate digests into Runtime Evidence without changing its truth boundary", async () => {
    const runtimeEvidenceRoot = mkdtempSync(join(tmpdir(), "dcos-substrate-runtime-evidence-"))
    try {
      const store = new RuntimeEvidenceFacetStore(runtimeEvidenceRoot)
      const pkg = makePackage()
      const { result } = await run({
        substrateVerification: verification(pkg),
        runtimeEvidence: {
          store,
          resolve: () => ({
            runtimeVersion: "0.1.0-test",
            sessionRef: "session-substrate-wiring-1",
            adapterId: "harness",
            sourceEvidenceRef: "runtime-result:test",
          }),
        },
      })
      expect(result.kind).toBe("observed")
      const facets = await store.list(EXEC.executionId)
      expect(facets).toHaveLength(1)
      expect(facets[0]).toMatchObject({
        substrateEvidence: {
          manifestDigest: pkg.manifest.manifestDigest,
          bindingDigest: pkg.binding.bindingDigest,
          observationDigest: pkg.observation.observationDigest,
          substrateInstanceRef: SUBSTRATE_INSTANCE_REF,
        },
        trustLevel: "observed",
        finalTruthAuthority: false,
      })
      const facet = facets[0] as unknown as Record<string, unknown>
      expect(facet.canInvokeProvider).toBeUndefined()
      expect(facet.canPerformExternalWrite).toBeUndefined()
      expect(facet.canActivateCanary).toBeUndefined()
      expect(facet.canFinalize).toBeUndefined()
    } finally {
      rmSync(runtimeEvidenceRoot, { recursive: true, force: true })
    }
  })
})
