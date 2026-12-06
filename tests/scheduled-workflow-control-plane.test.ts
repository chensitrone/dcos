import { existsSync } from "node:fs"
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import type { CourtBoardItem } from "@/lib/types"
import { SCHEDULED_TASK_STATE_FIELDS, scheduledTaskStateDigest } from "@/lib/scheduled-workflow/canonical"
import { createScheduledCapacitySnapshot, evaluateScheduledWorkAdmission } from "@/lib/scheduled-workflow/admission"
import { ScheduledWorkflowCounterStore } from "@/lib/scheduled-workflow/counter-store"
import { createScheduledWorkflowPolicy, isHumanApprovedScheduledWorkflowPolicyDecision, type ScheduledWorkflowPolicyInput } from "@/lib/scheduled-workflow/policy"
import { createScheduledOccurrenceObservation, createScheduledWorkProposal } from "@/lib/scheduled-workflow/proposal"
import { createScheduledWorkflowControlPlane, normalizeScheduledWorkflowEvaluationInput } from "@/lib/scheduled-workflow/service"
import {
  ScheduledWorkflowPolicyStore,
  ScheduledWorkflowStoreError,
  ScheduledWorkAdmissionStore,
  ScheduledWorkProposalStore,
} from "@/lib/scheduled-workflow/store"
import type {
  ScheduledAuthoritySnapshot,
  ScheduledAutonomySnapshot,
  ScheduledBudgetSnapshot,
  ScheduledOccurrenceObservation,
  ScheduledWorkflowPolicy,
} from "@/lib/scheduled-workflow/types"

const NOW = "2026-08-24T02:00:00.000Z"
const SCHEDULED_FOR = "2026-08-24T03:00:00.000Z"

function task(overrides: Partial<CourtBoardItem> = {}): CourtBoardItem {
  return {
    id: "T-1",
    threadId: "thread-1",
    fromOfficialId: "human",
    toOfficialId: "all",
    type: "task",
    projectId: "DCOS",
    status: "in_progress",
    title: "Governed scheduled candidate",
    body: "Continue the already-governed task.",
    createdAt: "2026-08-24T00:00:00.000Z",
    updatedAt: "2026-08-24T00:00:00.000Z",
    ...overrides,
  }
}

function policyInput(overrides: Partial<ScheduledWorkflowPolicyInput> = {}): ScheduledWorkflowPolicyInput {
  return {
    policyId: "policy-1",
    approvalRef: "odl-human-policy-1",
    enabled: true,
    activationMode: "proposal_only",
    triggerContractRef: "scheduled-trigger-contract/v1",
    triggerPolicy: { allowedRegistrationProvenance: ["human_approved_registration"] },
    allowedProjectIds: ["DCOS"],
    allowedTaskStates: ["in_progress"],
    capacityPolicy: {
      maxQueued: 10,
      maxNeedsHuman: 2,
      maxOldestAgeMs: 7 * 86_400_000,
      maxItemsWithoutSnapshot: 2,
      maxFailedOrStaleReviews: 1,
      minReviewDecisionsLast7d: 1,
      maxConcurrentScheduledExecutions: 1,
      maxOpenScheduledProposalsPerTask: 1,
    },
    ratePolicy: {
      maxProposalsPerWindow: 3,
      maxWouldAdmitPerWindow: 1,
      windowDurationMs: 86_400_000,
    },
    budgetPolicy: {},
    createdAt: "2026-08-24T00:30:00.000Z",
    ...overrides,
  }
}

function policy(overrides: Partial<ScheduledWorkflowPolicyInput> = {}, simulatedActivation = false): ScheduledWorkflowPolicy {
  return createScheduledWorkflowPolicy(
    policyInput(overrides),
    simulatedActivation ? { allowActivationSimulation: true } : undefined,
  )
}

function observation(current: ScheduledWorkflowPolicy, overrides: Partial<Omit<ScheduledOccurrenceObservation, "version" | "observationDigest" | "authority" | "finalTruthAuthority">> = {}) {
  return createScheduledOccurrenceObservation({
    triggerId: "scheduled-dev-1",
    sourceRef: "trigger://scheduled-dev-1",
    scheduledFor: SCHEDULED_FOR,
    observedAt: NOW,
    triggerContractRef: current.triggerContractRef,
    contractRefs: [current.triggerContractRef],
    approvedPolicyRef: current.approvalRef,
    registrationProvenance: "human_approved_registration",
    managedByDcos: true,
    observedEnabled: true,
    observationStatus: "observed",
    driftCodes: [],
    ...overrides,
  })
}

function metrics(overrides: Record<string, unknown> = {}) {
  return {
    totalQueued: 1,
    pendingCount: 1,
    needsHumanCount: 0,
    oldestAgeMs: 3_600_000,
    oldestTaskId: "Q-1",
    ageBands: { lt_1h: 0, "1h_4h": 1, "4h_24h": 0, "1d_3d": 0, gte_3d: 0, unknown: 0 },
    runningReviewCount: 0,
    failedOrStaleReviewCount: 0,
    itemsWithoutSnapshot: 0,
    reviewDecisionsLast24h: 1,
    reviewDecisionsLast7d: 2,
    averageReviewDecisionsPerDay7d: 0.29,
    ...overrides,
  }
}

function autonomy(overrides: Partial<Extract<ScheduledAutonomySnapshot, { status: "available" }>> = {}): ScheduledAutonomySnapshot {
  return {
    status: "available",
    capturedAt: NOW,
    proposalsInWindow: 0,
    wouldAdmitInWindow: 0,
    concurrentScheduledExecutions: 0,
    openProposalsForTask: 0,
    unresolvedOutcomeUncertain: false,
    ...overrides,
  }
}

function budget(overrides: Partial<Extract<ScheduledBudgetSnapshot, { status: "available" }>> = {}): ScheduledBudgetSnapshot {
  return {
    status: "available",
    capturedAt: NOW,
    taskBudgetBindingRef: null,
    taskBudgetMaximumMicrousd: null,
    taskBudgetRemainingMicrousd: null,
    requestedMicrousd: null,
    ...overrides,
  }
}

function authority(overrides: Partial<Extract<ScheduledAuthoritySnapshot, { status: "available" }>> = {}): ScheduledAuthoritySnapshot {
  return { status: "available", capturedAt: NOW, authorityGrantRef: "grant-1", authorityGrantActive: true, workspaceLeaseRef: "lease-1", workspaceLeaseActive: true, ...overrides }
}

function proposal(current = policy(), currentTask = task(), currentObservation = observation(current), requestedBudgetMicrousd: string | undefined = undefined) {
  return createScheduledWorkProposal({
    observation: currentObservation,
    policy: current,
    task: currentTask,
    requestedWorkSummary: "continue governed task",
    authorityGrantRef: "grant-1",
    workspaceLeaseRef: "lease-1",
    ...(requestedBudgetMicrousd === undefined ? {} : { requestedBudgetMicrousd }),
    createdAt: NOW,
  })
}

function admission(overrides: Partial<Parameters<typeof evaluateScheduledWorkAdmission>[0]> = {}) {
  const currentPolicy = policy({ activationMode: "admitted_execution_enabled" }, true)
  const currentTask = task()
  const currentObservation = observation(currentPolicy)
  const requestedBudgetMicrousd = overrides.budget?.status === "available" ? overrides.budget.requestedMicrousd ?? undefined : undefined
  const currentProposal = proposal(currentPolicy, currentTask, currentObservation, requestedBudgetMicrousd)
  return evaluateScheduledWorkAdmission({
    proposal: currentProposal,
    policy: currentPolicy,
    policyApproved: true,
    observation: currentObservation,
    task: currentTask,
    capacity: createScheduledCapacitySnapshot({ metrics: metrics(), capturedAt: NOW }),
    autonomy: autonomy(),
    authority: authority(),
    budget: budget(),
    activePolicyId: currentPolicy.policyId,
    now: NOW,
    ...overrides,
  })
}

async function stores() {
  const root = await mkdtemp(path.join(tmpdir(), "dcos-scheduled-workflow-"))
  return {
    root,
    policyStore: new ScheduledWorkflowPolicyStore(path.join(root, "policies")),
    proposalStore: new ScheduledWorkProposalStore(path.join(root, "proposals")),
    admissionStore: new ScheduledWorkAdmissionStore(path.join(root, "admissions")),
    counterStore: new ScheduledWorkflowCounterStore(root),
  }
}

describe("scheduled workflow policy and canonical binding", () => {
  it("pins the exact canonical governed task field list", () => {
    expect(SCHEDULED_TASK_STATE_FIELDS).toEqual([
      "id", "projectId", "status", "type", "title", "body", "linkedTaskId", "nextAction", "fromOfficialId", "toOfficialId", "updatedAt",
    ])
    const base = task()
    const commentsOnly = { ...base, comments: [{ ts: NOW, role: "reviewer", type: "建议" as const, body: "not directly canonical" }] }
    expect(scheduledTaskStateDigest(commentsOnly)).toBe(scheduledTaskStateDigest(base))
    expect(scheduledTaskStateDigest({ ...base, status: "blocked" })).not.toBe(scheduledTaskStateDigest(base))
    expect(scheduledTaskStateDigest({ ...base, updatedAt: "2026-08-24T00:00:01.000Z" })).not.toBe(scheduledTaskStateDigest(base))
  })

  it("refuses production activation and V1 task-state widening", () => {
    expect(() => policy({ activationMode: "admitted_execution_enabled" })).toThrow("scheduled-policy-activation-not-authorized")
    expect(() => policy({ allowedTaskStates: ["open"] })).toThrow("scheduled-policy-v1-only-allows-in_progress")
  })

  it("requires an explicit positive Human policy decision with exact scope and digest", () => {
    const current = policy()
    const base = {
      decisionId: current.approvalRef,
      decisionType: "operational_policy",
      actorRole: "human",
      decision: "APPROVED",
      scope: `scheduled-workflow-policy:${current.policyId}`,
      evidenceRefs: [`scheduled-workflow-policy:${current.policyDigest}`],
      finalTruthAuthority: false,
    }
    expect(isHumanApprovedScheduledWorkflowPolicyDecision(base, current)).toBe(true)
    expect(isHumanApprovedScheduledWorkflowPolicyDecision({ ...base, decision: "REJECTED" }, current)).toBe(false)
    expect(isHumanApprovedScheduledWorkflowPolicyDecision({ ...base, scope: "scheduled-workflow-policy:other" }, current)).toBe(false)
    expect(isHumanApprovedScheduledWorkflowPolicyDecision({ ...base, evidenceRefs: [] }, current)).toBe(false)
  })
  it("allows an explicit test-only activation simulation without granting authority", () => {
    const simulated = policy({ activationMode: "admitted_execution_enabled" }, true)
    expect(simulated).toMatchObject({
      activationMode: "admitted_execution_enabled",
      authority: "scheduled_policy_only",
      canCreateTask: false,
      canCreateExecution: false,
      finalTruthAuthority: false,
    })
  })
})

describe("immutable scheduled-workflow stores", () => {
  it("does not create runtime directories during read-only list", async () => {
    const root = path.join(await mkdtemp(path.join(tmpdir(), "dcos-sw-read-")), "missing")
    const policyStore = new ScheduledWorkflowPolicyStore(path.join(root, "policies"))
    const proposalStore = new ScheduledWorkProposalStore(path.join(root, "proposals"))
    const admissionStore = new ScheduledWorkAdmissionStore(path.join(root, "admissions"))
    await expect(policyStore.list()).resolves.toEqual([])
    await expect(proposalStore.list()).resolves.toEqual([])
    await expect(admissionStore.list()).resolves.toEqual([])
    expect(existsSync(root)).toBe(false)
  })

  it("replays identical policy writes and fails closed on tampering", async () => {
    const { root, policyStore } = await stores()
    const current = policy()
    expect((await policyStore.append(current)).reused).toBe(false)
    expect((await policyStore.append(current)).reused).toBe(true)
    const [name] = await readdir(path.join(root, "policies"))
    const file = path.join(root, "policies", name)
    const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
    raw.enabled = false
    await writeFile(file, JSON.stringify(raw, null, 2), "utf8")
    await expect(policyStore.list()).rejects.toMatchObject({ code: "scheduled-workflow-corrupt" })
  })

  it("serializes duplicate proposal delivery to one immutable proposal", async () => {
    const { proposalStore } = await stores()
    const current = proposal()
    const [left, right] = await Promise.all([proposalStore.append(current), proposalStore.append(current)])
    expect([left.reused, right.reused].sort()).toEqual([false, true])
    expect(await proposalStore.list()).toHaveLength(1)
  })

  it("blocks policy-supersede double proposal for the same task+scheduledFor slot", async () => {
    const { policyStore, proposalStore } = await stores()
    const firstPolicy = policy()
    await policyStore.append(firstPolicy)
    const firstObservation = observation(firstPolicy)
    await proposalStore.append(proposal(firstPolicy, task(), firstObservation))

    const secondPolicy = policy({ policyId: "policy-2", approvalRef: "odl-human-policy-2", supersedes: firstPolicy.policyId })
    await policyStore.append(secondPolicy)
    const secondObservation = observation(secondPolicy, { triggerId: firstObservation.triggerId, scheduledFor: firstObservation.scheduledFor })
    const secondProposal = proposal(secondPolicy, task(), secondObservation)
    expect(secondProposal.occurrenceKey).not.toBe((await proposalStore.list())[0].occurrenceKey)
    await expect(proposalStore.append(secondProposal)).rejects.toMatchObject({ code: "scheduled-proposal-policy-supersede-conflict" })
  })

  it("fails closed if an admission record is tampered", async () => {
    const { root, admissionStore } = await stores()
    const current = admission()
    await admissionStore.append(current)
    const [name] = await readdir(path.join(root, "admissions"))
    const file = path.join(root, "admissions", name)
    const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
    raw.canCreateExecution = true
    await writeFile(file, JSON.stringify(raw, null, 2), "utf8")
    await expect(admissionStore.list()).rejects.toMatchObject({ code: "scheduled-workflow-corrupt" })
  })
})

describe("scheduled workflow durable counters", () => {
  it("read-only counter inspection does not create its runtime directory", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "dcos-sw-counter-read-"))
    const root = path.join(parent, "missing-root")
    const counterStore = new ScheduledWorkflowCounterStore(root)
    await expect(counterStore.read()).resolves.toMatchObject({ version: 1, revision: 0, windows: {} })
    expect(existsSync(root)).toBe(false)
  })

  it("serializes proposal rate reservations across independent store instances", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dcos-sw-counter-race-"))
    const left = new ScheduledWorkflowCounterStore(root)
    const right = new ScheduledWorkflowCounterStore(root)
    const windowKey = "policy-1|window"
    const results = await Promise.all([
      left.recordProposal({ windowKey, proposalId: "p-left", maxProposals: 1 }),
      right.recordProposal({ windowKey, proposalId: "p-right", maxProposals: 1 }),
    ])
    expect(results.filter((result) => result.allowed)).toHaveLength(1)
    const state = await left.read()
    expect(state.windows[windowKey].proposalIds).toHaveLength(1)
  })

  it("replays proposal/would-admit reservations without double counting", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dcos-sw-counter-replay-"))
    const counterStore = new ScheduledWorkflowCounterStore(root)
    const windowKey = "policy-1|window"
    expect(await counterStore.recordProposal({ windowKey, proposalId: "p-1", maxProposals: 2 })).toMatchObject({ allowed: true, reused: false, count: 1 })
    expect(await counterStore.recordProposal({ windowKey, proposalId: "p-1", maxProposals: 2 })).toMatchObject({ allowed: true, reused: true, count: 1 })
    expect(await counterStore.recordWouldAdmit({ windowKey, evaluationKey: "e-1", maxWouldAdmit: 1 })).toMatchObject({ allowed: true, reused: false, count: 1 })
    expect(await counterStore.recordWouldAdmit({ windowKey, evaluationKey: "e-1", maxWouldAdmit: 1 })).toMatchObject({ allowed: true, reused: true, count: 1 })
    expect(await counterStore.recordWouldAdmit({ windowKey, evaluationKey: "e-2", maxWouldAdmit: 1 })).toMatchObject({ allowed: false, reused: false, count: 1 })
  })
})

describe("dry-run scheduled admission gates", () => {
  it("proposal_only cannot progress beyond a paused dry-run decision", () => {
    const currentPolicy = policy()
    const currentTask = task()
    const currentObservation = observation(currentPolicy)
    const currentProposal = proposal(currentPolicy, currentTask, currentObservation)
    const result = evaluateScheduledWorkAdmission({
      proposal: currentProposal,
      policy: currentPolicy,
      policyApproved: true,
      observation: currentObservation,
      task: currentTask,
      capacity: createScheduledCapacitySnapshot({ metrics: metrics(), capturedAt: NOW }),
      autonomy: autonomy(),
      authority: authority(),
      budget: budget(),
      activePolicyId: currentPolicy.policyId,
      now: NOW,
    })
    expect(result).toMatchObject({
      decision: "paused",
      reasonCodes: ["paused_activation_not_enabled"],
      activationAuthorized: false,
      canCreateExecution: false,
      providerInvocationCount: 0,
      finalTruthAuthority: false,
    })
  })

  it("all simulated control-plane gates produce would_admit, never admitted/executed", () => {
    expect(admission()).toMatchObject({
      decision: "would_admit",
      reasonCodes: ["would_admit_dry_run"],
      authority: "scheduled_admission_dry_run_only",
      activationAuthorized: false,
      canCreateExecution: false,
      requiresExistingExecutionAdmission: true,
      providerInvocationCount: 0,
      finalTruthAuthority: false,
    })
  })

  it("rejects the current unmanaged-heartbeat provenance shape", () => {
    const currentPolicy = policy({ activationMode: "admitted_execution_enabled" }, true)
    const currentTask = task()
    const unmanaged = observation(currentPolicy, {
      approvedPolicyRef: null,
      managedByDcos: false,
      registrationProvenance: "host_observed_unmanaged",
    })
    const currentProposal = proposal(currentPolicy, currentTask, unmanaged)
    expect(evaluateScheduledWorkAdmission({
      proposal: currentProposal,
      policy: currentPolicy,
      policyApproved: true,
      observation: unmanaged,
      task: currentTask,
      capacity: createScheduledCapacitySnapshot({ metrics: metrics(), capturedAt: NOW }),
      autonomy: autonomy(),
      authority: authority(),
      budget: budget(),
      activePolicyId: currentPolicy.policyId,
      now: NOW,
    })).toMatchObject({ decision: "denied", providerInvocationCount: 0 })
  })

  it("detects stale task state after proposal creation", () => {
    const currentPolicy = policy({ activationMode: "admitted_execution_enabled" }, true)
    const currentTask = task()
    const currentObservation = observation(currentPolicy)
    const currentProposal = proposal(currentPolicy, currentTask, currentObservation)
    const changed = { ...currentTask, updatedAt: "2026-08-24T02:00:01.000Z" }
    expect(evaluateScheduledWorkAdmission({
      proposal: currentProposal,
      policy: currentPolicy,
      policyApproved: true,
      observation: currentObservation,
      task: changed,
      capacity: createScheduledCapacitySnapshot({ metrics: metrics(), capturedAt: NOW }),
      autonomy: autonomy(),
      authority: authority(),
      budget: budget(),
      activePolicyId: currentPolicy.policyId,
      now: NOW,
    })).toMatchObject({ decision: "stale", reasonCodes: ["stale_task_state"], providerInvocationCount: 0 })
  })

  it("pauses when review capacity or authoritative autonomy state is unavailable/unknown", () => {
    expect(admission({ capacity: null })).toMatchObject({ reasonCodes: ["paused_capacity_unavailable"], providerInvocationCount: 0 })
    expect(admission({ autonomy: { status: "unavailable", capturedAt: NOW, reason: "no lineage" } })).toMatchObject({ reasonCodes: ["paused_capacity_unavailable"], providerInvocationCount: 0 })
    expect(admission({ capacity: createScheduledCapacitySnapshot({ metrics: metrics({ oldestAgeMs: Number.NaN }), capturedAt: NOW }) })).toMatchObject({ reasonCodes: ["paused_capacity_unknown"], providerInvocationCount: 0 })
  })

  it("enforces queue pressure, rate, concurrency, and unresolved-truth gates", () => {
    expect(admission({ capacity: createScheduledCapacitySnapshot({ metrics: metrics({ totalQueued: 99 }), capturedAt: NOW }) }).reasonCodes).toEqual(["paused_queue_limit"])
    expect(admission({ autonomy: autonomy({ concurrentScheduledExecutions: 1 }) }).reasonCodes).toEqual(["paused_concurrency_limit"])
    expect(admission({ autonomy: autonomy({ proposalsInWindow: 4 }) }).reasonCodes).toEqual(["paused_rate_limit"])
    expect(admission({ autonomy: autonomy({ unresolvedOutcomeUncertain: true }) }).reasonCodes).toEqual(["denied_unresolved_execution_truth"])
  })

  it("fails closed on unavailable/unknown/escalating Task budget", () => {
    expect(admission({ budget: { status: "unavailable", capturedAt: NOW, reason: "no authoritative budget bridge" } }).reasonCodes).toEqual(["paused_budget_unavailable"])
    expect(admission({ budget: budget({ taskBudgetMaximumMicrousd: "100", taskBudgetRemainingMicrousd: "80", requestedMicrousd: null }) }).reasonCodes).toEqual(["denied_budget_invalid"])
    expect(admission({ budget: budget({ taskBudgetMaximumMicrousd: "100", taskBudgetRemainingMicrousd: "80", requestedMicrousd: "81" }) }).reasonCodes).toEqual(["denied_budget_task_ceiling"])
    expect(admission({ budget: budget({ taskBudgetMaximumMicrousd: null, taskBudgetRemainingMicrousd: null, requestedMicrousd: "1" }) }).reasonCodes).toEqual(["denied_budget_task_ceiling"])
  })

  it("rejects superseded policy before any dry-run promotion claim", () => {
    expect(admission({ activePolicyId: "policy-2" })).toMatchObject({ decision: "denied", reasonCodes: ["denied_policy_superseded"], providerInvocationCount: 0 })
  })
})

describe("scheduled workflow control-plane service", () => {
  async function harness(options: { approved?: boolean; secondRead?: CourtBoardItem } = {}) {
    const currentStores = await stores()
    const currentPolicy = policy({ activationMode: "admitted_execution_enabled" }, true)
    await currentStores.policyStore.append(currentPolicy)
    const currentTask = task()
    let reads = 0
    const service = createScheduledWorkflowControlPlane({
      policyStore: currentStores.policyStore,
      proposalStore: currentStores.proposalStore,
      admissionStore: currentStores.admissionStore,
      counterStore: new ScheduledWorkflowCounterStore(currentStores.root),
      readTask: async () => (++reads === 1 ? currentTask : options.secondRead ?? currentTask),
      getTriggerObservation: async () => observation(currentPolicy),
      getReviewQueueMetrics: async () => metrics(),
      getAutonomySnapshot: async () => autonomy(),
      getAuthoritySnapshot: async () => authority(),
      getBudgetSnapshot: async () => budget(),
      approvalVerifier: { verify: async () => options.approved ?? true },
      now: () => new Date(NOW),
    })
    return { ...currentStores, service, currentPolicy }
  }

  it("does not create proposal/admission evidence when Human policy approval is absent", async () => {
    const current = await harness({ approved: false })
    const result = await current.service.evaluateAndPersist({
      policyId: current.currentPolicy.policyId,
      triggerId: "scheduled-dev-1",
      scheduledFor: SCHEDULED_FOR,
      taskId: "T-1",
      requestedWorkSummary: "continue",
      authorityGrantRef: "grant-1",
      workspaceLeaseRef: "lease-1",
    })
    expect(result).toMatchObject({ terminalCode: "paused_policy_unapproved", proposal: null, decision: null, providerInvocationCount: 0 })
    expect(await current.proposalStore.list()).toEqual([])
    expect(await current.admissionStore.list()).toEqual([])
  })

  it("persists one proposal and one would-admit dry-run decision idempotently", async () => {
    const current = await harness()
    const request = { policyId: current.currentPolicy.policyId, triggerId: "scheduled-dev-1", scheduledFor: SCHEDULED_FOR, taskId: "T-1", requestedWorkSummary: "continue", authorityGrantRef: "grant-1", workspaceLeaseRef: "lease-1" }
    const first = await current.service.evaluateAndPersist(request)
    const replay = await current.service.evaluateAndPersist(request)
    expect(first).toMatchObject({ proposalReused: false, decisionReused: false, terminalCode: "would_admit_dry_run", canCreateExecution: false, providerInvocationCount: 0 })
    expect(replay).toMatchObject({ proposalReused: true, decisionReused: true, terminalCode: "would_admit_dry_run", canCreateExecution: false, providerInvocationCount: 0 })
    expect(await current.proposalStore.list()).toHaveLength(1)
    expect(await current.admissionStore.list()).toHaveLength(1)
  })

  it("re-reads Board state after proposal append and stales on canonical mutation", async () => {
    const current = await harness({ secondRead: { ...task(), updatedAt: "2026-08-24T02:00:01.000Z" } })
    const result = await current.service.evaluateAndPersist({ policyId: current.currentPolicy.policyId, triggerId: "scheduled-dev-1", scheduledFor: SCHEDULED_FOR, taskId: "T-1", requestedWorkSummary: "continue", authorityGrantRef: "grant-1", workspaceLeaseRef: "lease-1" })
    expect(result).toMatchObject({ terminalCode: "stale_task_state", canCreateExecution: false, providerInvocationCount: 0 })
  })

  it("rejects caller attempts to smuggle execution/authority fields", () => {
    expect(() => normalizeScheduledWorkflowEvaluationInput({
      policyId: "p", triggerId: "t", scheduledFor: SCHEDULED_FOR, taskId: "T", requestedWorkSummary: "x", authorityGrantRef: "grant-1", workspaceLeaseRef: "lease-1", executionId: "exec-1",
    })).toThrow("scheduled-workflow-unauthorized-field:executionId")
    expect(() => normalizeScheduledWorkflowEvaluationInput({
      policyId: "p", triggerId: "t", scheduledFor: SCHEDULED_FOR, taskId: "T", requestedWorkSummary: "x", authorityGrantRef: "grant-1", workspaceLeaseRef: "lease-1", finalTruthAuthority: true,
    })).toThrow("scheduled-workflow-unauthorized-field:finalTruthAuthority")
  })

  it("projects dry-run-only authority", async () => {
    const current = await harness()
    const projection = await current.service.getProjection()
    expect(projection.authority).toEqual({
      mode: "dry_run_control_plane",
      scheduledDeveloperAuthorized: false,
      canCreateTask: false,
      canCreateExecution: false,
      canMutateScheduler: false,
      canInvokeProvider: false,
      canRunReviewer: false,
      canFinalize: false,
      finalTruthAuthority: false,
    })
  })
})

describe("store error shape", () => {
  it("uses explicit fail-closed error codes", () => {
    const error = new ScheduledWorkflowStoreError("x", "scheduled-workflow-corrupt")
    expect(error).toMatchObject({ code: "scheduled-workflow-corrupt" })
  })
})
