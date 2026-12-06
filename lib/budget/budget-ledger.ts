/**
 * Budget ledger（DCOS-BUDGET-POLICY-1）。
 * 纯派生 view:remaining = authorized - confirmed spend - active reservations - uncertain exposure。
 * 可重建,不是独立 mutable truth。
 */
import { BudgetBinding, BudgetReservation } from "./budget-policy"
import { BudgetReservationStore } from "./budget-store"

export type TaskBudgetLedger = {
  taskId: string
  budgetBindingDigest?: string
  authorizedMicrousd: string
  confirmedSpentMicrousd: string
  activeReservationsMicrousd: string
  uncertainExposureMicrousd: string
  remainingMicrousd: string
  policyVersion: string
}

/** 纯派生 remaining(无 IO;reservations 由调用方传入,支持测试注入)。 */
export function deriveRemainingBudget(input: {
  maximumMicrousd: string
  confirmedSpentMicrousd?: string
  activeReservationsMicrousd?: string
  uncertainExposureMicrousd?: string
}): string {
  const max = Number(input.maximumMicrousd)
  const spent = Number(input.confirmedSpentMicrousd ?? "0")
  const reserved = Number(input.activeReservationsMicrousd ?? "0")
  const uncertain = Number(input.uncertainExposureMicrousd ?? "0")
  return String(Math.max(0, max - spent - reserved - uncertain))
}

/** 从 reservation list 派生活动占用(reserved + uncertain 都占用;uncertain 是 exposure)。 */
export function activeReservationsSum(reservations: BudgetReservation[]): string {
  return String(
    reservations
      .filter((r) => r.status === "reserved" || r.status === "uncertain")
      .reduce((s, r) => s + Number(r.reservedMicrousd), 0),
  )
}

export function buildLedger(input: {
  taskId: string
  binding?: BudgetBinding | null
  reservations: BudgetReservation[]
  confirmedSpentMicrousd?: string
  uncertainExposureMicrousd?: string
  policyVersion?: string
}): TaskBudgetLedger {
  const maximum = input.binding?.maximumMicrousd ?? "0"
  const confirmed = input.confirmedSpentMicrousd ?? "0"
  const reserved = activeReservationsSum(input.reservations)
  const uncertain = input.uncertainExposureMicrousd ?? "0"
  return {
    taskId: input.taskId,
    budgetBindingDigest: input.binding?.budgetDigest,
    authorizedMicrousd: maximum,
    confirmedSpentMicrousd: confirmed,
    activeReservationsMicrousd: reserved,
    uncertainExposureMicrousd: uncertain,
    remainingMicrousd: deriveRemainingBudget({ maximumMicrousd: maximum, confirmedSpentMicrousd: confirmed, activeReservationsMicrousd: reserved, uncertainExposureMicrousd: uncertain }),
    policyVersion: input.policyVersion ?? "budget-policy-v1",
  }
}
