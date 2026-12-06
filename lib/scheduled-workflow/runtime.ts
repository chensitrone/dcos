import "server-only"

import path from "node:path"

import { AuthorityGrantIssuanceStore } from "@/lib/authority/issuance-store"
import { buildLedger } from "@/lib/budget/budget-ledger"
import { BudgetBindingStore, BudgetReservationStore } from "@/lib/budget/budget-store"
import { courtBoardStore } from "@/lib/court-board-store"
import { getOperationalDecisionLedgerStore } from "@/lib/decision-ledger/runtime"
import { OrchestrationStore } from "@/lib/orchestration/store"
import { getReviewQueueService } from "@/lib/review/runtime"
import { ScheduledWorkflowCounterStore } from "@/lib/scheduled-workflow/counter-store"
import { isHumanApprovedScheduledWorkflowPolicyDecision } from "@/lib/scheduled-workflow/policy"
import { createScheduledOccurrenceObservation } from "@/lib/scheduled-workflow/proposal"
import { resolveScheduledWorkflowRoot } from "@/lib/scheduled-workflow/runtime-root"
import { createScheduledWorkflowControlPlane } from "@/lib/scheduled-workflow/service"
import {
  ScheduledWorkflowPolicyStore,
  ScheduledWorkAdmissionStore,
  ScheduledWorkProposalStore,
} from "@/lib/scheduled-workflow/store"
import { getTriggerRegistryService } from "@/lib/triggers/runtime"
import type { ScheduledWorkflowPolicy } from "@/lib/scheduled-workflow/types"
import { WorkspaceLeaseStore } from "@/lib/workspace-lease/store"

let shared: ReturnType<typeof createScheduledWorkflowControlPlane> | null = null

function projectRoot(): string {
  return path.resolve(process.env.DCOS_PROJECT_ROOT?.trim() || process.cwd())
}

function stillActive(expiresAt: string | undefined, now: string): boolean {
  if (!expiresAt) return true
  const expires = Date.parse(expiresAt)
  const current = Date.parse(now)
  return Number.isFinite(expires) && Number.isFinite(current) && expires > current
}

export function getScheduledWorkflowControlPlane() {
  if (shared) return shared
  const root = resolveScheduledWorkflowRoot()
  const project = projectRoot()
  const policyStore = new ScheduledWorkflowPolicyStore(path.join(root, "policies"))
  const proposalStore = new ScheduledWorkProposalStore(path.join(root, "proposals"))
  const admissionStore = new ScheduledWorkAdmissionStore(path.join(root, "admissions"))
  const counterStore = new ScheduledWorkflowCounterStore(root)
  const authorityStore = new AuthorityGrantIssuanceStore(path.join(project, "data", "workspace_grants"))
  const leaseStore = new WorkspaceLeaseStore(path.join(project, "data", "workspace_leases"))
  const budgetBindings = new BudgetBindingStore(path.join(project, "data", "execution_budget", "bindings"))
  const budgetReservations = new BudgetReservationStore(path.join(project, "data", "execution_budget", "reservations"))
  const orchestration = new OrchestrationStore(path.join(project, "data", "orchestration"))

  shared = createScheduledWorkflowControlPlane({
    policyStore,
    proposalStore,
    admissionStore,
    counterStore,
    readTask: async (taskId) => (await courtBoardStore.read()).find((item) => item.id === taskId) ?? null,
    getTriggerObservation: async ({ triggerId, scheduledFor, policy }) => {
      const registry = await getTriggerRegistryService().getRegistry()
      const record = registry.triggers.find((candidate) => candidate.triggerId === triggerId)
      if (!record) return null
      const triggerContractRef = record.contractRefs.includes(policy.triggerContractRef)
        ? policy.triggerContractRef
        : record.contractRefs[0] ?? "unmatched-trigger-contract"
      return createScheduledOccurrenceObservation({
        triggerId: record.triggerId,
        sourceRef: record.sourceRef,
        scheduledFor,
        observedAt: record.observedAt,
        triggerContractRef,
        contractRefs: record.contractRefs,
        approvedPolicyRef: record.approvedPolicyRef,
        registrationProvenance: record.registrationProvenance,
        managedByDcos: record.managedByDcos,
        observedEnabled: record.observedEnabled,
        observationStatus: record.observationStatus,
        driftCodes: record.driftCodes,
      })
    },
    getReviewQueueMetrics: async () => (await getReviewQueueService().getQueue()).metrics,
    getAutonomySnapshot: async ({ taskId, now }) => {
      const attempts = await orchestration.listAttempts(taskId)
      return {
        status: "available" as const,
        capturedAt: now,
        proposalsInWindow: 0,
        wouldAdmitInWindow: 0,
        // This ticket cannot create an Execution, so the scheduled-workflow
        // control plane itself has zero in-flight promoted executions. A later
        // activation ticket must replace this bridge with authoritative lineage.
        concurrentScheduledExecutions: 0,
        openProposalsForTask: 0,
        unresolvedOutcomeUncertain: attempts.some((attempt) => attempt.status === "blocked" && attempt.outcome === undefined),
      }
    },
    getAuthoritySnapshot: async ({ taskId, authorityGrantRef, workspaceLeaseRef, now }) => {
      const state = await authorityStore.loadState()
      const record = state.records.find((candidate) => candidate.grant.grantId === authorityGrantRef)
      const lease = await leaseStore.loadLease(workspaceLeaseRef)
      const grantActive = Boolean(
        record
        && record.lifecycle.state === "active"
        && stillActive(record.grant.authority.expiresAt, now),
      )
      const leaseActive = Boolean(
        lease
        && lease.status === "active"
        && lease.ticketId === taskId
        && stillActive(lease.expiresAt, now)
        && record
        && lease.actorId === record.grant.authority.actorId
        && lease.workspace.repositoryId === record.grant.authority.repository.repositoryId,
      )
      return {
        status: "available" as const,
        capturedAt: now,
        authorityGrantRef,
        authorityGrantActive: grantActive,
        workspaceLeaseRef,
        workspaceLeaseActive: leaseActive,
      }
    },
    getBudgetSnapshot: async ({ taskId, requestedBudgetMicrousd, now }) => {
      const binding = budgetBindings.load(taskId)
      const reservations = budgetReservations.list(taskId)
      if (!binding) {
        return {
          status: "available" as const,
          capturedAt: now,
          taskBudgetBindingRef: null,
          taskBudgetMaximumMicrousd: null,
          taskBudgetRemainingMicrousd: null,
          requestedMicrousd: requestedBudgetMicrousd ?? null,
        }
      }
      const confirmedSpentMicrousd = String(
        reservations
          .filter((reservation) => reservation.status === "consumed")
          .reduce((sum, reservation) => sum + Number(reservation.reservedMicrousd), 0),
      )
      const ledger = buildLedger({
        taskId,
        binding,
        reservations,
        confirmedSpentMicrousd,
      })
      return {
        status: "available" as const,
        capturedAt: now,
        taskBudgetBindingRef: `budget-binding:${binding.budgetDigest}`,
        taskBudgetMaximumMicrousd: binding.maximumMicrousd,
        taskBudgetRemainingMicrousd: ledger.remainingMicrousd,
        requestedMicrousd: requestedBudgetMicrousd ?? null,
      }
    },
    approvalVerifier: {
      async verify(policy: ScheduledWorkflowPolicy) {
        const decisions = await getOperationalDecisionLedgerStore().list()
        return decisions.some((record) => isHumanApprovedScheduledWorkflowPolicyDecision(record, policy))
      },
    },
    now: () => new Date(),
  })
  return shared
}

export { resolveScheduledWorkflowRoot } from "@/lib/scheduled-workflow/runtime-root"
