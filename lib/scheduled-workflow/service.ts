import type { CourtBoardItem } from "@/lib/types"
import type { ReviewQueueMetrics } from "@/lib/review/queue"
import { createScheduledCapacitySnapshot, evaluateScheduledWorkAdmission } from "@/lib/scheduled-workflow/admission"
import { ScheduledWorkflowCounterStore, scheduledWorkflowWindowKey } from "@/lib/scheduled-workflow/counter-store"
import { createScheduledWorkflowPolicy, type ScheduledWorkflowPolicyInput } from "@/lib/scheduled-workflow/policy"
import { createScheduledWorkProposal } from "@/lib/scheduled-workflow/proposal"
import type {
  ScheduledAdmissionDecisionCode,
  ScheduledAuthoritySnapshot,
  ScheduledAutonomySnapshot,
  ScheduledBudgetSnapshot,
  ScheduledOccurrenceObservation,
  ScheduledWorkflowEvaluation,
  ScheduledWorkflowEvaluationInput,
  ScheduledWorkflowPolicy,
  ScheduledWorkflowProjection,
} from "@/lib/scheduled-workflow/types"
import type {
  ScheduledWorkflowPolicyStore,
  ScheduledWorkAdmissionStore,
  ScheduledWorkProposalStore,
} from "@/lib/scheduled-workflow/store"

export type ScheduledWorkflowPolicyApprovalVerifier = {
  verify(policy: ScheduledWorkflowPolicy): Promise<boolean>
}

export type ScheduledWorkflowControlPlaneDeps = {
  policyStore: Pick<ScheduledWorkflowPolicyStore, "list" | "append" | "activePolicyId">
  proposalStore: Pick<ScheduledWorkProposalStore, "list" | "append">
  admissionStore: Pick<ScheduledWorkAdmissionStore, "list" | "append">
  counterStore: Pick<ScheduledWorkflowCounterStore, "readCounters" | "recordProposal" | "recordWouldAdmit">
  readTask(taskId: string): Promise<CourtBoardItem | null>
  getTriggerObservation(input: {
    triggerId: string
    scheduledFor: string
    policy: ScheduledWorkflowPolicy
  }): Promise<ScheduledOccurrenceObservation | null>
  getReviewQueueMetrics(): Promise<ReviewQueueMetrics>
  getAutonomySnapshot(input: {
    taskId: string
    policy: ScheduledWorkflowPolicy
    now: string
  }): Promise<ScheduledAutonomySnapshot>
  getAuthoritySnapshot(input: {
    taskId: string
    authorityGrantRef: string
    workspaceLeaseRef: string
    now: string
  }): Promise<ScheduledAuthoritySnapshot>
  getBudgetSnapshot(input: {
    taskId: string
    requestedBudgetMicrousd?: string
    now: string
  }): Promise<ScheduledBudgetSnapshot>
  approvalVerifier: ScheduledWorkflowPolicyApprovalVerifier
  now?: () => Date
}

function terminal(code: ScheduledAdmissionDecisionCode): ScheduledWorkflowEvaluation {
  return {
    proposal: null,
    proposalReused: false,
    decision: null,
    decisionReused: false,
    terminalCode: code,
    providerInvocationCount: 0,
    canCreateExecution: false,
  }
}

function requiredText(record: Record<string, unknown>, key: string, max: number): string {
  const raw = record[key]
  if (typeof raw !== "string") throw new Error(`scheduled-workflow-invalid-input:${key}`)
  const text = raw.trim()
  if (!text || text.length > max) throw new Error(`scheduled-workflow-invalid-input:${key}`)
  return text
}

export function normalizeScheduledWorkflowEvaluationInput(value: unknown): ScheduledWorkflowEvaluationInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("scheduled-workflow-invalid-input")
  const record = value as Record<string, unknown>
  const allowed = new Set([
    "policyId", "triggerId", "scheduledFor", "taskId", "requestedWorkSummary",
    "authorityGrantRef", "workspaceLeaseRef", "requestedBudgetMicrousd",
  ])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`scheduled-workflow-unauthorized-field:${key}`)
  }
  const scheduledFor = requiredText(record, "scheduledFor", 80)
  if (!Number.isFinite(Date.parse(scheduledFor))) throw new Error("scheduled-workflow-invalid-input:scheduledFor")
  const requestedBudget = record.requestedBudgetMicrousd
  if (requestedBudget !== undefined && (typeof requestedBudget !== "string" || !/^\d+$/.test(requestedBudget))) {
    throw new Error("scheduled-workflow-invalid-input:requestedBudgetMicrousd")
  }
  return {
    policyId: requiredText(record, "policyId", 240),
    triggerId: requiredText(record, "triggerId", 240),
    scheduledFor,
    taskId: requiredText(record, "taskId", 240),
    requestedWorkSummary: requiredText(record, "requestedWorkSummary", 2_000),
    authorityGrantRef: requiredText(record, "authorityGrantRef", 240),
    workspaceLeaseRef: requiredText(record, "workspaceLeaseRef", 240),
    ...(requestedBudget === undefined ? {} : { requestedBudgetMicrousd: BigInt(requestedBudget).toString() }),
  }
}

export function normalizeScheduledWorkflowPolicyInput(value: unknown): ScheduledWorkflowPolicyInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("scheduled-policy-invalid-input")
  const record = value as Record<string, unknown>
  const allowed = new Set([
    "policyId", "approvalRef", "enabled", "activationMode", "triggerContractRef", "triggerPolicy",
    "allowedProjectIds", "allowedTaskStates", "capacityPolicy", "ratePolicy", "budgetPolicy", "createdAt", "supersedes",
  ])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`scheduled-policy-unauthorized-field:${key}`)
  }
  return record as unknown as ScheduledWorkflowPolicyInput
}

export function createScheduledWorkflowControlPlane(deps: ScheduledWorkflowControlPlaneDeps) {
  const now = deps.now ?? (() => new Date())
  return {
    async getProjection(): Promise<ScheduledWorkflowProjection> {
      const [policies, proposals, admissionDecisions] = await Promise.all([
        deps.policyStore.list(),
        deps.proposalStore.list(),
        deps.admissionStore.list(),
      ])
      return {
        schemaVersion: 1,
        generatedAt: now().toISOString(),
        authority: {
          mode: "dry_run_control_plane",
          scheduledDeveloperAuthorized: false,
          canCreateTask: false,
          canCreateExecution: false,
          canMutateScheduler: false,
          canInvokeProvider: false,
          canRunReviewer: false,
          canFinalize: false,
          finalTruthAuthority: false,
        },
        metrics: {
          policies: policies.length,
          proposals: proposals.length,
          admissionDecisions: admissionDecisions.length,
          wouldAdmitDryRuns: admissionDecisions.filter((decision) => decision.decision === "would_admit").length,
          activePromotionReservations: 0,
        },
        policies,
        proposals,
        admissionDecisions,
      }
    },

    async registerPolicy(rawInput: unknown): Promise<{ policy: ScheduledWorkflowPolicy; reused: boolean }> {
      const policy = createScheduledWorkflowPolicy(normalizeScheduledWorkflowPolicyInput(rawInput))
      if (!(await deps.approvalVerifier.verify(policy))) throw new Error("scheduled-policy-human-approval-not-found")
      return deps.policyStore.append(policy)
    },

    async evaluateAndPersist(rawInput: unknown): Promise<ScheduledWorkflowEvaluation> {
      const input = normalizeScheduledWorkflowEvaluationInput(rawInput)
      const policies = await deps.policyStore.list()
      const policy = policies.find((candidate) => candidate.policyId === input.policyId) ?? null
      if (!policy) return terminal("paused_policy_missing")
      if (!(await deps.approvalVerifier.verify(policy))) return terminal("paused_policy_unapproved")
      if (!policy.enabled) return terminal("paused_policy_disabled")
      const activePolicyId = await deps.policyStore.activePolicyId(policy.policyId)
      if (activePolicyId !== policy.policyId) return terminal("denied_policy_superseded")

      const initialTask = await deps.readTask(input.taskId)
      if (!initialTask) return terminal("denied_task_missing")
      if (!policy.allowedProjectIds.includes(initialTask.projectId)) return terminal("denied_task_project")
      if (!policy.allowedTaskStates.includes(initialTask.status)) return terminal("denied_task_state")

      const observation = await deps.getTriggerObservation({
        triggerId: input.triggerId,
        scheduledFor: input.scheduledFor,
        policy,
      })
      if (!observation) return terminal("denied_trigger_unobserved")

      const existingProposals = await deps.proposalStore.list()
      const candidate = createScheduledWorkProposal({
        observation,
        policy,
        task: initialTask,
        requestedWorkSummary: input.requestedWorkSummary,
        authorityGrantRef: input.authorityGrantRef,
        workspaceLeaseRef: input.workspaceLeaseRef,
        requestedBudgetMicrousd: input.requestedBudgetMicrousd,
        createdAt: now().toISOString(),
      })
      const windowKey = scheduledWorkflowWindowKey(policy.policyId, input.scheduledFor, policy.ratePolicy.windowDurationMs)
      const proposalRate = await deps.counterStore.recordProposal({
        windowKey,
        proposalId: candidate.proposalId,
        maxProposals: policy.ratePolicy.maxProposalsPerWindow,
      })
      if (!proposalRate.allowed) return terminal("paused_rate_limit")

      const proposalWrite = await deps.proposalStore.append(candidate)
      if (proposalWrite.reused) {
        const existingDecision = (await deps.admissionStore.list()).find((decision) => decision.proposalId === proposalWrite.proposal.proposalId)
        if (existingDecision) {
          return {
            proposal: proposalWrite.proposal,
            proposalReused: true,
            decision: existingDecision,
            decisionReused: true,
            terminalCode: existingDecision.reasonCodes[0],
            providerInvocationCount: 0,
            canCreateExecution: false,
          }
        }
      }
      const openExistingForTask = existingProposals.filter((proposal) =>
        proposal.taskId === input.taskId && proposal.proposalId !== proposalWrite.proposal.proposalId,
      ).length

      // Re-read Board after the immutable proposal append. Human state wins over
      // the schedule if it changed during the proposal window.
      const currentTask = await deps.readTask(input.taskId)
      let capacity = null
      try {
        capacity = createScheduledCapacitySnapshot({ metrics: await deps.getReviewQueueMetrics(), capturedAt: now().toISOString() })
      } catch {
        capacity = null
      }

      let autonomyBase: ScheduledAutonomySnapshot
      try {
        autonomyBase = await deps.getAutonomySnapshot({ taskId: input.taskId, policy, now: now().toISOString() })
      } catch (error) {
        autonomyBase = { status: "unavailable", capturedAt: now().toISOString(), reason: String((error as Error).message) }
      }
      let autonomy = autonomyBase
      if (autonomyBase.status === "available") {
        const counters = await deps.counterStore.readCounters({
          windowKey,
          openProposalsForTask: openExistingForTask,
          concurrentScheduledExecutions: autonomyBase.concurrentScheduledExecutions ?? 0,
        })
        autonomy = {
          ...autonomyBase,
          proposalsInWindow: counters.proposalsInWindow,
          wouldAdmitInWindow: counters.wouldAdmitInWindow,
          concurrentScheduledExecutions: autonomyBase.concurrentScheduledExecutions,
          openProposalsForTask: counters.openProposalsForTask,
        }
      }

      let authority: ScheduledAuthoritySnapshot
      try {
        authority = await deps.getAuthoritySnapshot({
          taskId: input.taskId,
          authorityGrantRef: input.authorityGrantRef,
          workspaceLeaseRef: input.workspaceLeaseRef,
          now: now().toISOString(),
        })
      } catch (error) {
        authority = { status: "unavailable", capturedAt: now().toISOString(), reason: String((error as Error).message) }
      }

      let budget: ScheduledBudgetSnapshot
      try {
        budget = await deps.getBudgetSnapshot({
          taskId: input.taskId,
          requestedBudgetMicrousd: input.requestedBudgetMicrousd,
          now: now().toISOString(),
        })
      } catch (error) {
        budget = { status: "unavailable", capturedAt: now().toISOString(), reason: String((error as Error).message) }
      }

      let decision = evaluateScheduledWorkAdmission({
        proposal: proposalWrite.proposal,
        policy,
        policyApproved: true,
        observation,
        task: currentTask,
        capacity,
        autonomy,
        authority,
        budget,
        activePolicyId,
        now: now().toISOString(),
      })

      if (decision.decision === "would_admit") {
        const rate = await deps.counterStore.recordWouldAdmit({
          windowKey,
          evaluationKey: decision.evaluationKey,
          maxWouldAdmit: policy.ratePolicy.maxWouldAdmitPerWindow,
        })
        if (!rate.allowed && autonomy.status === "available") {
          autonomy = { ...autonomy, wouldAdmitInWindow: policy.ratePolicy.maxWouldAdmitPerWindow + 1 }
          decision = evaluateScheduledWorkAdmission({
            proposal: proposalWrite.proposal,
            policy,
            policyApproved: true,
            observation,
            task: currentTask,
            capacity,
            autonomy,
            authority,
            budget,
            activePolicyId,
            now: now().toISOString(),
          })
        }
      }

      const decisionWrite = await deps.admissionStore.append(decision)
      return {
        proposal: proposalWrite.proposal,
        proposalReused: proposalWrite.reused,
        decision: decisionWrite.decision,
        decisionReused: decisionWrite.reused,
        terminalCode: decisionWrite.decision.reasonCodes[0],
        providerInvocationCount: 0,
        canCreateExecution: false,
      }
    },
  }
}

export type ScheduledWorkflowControlPlane = ReturnType<typeof createScheduledWorkflowControlPlane>
