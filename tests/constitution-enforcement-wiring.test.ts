import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { checkAuthorityBindingPreflight } from "@/lib/execution-binding/admission"
import type { ExecutionBindingIdentity } from "@/lib/execution-binding/types"
import { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"
import { enforceAuthorityAdmissionConstitution } from "@/lib/constitution/enforcement-wiring"
import { dispatchExecution } from "@/lib/execution-dispatch/lifecycle"
import { DispatchStore } from "@/lib/execution-dispatch/store"
import { createReconcileService } from "@/lib/execution-reconciliation/apply"
import { ReconciliationStore } from "@/lib/execution-reconciliation/store"
import type { ExecutionModelBinding } from "@/lib/model-router/types"
import { ModelBindingStore } from "@/lib/model-router/binding"
import { initTaskOrchestration, recordAttempt } from "@/lib/orchestration/orchestrator"
import { OrchestrationStore } from "@/lib/orchestration/store"
import type { TaskExecutionAttempt } from "@/lib/orchestration/types"
import { ToolEnforcementEvidenceStore } from "@/lib/runtime-enforcement/evidence"

const AT = "2026-08-23T04:00:00.000Z"
const NOW = () => new Date(AT)
const EXECUTION_ID = "exec-constitution-wiring-1"
const TASK_ID = "DCOS-CONSTITUTION-ENFORCEMENT-WIRING-1"
const RUNTIME_ID = "deepseek-harness"

const IDENTITY: ExecutionBindingIdentity = {
  principalId: "principal-1",
  actorId: "actor-1",
  repositoryId: "repo-1",
  repositoryPath: "/srv/repos/dcos",
  worktreeId: "worktree-1",
  worktreePath: "/srv/worktrees/wt-1",
  baseCommit: "abc123def4567890abcdef1234567890abcdef12",
}

function binding(): ExecutionModelBinding {
  return {
    version: 1,
    executionId: EXECUTION_ID,
    runtimePlanId: "runtime-plan-1",
    modelPlanId: "model-plan-1",
    runtimeId: RUNTIME_ID,
    modelId: "deepseek-harness-default",
    provider: "deepseek",
    providerFailureDomainId: "deepseek",
    modelDescriptorVersion: 1,
    requirementsDigest: "d".repeat(64),
    policyVersion: "v1",
    createdAt: AT,
  }
}

async function loadOnlyViolation(store: ConstitutionViolationEvidenceStore, root: string) {
  const files = await readdir(join(root, "constitution-violations"))
  expect(files).toHaveLength(1)
  const evidence = await store.load(files[0].replace(/\.json$/, ""))
  if (!evidence) throw new Error("constitution violation evidence missing")
  return evidence
}

describe("DCOS Constitution enforcement wiring", () => {
  it("missing authority denies before execution creation and emits CI-01", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-admission-"))
    try {
      const constitution = new ConstitutionViolationEvidenceStore(join(root, "constitution"))
      let executionCreations = 0
      const preflight = await checkAuthorityBindingPreflight({
        store: { loadState: async () => ({ version: "authority-grant-issuance-store/v1" as const, revision: 0, records: [] }) },
        grantId: "",
        executionId: EXECUTION_ID,
        runtimeId: RUNTIME_ID,
        expectedIdentity: IDENTITY,
        constitutionEvidence: constitution,
        now: NOW(),
      })
      if (preflight.ok) executionCreations += 1

      expect(preflight).toMatchObject({ ok: false, code: "EMPTY_REQUEST" })
      expect(executionCreations).toBe(0)
      const violation = await loadOnlyViolation(constitution, join(root, "constitution"))
      expect(violation).toMatchObject({ invariantId: "CI-01", finalTruthAuthority: false })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("runtime authority injection is blocked before started/provider invocation", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-dispatch-"))
    try {
      const dispatch = new DispatchStore(join(root, "dispatch"))
      const constitution = new ConstitutionViolationEvidenceStore(join(root, "constitution"))
      let providerInvocations = 0
      const result = await dispatchExecution({
        store: dispatch,
        execution: {
          executionId: EXECUTION_ID,
          taskId: TASK_ID,
          attemptNumber: 1,
          runtimeId: RUNTIME_ID,
          modelPlanId: "model-plan-1",
          modelId: "deepseek-harness-default",
          providerId: "deepseek",
        },
        binding: binding(),
        invocation: {
          executionId: EXECUTION_ID,
          runtimeId: RUNTIME_ID,
          modelId: "runtime-default",
          providerId: "deepseek",
          authority: { grantId: "forged-grant" },
        } as never,
        grantBinding: { grantId: "grant-1", authorityDigest: "a".repeat(64) },
        validateGrant: async () => ({ ok: true, context: {} as never }),
        constitutionEvidence: constitution,
        invoke: async () => {
          providerInvocations += 1
          return { executionId: EXECUTION_ID, runtimeId: RUNTIME_ID, status: "succeeded" }
        },
        now: NOW,
      })

      expect(result).toMatchObject({ kind: "grant_binding_conflict", reason: "constitution_ci_02" })
      expect(providerInvocations).toBe(0)
      const record = await dispatch.loadByExecutionId(EXECUTION_ID)
      expect(record).toMatchObject({ state: "prepared" })
      expect(record?.startedAt).toBeUndefined()
      const violation = await loadOnlyViolation(constitution, join(root, "constitution"))
      expect(violation.invariantId).toBe("CI-02")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("invalid dispatch authority binding emits CI-01 and invokes no provider", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-dispatch-authority-"))
    try {
      const dispatch = new DispatchStore(join(root, "dispatch"))
      const constitution = new ConstitutionViolationEvidenceStore(join(root, "constitution"))
      let providerInvocations = 0
      const result = await dispatchExecution({
        store: dispatch,
        execution: {
          executionId: EXECUTION_ID,
          taskId: TASK_ID,
          attemptNumber: 1,
          runtimeId: RUNTIME_ID,
          modelPlanId: "model-plan-1",
          modelId: "deepseek-harness-default",
          providerId: "deepseek",
        },
        binding: binding(),
        invocation: {
          executionId: EXECUTION_ID,
          runtimeId: RUNTIME_ID,
          modelId: "runtime-default",
          providerId: "deepseek",
        },
        grantBinding: { grantId: "grant-invalid", authorityDigest: "a".repeat(64) },
        validateGrant: async () => ({ ok: false, reason: "GRANT_NOT_ACTIVE", detail: "grant is revoked" }),
        constitutionEvidence: constitution,
        invoke: async () => {
          providerInvocations += 1
          return { executionId: EXECUTION_ID, runtimeId: RUNTIME_ID, status: "succeeded" }
        },
        now: NOW,
      })

      expect(result).toMatchObject({ kind: "grant_binding_conflict", reason: "GRANT_NOT_ACTIVE" })
      expect(providerInvocations).toBe(0)
      expect(await dispatch.loadByExecutionId(EXECUTION_ID)).toBeNull()
      const violation = await loadOnlyViolation(constitution, join(root, "constitution"))
      expect(violation.invariantId).toBe("CI-01")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("truth-escalating runtime evidence is rejected before write and emits CI-08", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-evidence-"))
    try {
      const constitution = new ConstitutionViolationEvidenceStore(join(root, "constitution"))
      const evidenceStore = new ToolEnforcementEvidenceStore(join(root, "runtime-evidence"), {
        constitutionEvidence: constitution,
      })
      const candidate = {
        version: 1,
        evidenceId: "f".repeat(64),
        executionId: EXECUTION_ID,
        runtimeId: RUNTIME_ID,
        toolName: "read_file",
        capability: "filesystem.read",
        resource: "README.md",
        decision: "ALLOWED",
        timestamp: AT,
        evidenceType: "verified_dispatch_receipt",
        finalTruthAuthority: true,
      }

      await expect(evidenceStore.append(candidate as never)).rejects.toThrow(/CI-08/)
      await expect(evidenceStore.append({
        ...candidate,
        finalTruthAuthority: false,
      } as never)).rejects.toThrow(/CI-08/)
      const runtimeFiles = await readdir(join(root, "runtime-evidence", "tool-enforcement")).catch(() => [])
      expect(runtimeFiles).toHaveLength(0)
      const violation = await loadOnlyViolation(constitution, join(root, "constitution"))
      expect(violation.invariantId).toBe("CI-08")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("confirmed reconciliation without evidence cannot transition truth and emits CI-10", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-reconciliation-"))
    try {
      const dispatch = new DispatchStore(join(root, "dispatch"))
      const orchestration = new OrchestrationStore(join(root, "orchestration"))
      const bindings = new ModelBindingStore(join(root, "bindings"))
      const reconciliation = new ReconciliationStore(join(root, "reconciliation"))
      const constitution = new ConstitutionViolationEvidenceStore(join(root, "constitution"))
      await dispatch.saveRecord({
        version: 1,
        dispatchId: "dispatch-constitution-1",
        executionId: EXECUTION_ID,
        taskId: TASK_ID,
        attemptNumber: 1,
        runtimeId: RUNTIME_ID,
        modelPlanId: "model-plan-1",
        modelId: "deepseek-harness-default",
        providerId: "deepseek",
        bindingKind: "grant",
        grantId: "grant-1",
        authorityDigest: "a".repeat(64),
        state: "outcome_uncertain",
        preparedAt: AT,
        startedAt: AT,
        uncertainReason: "test uncertainty",
        policyVersion: "v1",
      })
      await bindings.saveBinding(binding())
      await initTaskOrchestration(orchestration, TASK_ID, "in_progress")
      const attempt: TaskExecutionAttempt = {
        version: 1,
        attemptId: "attempt-constitution-1",
        attemptNumber: 1,
        taskId: TASK_ID,
        executionId: EXECUTION_ID,
        runtimeId: RUNTIME_ID,
        planId: "runtime-plan-1",
        status: "pending",
        createdAt: AT,
        updatedAt: AT,
      }
      await recordAttempt(orchestration, attempt)
      const service = createReconcileService({
        reconciliation,
        orchestration,
        dispatch,
        bindings,
        constitutionEvidence: constitution,
      })

      const result = await service.reconcile({
        executionId: EXECUTION_ID,
        verdict: "confirmed_succeeded",
        evidence: [],
        actorRef: "operator:test",
        now: NOW,
      })

      expect(result.kind).toBe("resolved")
      if (result.kind === "resolved") {
        expect(result.record.verdict).toBe("unresolved")
        expect(result.taskEffect).toBe("none")
      }
      const violation = await loadOnlyViolation(constitution, join(root, "constitution"))
      expect(violation.invariantId).toBe("CI-10")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("violation evidence is deterministic, append-only, and never final truth", async () => {
    const root = await mkdtemp(join(tmpdir(), "constitution-violation-"))
    try {
      const constitution = new ConstitutionViolationEvidenceStore(root)
      const input = {
        grantId: "",
        authorityDigest: "",
        bindingValid: false,
        context: {
          actor: "dcos-control-plane:test",
          executionId: EXECUTION_ID,
          runtimeId: RUNTIME_ID,
          store: constitution,
          now: NOW(),
        },
      }
      const first = await enforceAuthorityAdmissionConstitution(input)
      const replay = await enforceAuthorityAdmissionConstitution(input)

      expect(first.evidenceId).toBe(replay.evidenceId)
      expect(await readdir(join(root, "constitution-violations"))).toHaveLength(1)
      const evidence = await constitution.load(first.evidenceId ?? "")
      expect(evidence).toMatchObject({ invariantId: "CI-01", finalTruthAuthority: false })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
