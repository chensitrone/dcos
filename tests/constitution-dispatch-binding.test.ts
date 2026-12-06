/**
 * DCOS-CONSTITUTION-DISPATCH-BINDING-1
 * Dispatch → execution constitution binding.
 * - dispatch record carries constitutionBindingRef (no copied version/digest)
 * - creation/start boundary validation: missing/invalid ref → fail closed,
 *   provider invocation count = 0
 * - DispatchConstitutionBindingEvidence emitted after observed dispatch
 * - lineage query execution → constitutionBinding → version/digest
 * - tampered binding evidence → validator DENY
 */
import { mkdtemp, readdir, rm, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { ConstitutionBindingEvidenceStore, DispatchConstitutionBindingEvidenceStore } from "@/lib/constitution/binding-evidence"
import { bindConstitutionToExecution } from "@/lib/constitution/execution-binding"
import {
  createDispatchConstitutionValidator,
  dispatchConstitutionBindingEvidenceId,
  resolveDispatchConstitutionChain,
} from "@/lib/constitution/dispatch-binding"
import { dispatchExecution } from "@/lib/execution-dispatch/lifecycle"
import { DispatchStore } from "@/lib/execution-dispatch/store"
import type { RuntimeInvocationBinding } from "@/lib/execution-dispatch/integrity"
import type { ExecutionModelBinding } from "@/lib/model-router/types"

const NOW = () => new Date("2026-08-22T04:00:00.000Z")
const PROFILE = ["CI-01", "CI-02", "CI-08", "CI-10"]

const EXEC = { executionId: "exec-const-dispatch-1", taskId: "TASK-CONSTITUTION-DISPATCH-1", attemptNumber: 1, runtimeId: "deepseek-harness", modelPlanId: "plan-1", modelId: "deepseek-harness-default" }
const BINDING: ExecutionModelBinding = {
  version: 1,
  executionId: EXEC.executionId,
  runtimePlanId: "rp-1",
  modelPlanId: "plan-1",
  runtimeId: "deepseek-harness",
  modelId: "deepseek-harness-default",
  provider: "deepseek",
  modelDescriptorVersion: 1,
  requirementsDigest: "d".repeat(64),
  policyVersion: "v1",
  createdAt: NOW().toISOString(),
}
const INVOCATION: RuntimeInvocationBinding = { executionId: EXEC.executionId, runtimeId: "deepseek-harness", modelId: "runtime-default", providerId: "deepseek" }

async function makeRoots(): Promise<{ root: string; executionBindingRoot: string; dispatchBindingRoot: string; dispatchRoot: string }> {
  const root = await mkdtemp(join(tmpdir(), "const-dispatch-"))
  return {
    root,
    executionBindingRoot: join(root, "exec-bindings"),
    dispatchBindingRoot: join(root, "dispatch-bindings"),
    dispatchRoot: join(root, "dispatch"),
  }
}

async function bindExecution(executionBindingRoot: string) {
  const store = new ConstitutionBindingEvidenceStore(executionBindingRoot)
  const bound = await bindConstitutionToExecution({
    executionId: EXEC.executionId,
    grantId: "grant-1",
    actor: "system",
    constitutionVersion: "v1",
    invariantProfile: PROFILE,
    store,
    now: NOW(),
  })
  if (!bound.ok) throw new Error("execution constitution binding failed: " + bound.detail)
  return { store, bound }
}

type DispatchRunOptions = {
  dispatchRoot: string
  dispatchBindingRoot: string
  ref?: string
  required?: boolean
  validator?: import("@/lib/constitution/dispatch-binding").DispatchConstitutionValidator
}

async function runDispatch(opts: DispatchRunOptions) {
  const counter = { n: 0 }
  const result = await dispatchExecution({
    store: new DispatchStore(opts.dispatchRoot),
    execution: EXEC,
    binding: BINDING,
    invocation: INVOCATION,
    grantBinding: { grantId: "grant-1", authorityDigest: "a".repeat(64) },
    validateGrant: async () => ({ ok: true, context: {} as never }),
    constitutionBindingRef: opts.ref,
    constitutionBindingRequired: opts.required,
    validateConstitutionBinding: opts.validator,
    dispatchConstitutionBindingEvidence: new DispatchConstitutionBindingEvidenceStore(opts.dispatchBindingRoot),
    invoke: async () => {
      counter.n += 1
      return { executionId: EXEC.executionId, runtimeId: "deepseek-harness", status: "succeeded" as const }
    },
    now: NOW,
  })
  return { result, counter }
}

describe("constitution dispatch binding", () => {
  it("1. dispatch without constitutionBindingRef (required) → DENY, provider count 0, no record", async () => {
    const { root, dispatchRoot } = await makeRoots()
    try {
      const { result, counter } = await runDispatch({ dispatchRoot, dispatchBindingRoot: join(root, "db"), required: true, validator: async () => ({ ok: true, constitutionDigest: "0".repeat(64), constitutionVersion: "v1" }) })
      expect(result.kind).toBe("constitution_binding_conflict")
      if (result.kind === "constitution_binding_conflict") expect(result.reason).toBe("constitution_binding_missing")
      expect(counter.n).toBe(0)
      expect(await new DispatchStore(dispatchRoot).loadByExecutionId(EXEC.executionId)).toBeNull()
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("2. invalid constitution binding ref → DENY, provider count 0, no record", async () => {
    const { root, executionBindingRoot, dispatchRoot } = await makeRoots()
    try {
      const { store } = await bindExecution(executionBindingRoot)
      const validator = createDispatchConstitutionValidator({ executionBindingEvidence: store })
      const { result, counter } = await runDispatch({ dispatchRoot, dispatchBindingRoot: join(root, "db"), ref: "missing-ref", required: true, validator })
      expect(result.kind).toBe("constitution_binding_conflict")
      if (result.kind === "constitution_binding_conflict") expect(result.reason).toBe("binding_not_found")
      expect(counter.n).toBe(0)
      expect(await new DispatchStore(dispatchRoot).loadByExecutionId(EXEC.executionId)).toBeNull()
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("3. valid constitution binding → ALLOW; record carries ref; dispatch evidence emitted by lifecycle", async () => {
    const { root, executionBindingRoot, dispatchBindingRoot, dispatchRoot } = await makeRoots()
    try {
      const { store, bound } = await bindExecution(executionBindingRoot)
      const validator = createDispatchConstitutionValidator({ executionBindingEvidence: store })
      const { result, counter } = await runDispatch({ dispatchRoot, dispatchBindingRoot, ref: bound.evidence.evidenceId, required: true, validator })
      expect(result.kind).toBe("observed")
      expect(counter.n).toBe(1)
      const record = await new DispatchStore(dispatchRoot).loadByExecutionId(EXEC.executionId)
      expect(record?.constitutionBindingRef).toBe(bound.evidence.evidenceId)
      expect(record?.state).toBe("result_observed")

      // DCOS-DISPATCH-EVIDENCE-HARDENING-1:evidence emitted by dispatch lifecycle (not route)
      const dispatchStore = new DispatchConstitutionBindingEvidenceStore(dispatchBindingRoot)
      const files = await readdir(join(dispatchBindingRoot, "dispatch-constitution-bindings"))
      expect(files.length).toBe(1)
      const loaded = await dispatchStore.load(files[0].replace(/\.json$/, ""))
      expect(loaded?.nodeType).toBe("dispatch_constitution_binding")
      expect(loaded?.finalTruthAuthority).toBe(false)
      expect(loaded?.digest).toMatch(/^[0-9a-f]{64}$/)
      expect(loaded?.constitutionBindingRef).toBe(bound.evidence.evidenceId)
      expect(loaded?.executionId).toBe(EXEC.executionId)
      expect(loaded?.dispatchId).toBe(record!.dispatchId)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("4. lineage query returns constitution chain (execution → binding → version/digest)", async () => {
    const { root, executionBindingRoot } = await makeRoots()
    try {
      const { store, bound } = await bindExecution(executionBindingRoot)
      const chain = await resolveDispatchConstitutionChain({
        dispatchId: "dispatch-1",
        constitutionBindingRef: bound.evidence.evidenceId,
        executionBindingEvidence: store,
      })
      expect(chain.ok).toBe(true)
      if (chain.ok) {
        expect(chain.chain.executionId).toBe(EXEC.executionId)
        expect(chain.chain.constitutionVersion).toBe("v1")
        expect(chain.chain.constitutionDigest).toBe(bound.binding.constitutionDigest)
        expect(chain.chain.constitutionBindingRef).toBe(bound.evidence.evidenceId)
      }
      const missing = await resolveDispatchConstitutionChain({ dispatchId: "dispatch-1", executionBindingEvidence: store })
      expect(missing.ok).toBe(false)
      if (!missing.ok) expect(missing.reason).toBe("ref_missing")
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("5. tampered binding evidence → validator DENY (binding_invalid)", async () => {
    const { root, executionBindingRoot } = await makeRoots()
    try {
      const { store, bound } = await bindExecution(executionBindingRoot)
      const file = join(executionBindingRoot, "constitution-bindings", bound.evidence.evidenceId + ".json")
      const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
      raw.constitutionVersion = "v2"
      await writeFile(file, JSON.stringify(raw), "utf8")
      const validator = createDispatchConstitutionValidator({ executionBindingEvidence: store })
      const result = await validator(bound.evidence.evidenceId)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toBe("binding_invalid")
      expect(dispatchConstitutionBindingEvidenceId({
        executionId: EXEC.executionId,
        dispatchId: "dispatch-1",
        constitutionBindingRef: bound.evidence.evidenceId,
        constitutionDigest: bound.binding.constitutionDigest,
        at: NOW().toISOString(),
      })).toMatch(/^[0-9a-f]{64}$/)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
