import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import {
  constitutionBindingEvidenceDigest,
  constitutionBindingEvidenceId,
  ConstitutionBindingEvidenceStore,
  validateConstitutionBindingEvidence,
  type ConstitutionBindingEvidence,
} from "@/lib/constitution/binding-evidence"
import {
  bindConstitutionToExecution,
  constitutionDigestFor,
  validateConstitutionExecutionBinding,
  validateStartedRecordConstitutionBinding,
  verifyConstitutionExecutionBinding,
  type ConstitutionExecutionBinding,
} from "@/lib/constitution/execution-binding"

const NOW = () => new Date("2026-08-22T04:00:00.000Z")
const PROFILE = ["CI-01", "CI-02", "CI-08", "CI-10"] as const
const VERSION = "v1"

async function makeRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "constitution-binding-"))
}

describe("constitution execution binding", () => {
  it("1. execution without constitution → DENY", async () => {
    const root = await makeRoot()
    try {
      const store = new ConstitutionBindingEvidenceStore(root)
      const missing = await bindConstitutionToExecution({
        executionId: "exec-1",
        actor: "system",
        constitutionVersion: "",
        invariantProfile: [...PROFILE],
        store,
        now: NOW(),
      })
      expect(missing.ok).toBe(false)
      if (!missing.ok) expect(missing.code).toBe("MISSING_CONSTITUTION")
      const noProfile = await bindConstitutionToExecution({
        executionId: "exec-1",
        actor: "system",
        constitutionVersion: VERSION,
        invariantProfile: [],
        store,
        now: NOW(),
      })
      expect(noProfile.ok).toBe(false)
      // no evidence emitted for denied creations
      expect(await readdir(join(root, "constitution-bindings")).catch(() => [])).toEqual([])
      // verify without binding → deny
      const verify = verifyConstitutionExecutionBinding({ binding: null, expectedDigest: undefined })
      expect(verify).toMatchObject({ ok: false, code: "MISSING_CONSTITUTION" })
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("2. wrong digest → DENY (tamper / mismatch)", async () => {
    const root = await makeRoot()
    try {
      const binding: ConstitutionExecutionBinding = {
        version: "v1",
        constitutionVersion: VERSION,
        constitutionDigest: "f".repeat(64),
        invariantProfile: [...PROFILE],
        boundAt: NOW().toISOString(),
      }
      const wrong = verifyConstitutionExecutionBinding({ binding, expectedDigest: constitutionDigestFor({ constitutionVersion: VERSION, invariantProfile: PROFILE }) })
      expect(wrong).toMatchObject({ ok: false, code: "CONSTITUTION_DIGEST_MISMATCH" })
      const validated = validateConstitutionExecutionBinding(binding)
      expect(validated.ok).toBe(false)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("3. valid constitution binding → ALLOW + deterministic digest", async () => {
    const root = await makeRoot()
    try {
      const store = new ConstitutionBindingEvidenceStore(root)
      const bound = await bindConstitutionToExecution({
        executionId: "exec-1",
        grantId: "grant-1",
        actor: "system",
        constitutionVersion: VERSION,
        invariantProfile: [...PROFILE],
        store,
        now: NOW(),
      })
      expect(bound.ok).toBe(true)
      if (!bound.ok) return
      expect(bound.binding.constitutionDigest).toBe(constitutionDigestFor({ constitutionVersion: VERSION, invariantProfile: PROFILE }))
      const verify = verifyConstitutionExecutionBinding({ binding: bound.binding, expectedDigest: bound.binding.constitutionDigest })
      expect(verify.ok).toBe(true)
      // evidence persisted append-only
      const files = await readdir(join(root, "constitution-bindings"))
      expect(files.length).toBe(1)
      const loaded = await store.load(bound.evidence.evidenceId)
      expect(loaded?.constitutionDigest).toBe(bound.binding.constitutionDigest)
      expect(loaded?.finalTruthAuthority).toBe(false)
      expect(loaded?.nodeType).toBe("constitution_binding")
      // content digest + deterministic evidenceId over the same facts
      const facts = {
        executionId: "exec-1",
        grantId: "grant-1",
        actor: "system",
        constitutionVersion: VERSION,
        constitutionDigest: bound.binding.constitutionDigest,
        invariantProfile: [...PROFILE],
        boundAt: bound.binding.boundAt,
      }
      expect(loaded?.digest).toBe(constitutionBindingEvidenceDigest(facts))
      expect(loaded?.evidenceId).toBe(constitutionBindingEvidenceId(facts))
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("4. execution record contains immutable constitution digest (re-bind same inputs → same digest)", async () => {
    const root = await makeRoot()
    try {
      const a = await bindConstitutionToExecution({ executionId: "exec-1", actor: "system", constitutionVersion: VERSION, invariantProfile: [...PROFILE], now: NOW() })
      const b = await bindConstitutionToExecution({ executionId: "exec-1", actor: "system", constitutionVersion: VERSION, invariantProfile: [...PROFILE], now: NOW() })
      if (!a.ok || !b.ok) throw new Error("bind failed")
      expect(a.binding.constitutionDigest).toBe(b.binding.constitutionDigest)
      expect(a.binding.boundAt).toBe(b.binding.boundAt)
      // immutable: validating the persisted binding object succeeds and is unchanged
      const validated = validateConstitutionExecutionBinding(a.binding)
      expect(validated.ok).toBe(true)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("5. tamper detection: mutated binding payload → digest mismatch (fail closed)", async () => {
    const root = await makeRoot()
    try {
      const bound = await bindConstitutionToExecution({ executionId: "exec-1", actor: "system", constitutionVersion: VERSION, invariantProfile: [...PROFILE], now: NOW() })
      if (!bound.ok) throw new Error("bind failed")
      const tampered: ConstitutionExecutionBinding = {
        ...bound.binding,
        constitutionVersion: "v2",
      }
      const validated = validateConstitutionExecutionBinding(tampered)
      expect(validated.ok).toBe(false)
      expect(verifyConstitutionExecutionBinding({ binding: tampered }).ok).toBe(false)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("6. evidence tamper detection: mutated evidence facts → fail closed", async () => {
    const root = await makeRoot()
    try {
      const store = new ConstitutionBindingEvidenceStore(root)
      const bound = await bindConstitutionToExecution({
        executionId: "exec-1",
        grantId: "grant-1",
        actor: "system",
        constitutionVersion: VERSION,
        invariantProfile: [...PROFILE],
        store,
        now: NOW(),
      })
      if (!bound.ok) throw new Error("bind failed")
      // same evidenceId + different facts must be rejected (append-only + tamper)
      const tampered: ConstitutionBindingEvidence = { ...bound.evidence, actor: "evil-actor" }
      await expect(store.append(tampered)).rejects.toThrow()
      expect(() => validateConstitutionBindingEvidence(tampered)).toThrow()
      // persisted evidence is unchanged
      const loaded = await store.load(bound.evidence.evidenceId)
      expect(loaded?.actor).toBe("system")
      expect(loaded?.digest).toBe(bound.evidence.digest)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("started-record validation: missing/wrong constitution binding → fail closed", () => {
    expect(validateStartedRecordConstitutionBinding({ record: { state: "started" } }).ok).toBe(false)
    const digest = constitutionDigestFor({ constitutionVersion: VERSION, invariantProfile: PROFILE })
    expect(validateStartedRecordConstitutionBinding({
      record: { state: "started", constitutionVersion: VERSION, constitutionDigest: digest },
      expectedDigest: digest,
    }).ok).toBe(true)
    expect(validateStartedRecordConstitutionBinding({
      record: { state: "started", constitutionVersion: VERSION, constitutionDigest: "f".repeat(64) },
      expectedDigest: digest,
    }).ok).toBe(false)
  })
})