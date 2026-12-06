import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { dispatchExecution, dispatchIdFor } from "@/lib/execution-dispatch/lifecycle"
import { DispatchStore } from "@/lib/execution-dispatch/store"
import type { ExecutionDispatchRecord } from "@/lib/execution-dispatch/types"
import type { ExecutionModelBinding } from "@/lib/model-router/types"
import type { RuntimeInvocationBinding } from "@/lib/execution-dispatch/integrity"
import type { DispatchConstitutionValidator } from "@/lib/constitution/dispatch-binding"
import { DispatchConstitutionBindingEvidenceStore } from "@/lib/constitution/binding-evidence"
import type { ExecutionResult } from "@/lib/execution-router/types"
import {
  createStartedConstitutionBindingEvidence,
  startedConstitutionBindingDigest,
  startedConstitutionBindingEvidenceId,
  startedRecordIdFor,
  StartedConstitutionBindingEvidenceStore,
  validateStartedConstitutionBinding,
  validateStartedConstitutionBindingEvidence,
  type StartedConstitutionBindingEvidence,
  type StartedConstitutionBindingFacts,
} from "@/lib/constitution/started-binding"

const NOW = () => new Date("2026-08-23T04:00:00.000Z")
const DIGEST = "a".repeat(64)
const REF_A = "ref-execution-binding-a"
const REF_B = "ref-execution-binding-b"

async function makeRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dcos-started-binding-"))
}

const EXEC = { executionId: "exec-start-1", taskId: "TASK-START-1", attemptNumber: 1, runtimeId: "deepseek-harness", modelPlanId: "plan-1", modelId: "deepseek-harness-default" }
const BINDING: ExecutionModelBinding = { version: 1, executionId: EXEC.executionId, runtimePlanId: "rp-1", modelPlanId: "plan-1", runtimeId: "deepseek-harness", modelId: "deepseek-harness-default", provider: "deepseek", modelDescriptorVersion: 1, requirementsDigest: "d".repeat(64), policyVersion: "v1", createdAt: NOW().toISOString(), providerFailureDomainId: "deepseek" }
const INVOCATION: RuntimeInvocationBinding = { executionId: EXEC.executionId, runtimeId: "deepseek-harness", modelId: "runtime-default", providerId: "deepseek" }
const GRANT_BINDING = { grantId: "grant-1", authorityDigest: "a".repeat(64) }
const VALIDATE_GRANT_OK = async () => ({ ok: true as const, context: { version: 1, executionId: EXEC.executionId, grantId: "grant-1", authorityDigest: "a".repeat(64), requestKey: "request-1", principalId: "principal-1", actorId: "actor-1", repository: { repositoryId: "repo-1", repositoryPath: "/srv/repos/dcos", resolvedAt: "2026-08-23T04:00:00.000Z", resolutionSource: "server" as const }, worktree: { worktreeId: "worktree-1", worktreePath: "/srv/worktrees/wt-1", repositoryId: "repo-1", baseCommit: "abc123def4567890abcdef1234567890abcdef12", resolvedAt: "2026-08-23T04:00:00.000Z", resolutionSource: "server" as const }, effectiveCapabilities: ["filesystem.read"] as const, resourceScopes: [] as const, issuedAt: "2026-08-23T04:00:00.000Z", expiresAt: "2026-08-24T04:00:00.000Z", policyProvenance: "test/v1", runtimeId: "deepseek-harness", enforcementClass: "dispatch" as const } as const })

function successResult(): ExecutionResult {
  return { executionId: EXEC.executionId, runtimeId: "deepseek-harness", status: "succeeded", evidence: [{ type: "file", summary: "result.txt verified", trustLevel: "verified" }] }
}

const validatorOk = (digest: string = DIGEST): DispatchConstitutionValidator => async () => ({ ok: true, constitutionDigest: digest, constitutionVersion: "v1" })
const validatorNotFound: DispatchConstitutionValidator = async () => ({ ok: false, reason: "binding_not_found", detail: "constitutionBindingRef 不存在" })
const validatorInvalid: DispatchConstitutionValidator = async () => ({ ok: false, reason: "binding_invalid", detail: "constitutionDigest 与 binding 不一致(tamper)" })

function makeInvoke(counter: { n: number }) {
  return async () => {
    counter.n += 1
    return successResult()
  }
}

async function runDispatch(overrides: {
  store: DispatchStore
  invoke: (signal?: AbortSignal) => Promise<ExecutionResult>
  constitutionBindingRef?: string
  validateConstitutionBinding?: DispatchConstitutionValidator
  constitutionBindingRequired?: boolean
  startedConstitutionBindingEvidence?: StartedConstitutionBindingEvidenceStore
  dispatchConstitutionBindingEvidence?: DispatchConstitutionBindingEvidenceStore
}) {
  return dispatchExecution({
    execution: EXEC,
    binding: BINDING,
    invocation: INVOCATION,
    grantBinding: GRANT_BINDING,
    validateGrant: VALIDATE_GRANT_OK,
    now: NOW,
    ...overrides,
  })
}


describe("started constitution binding", () => {
  describe("validateStartedConstitutionBinding (pure gate)", () => {
    it("1. started without binding -> DENY", async () => {
      const missing = await validateStartedConstitutionBinding({
        record: { state: "started" },
        required: true,
        validateConstitutionBinding: validatorOk(),
      })
      expect(missing).toMatchObject({ ok: false, reason: "binding_ref_missing" })
      // non-started records also fail closed
      const notStarted = await validateStartedConstitutionBinding({
        record: { state: "prepared", constitutionBindingRef: REF_A },
        required: true,
        validateConstitutionBinding: validatorOk(),
      })
      expect(notStarted).toMatchObject({ ok: false, reason: "record_not_started" })
    })

    it("2. invalid binding ref -> DENY", async () => {
      const notFound = await validateStartedConstitutionBinding({
        record: { state: "started", constitutionBindingRef: "ref-does-not-exist" },
        required: true,
        validateConstitutionBinding: validatorNotFound,
      })
      expect(notFound).toMatchObject({ ok: false, reason: "binding_not_found" })
      // lifecycle compatibility: persisted ref must match expected ref
      const mismatch = await validateStartedConstitutionBinding({
        record: { state: "started", constitutionBindingRef: REF_B },
        required: true,
        expectedRef: REF_A,
        validateConstitutionBinding: validatorOk(),
      })
      expect(mismatch).toMatchObject({ ok: false, reason: "binding_ref_mismatch" })
      // missing validator fails closed too
      const noValidator = await validateStartedConstitutionBinding({
        record: { state: "started", constitutionBindingRef: REF_A },
        required: true,
      })
      expect(noValidator).toMatchObject({ ok: false, reason: "validator_missing" })
    })

    it("3. digest mismatch -> DENY", async () => {
      const r = await validateStartedConstitutionBinding({
        record: { state: "started", constitutionBindingRef: REF_A },
        required: true,
        validateConstitutionBinding: validatorInvalid,
      })
      expect(r).toMatchObject({ ok: false, reason: "binding_invalid" })
    })

    it("4. valid started lineage -> ALLOW", async () => {
      const r = await validateStartedConstitutionBinding({
        record: { state: "started", constitutionBindingRef: REF_A },
        required: true,
        expectedRef: REF_A,
        validateConstitutionBinding: validatorOk(DIGEST),
      })
      expect(r.ok).toBe(true)
      if (r.ok) {
        expect(r.constitutionDigest).toBe(DIGEST)
        expect(r.constitutionVersion).toBe("v1")
      }
      // non-required path allows without any binding
      const notRequired = await validateStartedConstitutionBinding({ record: { state: "started" }, required: false })
      expect(notRequired.ok).toBe(true)
    })
  })

  describe("StartedConstitutionBindingEvidence store", () => {
    it("deterministic id + append-only + tamper detection", async () => {
      const root = await makeRoot()
      try {
        const store = new StartedConstitutionBindingEvidenceStore(root)
        const startedAt = NOW().toISOString()
        const facts: StartedConstitutionBindingFacts = {
          executionId: "exec-1",
          dispatchId: "dispatch-1",
          startedRecordId: startedRecordIdFor({ executionId: "exec-1", dispatchId: "dispatch-1", startedAt }),
          constitutionBindingRef: REF_A,
          constitutionDigest: DIGEST,
          boundAt: startedAt,
        }
        const a = createStartedConstitutionBindingEvidence(facts)
        const b = createStartedConstitutionBindingEvidence(facts)
        expect(a.evidenceId).toBe(b.evidenceId)
        expect(a.digest).toBe(startedConstitutionBindingDigest(facts))
        expect(a.evidenceId).toBe(startedConstitutionBindingEvidenceId(facts))
        expect(a.finalTruthAuthority).toBe(false)
        expect(a.nodeType).toBe("started_constitution_binding")
        await store.append(a)
        const files = await readdir(join(root, "started-constitution-bindings"))
        expect(files.length).toBe(1)
        const loaded = await store.load(a.evidenceId)
        expect(loaded?.constitutionDigest).toBe(DIGEST)
        expect(loaded?.constitutionBindingRef).toBe(REF_A)
        // tamper: same evidenceId + different facts must be rejected
        const tampered: StartedConstitutionBindingEvidence = { ...a, constitutionDigest: "f".repeat(64) }
        expect(() => validateStartedConstitutionBindingEvidence(tampered)).toThrow()
        await expect(store.append(tampered)).rejects.toThrow()
        const after = await store.load(a.evidenceId)
        expect(after?.constitutionDigest).toBe(DIGEST)
      } finally { await rm(root, { recursive: true, force: true }) }
    })
  })
})


describe("lifecycle integration (dispatchExecution started gate)", () => {
  it("1. started without binding -> DENY, provider invocation count = 0", async () => {
    const root = await makeRoot()
    try {
      const store = new DispatchStore(root)
      const startedEvidence = new StartedConstitutionBindingEvidenceStore(root)
      const counter = { n: 0 }
      const result = await runDispatch({
        store,
        invoke: makeInvoke(counter),
        constitutionBindingRequired: true,
        startedConstitutionBindingEvidence: startedEvidence,
        dispatchConstitutionBindingEvidence: new DispatchConstitutionBindingEvidenceStore(root),
        // no constitutionBindingRef, no validator
      })
      expect(result).toMatchObject({ kind: "constitution_binding_conflict" })
      expect(counter.n).toBe(0)
      expect(await store.listRecords()).toEqual([])
      expect(await readdir(join(root, "started-constitution-bindings")).catch(() => [])).toEqual([])
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("2. invalid binding ref -> DENY, provider invocation count = 0", async () => {
    const root = await makeRoot()
    try {
      const store = new DispatchStore(root)
      const counter = { n: 0 }
      const result = await runDispatch({
        store,
        invoke: makeInvoke(counter),
        constitutionBindingRef: "ref-does-not-exist",
        validateConstitutionBinding: validatorNotFound,
        constitutionBindingRequired: true,
        dispatchConstitutionBindingEvidence: new DispatchConstitutionBindingEvidenceStore(root),
      })
      expect(result).toMatchObject({ kind: "constitution_binding_conflict", reason: "binding_not_found" })
      expect(counter.n).toBe(0)
      expect(await store.listRecords()).toEqual([])
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("3. digest mismatch -> DENY, provider invocation count = 0", async () => {
    const root = await makeRoot()
    try {
      const store = new DispatchStore(root)
      const counter = { n: 0 }
      const result = await runDispatch({
        store,
        invoke: makeInvoke(counter),
        constitutionBindingRef: REF_A,
        validateConstitutionBinding: validatorInvalid,
        constitutionBindingRequired: true,
        dispatchConstitutionBindingEvidence: new DispatchConstitutionBindingEvidenceStore(root),
      })
      expect(result).toMatchObject({ kind: "constitution_binding_conflict", reason: "binding_invalid" })
      expect(counter.n).toBe(0)
      expect(await store.listRecords()).toEqual([])
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("4. valid started lineage -> ALLOW, started evidence persisted, provider invoked once", async () => {
    const root = await makeRoot()
    try {
      const store = new DispatchStore(root)
      const startedEvidence = new StartedConstitutionBindingEvidenceStore(root)
      const counter = { n: 0 }
      const result = await runDispatch({
        store,
        invoke: makeInvoke(counter),
        constitutionBindingRef: REF_A,
        validateConstitutionBinding: validatorOk(DIGEST),
        constitutionBindingRequired: true,
        startedConstitutionBindingEvidence: startedEvidence,
        dispatchConstitutionBindingEvidence: new DispatchConstitutionBindingEvidenceStore(root),
      })
      expect(result.kind).toBe("observed")
      if (result.kind !== "observed") return
      expect(result.record.constitutionBindingRef).toBe(REF_A)
      expect(result.record.state).toBe("result_observed")
      expect(counter.n).toBe(1)
      // started constitution binding evidence appended
      const files = await readdir(join(root, "started-constitution-bindings"))
      expect(files.length).toBe(1)
      const expectedId = startedConstitutionBindingEvidenceId({
        executionId: EXEC.executionId,
        dispatchId: result.record.dispatchId,
        startedRecordId: startedRecordIdFor({ executionId: EXEC.executionId, dispatchId: result.record.dispatchId, startedAt: result.record.startedAt! }),
        constitutionBindingRef: REF_A,
        constitutionDigest: DIGEST,
        boundAt: result.record.startedAt!,
      })
      const loaded = await startedEvidence.load(expectedId)
      expect(loaded?.finalTruthAuthority).toBe(false)
      expect(loaded?.executionId).toBe(EXEC.executionId)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("5. lifecycle compatibility: prepared resume with different ref -> DENY, provider invocation count = 0", async () => {
    const root = await makeRoot()
    try {
      const store = new DispatchStore(root)
      const counter = { n: 0 }
      const dispatchId = dispatchIdFor({ executionId: EXEC.executionId, runtimeId: EXEC.runtimeId, modelPlanId: EXEC.modelPlanId })
      // seed a prepared record already bound to REF_A
      const prepared: ExecutionDispatchRecord = {
        version: 1, dispatchId, executionId: EXEC.executionId, taskId: EXEC.taskId, attemptNumber: 1,
        runtimeId: EXEC.runtimeId, modelPlanId: EXEC.modelPlanId, modelId: EXEC.modelId,
        bindingKind: "grant", grantId: GRANT_BINDING.grantId, authorityDigest: GRANT_BINDING.authorityDigest,
        constitutionBindingRef: REF_A,
        state: "prepared", preparedAt: NOW().toISOString(), policyVersion: "v1",
      }
      await store.saveRecord(prepared)
      // resume with a DIFFERENT ref -> fail closed before started/provider
      const result = await runDispatch({
        store,
        invoke: makeInvoke(counter),
        constitutionBindingRef: REF_B,
        validateConstitutionBinding: validatorOk(DIGEST),
        constitutionBindingRequired: true,
        dispatchConstitutionBindingEvidence: new DispatchConstitutionBindingEvidenceStore(root),
      })
      expect(result).toMatchObject({ kind: "constitution_binding_conflict", reason: "constitution_binding_ref_mismatch" })
      expect(counter.n).toBe(0)
      const after = await store.loadByExecutionId(EXEC.executionId)
      expect(after?.state).toBe("prepared")
      expect(after?.constitutionBindingRef).toBe(REF_A)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})

