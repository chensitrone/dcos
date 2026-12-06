import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import {
  guardNoExecutionWithoutAuthority,
  guardObservationNotTruth,
  guardReconciliationOnlyTruth,
  guardRuntimeCannotCreateAuthority,
} from "@/lib/constitution/guard"
import {
  ConstitutionViolationEvidenceStore,
  createConstitutionViolationEvidence,
  constitutionViolationEvidenceId,
} from "@/lib/constitution/evidence"
import { CONSTITUTION_INVARIANTS, invariantOf } from "@/lib/constitution/types"

const NOW = () => new Date("2026-08-22T04:00:00.000Z")
const ACTOR = "operator:test"

function ctx(store?: ConstitutionViolationEvidenceStore) {
  return { actor: ACTOR, executionId: "exec-const-1", runtimeId: "deepseek-harness", store, now: NOW() }
}

describe("constitution guard core (CI-01/02/08/10)", () => {
  it("invariant definitions are complete for the scoped four", () => {
    expect(invariantOf("CI-01").name).toBe("NO_AUTHORITY_GRANT_NO_EXECUTION")
    expect(invariantOf("CI-02").name).toBe("RUNTIME_CANNOT_CREATE_AUTHORITY")
    expect(invariantOf("CI-08").name).toBe("OBSERVATION_IS_NOT_TRUTH")
    expect(invariantOf("CI-10").name).toBe("RECONCILIATION_ONLY_TRUTH")
    expect(CONSTITUTION_INVARIANTS["CI-01"].severity).toBe("critical")
  })

  it("CI-01: execution without grant denied; valid binding allowed", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-"))
    try {
      const store = new ConstitutionViolationEvidenceStore(root)
      const missing = await guardNoExecutionWithoutAuthority({ grantId: "", authorityDigest: "a".repeat(64), bindingValid: true, context: ctx(store) })
      expect(missing).toMatchObject({ allowed: false, invariantId: "CI-01" })
      const noDigest = await guardNoExecutionWithoutAuthority({ grantId: "grant-1", authorityDigest: "", bindingValid: true, context: ctx(store) })
      expect(noDigest.allowed).toBe(false)
      const invalidBinding = await guardNoExecutionWithoutAuthority({ grantId: "grant-1", authorityDigest: "a".repeat(64), bindingValid: false, context: ctx(store) })
      expect(invalidBinding.allowed).toBe(false)
      const ok = await guardNoExecutionWithoutAuthority({ grantId: "grant-1", authorityDigest: "a".repeat(64), bindingValid: true, context: ctx(store) })
      expect(ok).toMatchObject({ allowed: true, invariantId: "CI-01" })
      // identical violation facts at the same timestamp → same deterministic id (deduped)
      const files = await readdir(join(root, "constitution-violations"))
      expect(files.length).toBe(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("CI-02: runtime authority injection denied; clean result allowed", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-"))
    try {
      const store = new ConstitutionViolationEvidenceStore(root)
      const injected = await guardRuntimeCannotCreateAuthority({
        result: { output: "x", authority: { principalId: "p", capabilities: ["filesystem.write"] } },
        context: ctx(store),
      })
      expect(injected).toMatchObject({ allowed: false, invariantId: "CI-02" })
      const grantInjected = await guardRuntimeCannotCreateAuthority({
        result: { output: "x", grant: { grantId: "forged", authorityDigest: "y" } },
        context: ctx(store),
      })
      expect(grantInjected.allowed).toBe(false)
      const clean = await guardRuntimeCannotCreateAuthority({ result: { output: "x", evidence: [{ summary: "ran" }] }, context: ctx(store) })
      expect(clean).toMatchObject({ allowed: true, invariantId: "CI-02" })
      expect((await readdir(join(root, "constitution-violations"))).length).toBe(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("CI-08: runtime receipt truth escalation denied; observed receipt allowed", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-"))
    try {
      const store = new ConstitutionViolationEvidenceStore(root)
      const escalated = await guardObservationNotTruth({
        evidence: [{ summary: "completed", finalTruthAuthority: true }],
        context: ctx(store),
      })
      expect(escalated).toMatchObject({ allowed: false, invariantId: "CI-08", reason: expect.stringContaining("OBSERVATION_IS_NOT_TRUTH") })
      const verified = await guardObservationNotTruth({ evidence: [{ summary: "x", trustLevel: "verified" }], context: ctx(store) })
      expect(verified.allowed).toBe(false)
      const observed = await guardObservationNotTruth({
        evidence: { kind: "supporting_runtime_receipt", trustLevel: "observed", finalTruthAuthority: false, summary: "ran" },
        context: ctx(store),
      })
      expect(observed).toMatchObject({ allowed: true, invariantId: "CI-08" })
      expect((await readdir(join(root, "constitution-violations"))).length).toBe(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("CI-10: runtime/provider result cannot create truth; valid reconciliation accepted", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-"))
    try {
      const store = new ConstitutionViolationEvidenceStore(root)
      const runtimeTruth = await guardReconciliationOnlyTruth({
        source: "runtime", verdict: "succeeded", evidenceRefs: [],
        context: ctx(store),
      })
      expect(runtimeTruth).toMatchObject({ allowed: false, invariantId: "CI-10" })
      const noEvidence = await guardReconciliationOnlyTruth({
        source: "reconciliation", verdict: "confirmed_succeeded", evidenceRefs: [],
        context: ctx(store),
      })
      expect(noEvidence.allowed).toBe(false)
      const accepted = await guardReconciliationOnlyTruth({
        source: "reconciliation", verdict: "confirmed_succeeded", evidenceRefs: ["ev-1", "ev-2"],
        context: ctx(store),
      })
      expect(accepted).toMatchObject({ allowed: true, invariantId: "CI-10" })
      expect((await readdir(join(root, "constitution-violations"))).length).toBe(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("violation evidence: deterministic id, append-only, finalTruthAuthority=false, loadable", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-"))
    try {
      const store = new ConstitutionViolationEvidenceStore(root)
      const evidence = createConstitutionViolationEvidence({
        invariantId: "CI-08",
        executionId: "exec-const-1",
        runtimeId: "deepseek-harness",
        actor: ACTOR,
        reason: "truth escalation",
        evidenceRefs: [],
        at: NOW().toISOString(),
      })
      const saved = await store.append(evidence)
      expect(saved.evidenceId).toBe(evidence.evidenceId)
      expect(saved.evidenceId).toBe(constitutionViolationEvidenceId({
        invariantId: "CI-08",
        executionId: "exec-const-1",
        runtimeId: "deepseek-harness",
        actor: ACTOR,
        reason: "truth escalation",
        evidenceRefs: [],
        at: NOW().toISOString(),
      }))
      expect(saved.finalTruthAuthority).toBe(false)
      expect(saved.nodeType).toBe("constitution_violation")
      const loaded = await store.load(saved.evidenceId)
      expect(loaded?.invariantId).toBe("CI-08")
      // same facts at same time → same id (idempotent)
      const again = await store.append(createConstitutionViolationEvidence({
        invariantId: "CI-08",
        executionId: "exec-const-1",
        runtimeId: "deepseek-harness",
        actor: ACTOR,
        reason: "truth escalation",
        evidenceRefs: [],
        at: NOW().toISOString(),
      }))
      expect(again.evidenceId).toBe(saved.evidenceId)
      expect((await readdir(join(root, "constitution-violations"))).length).toBe(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})