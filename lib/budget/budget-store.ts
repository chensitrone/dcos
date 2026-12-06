/**
 * Budget durable store（DCOS-BUDGET-RESERVATION-CONCURRENCY-1）。
 * 跨进程安全:所有 financial mutation(reserve/settle/release/uncertain)都在
 * Task-level cross-process lock 内执行(open wx 原子排他),并在 lock 内重载最新 state。
 * revision 防 stale writer;idempotencyKey 防重放双扣。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { budgetDigest, BUDGET_POLICY_VERSION, type BudgetBinding, type BudgetReservation } from "./budget-policy"
import { TaskBudgetLock } from "./budget-lock"

export type ReservationMutationResult =
  | { ok: true; reservation?: BudgetReservation; reason: string }
  | { ok: false; reason: string }

export class BudgetBindingStore {
  constructor(private readonly root: string) {}

  private file(taskId: string): string {
    const safe = taskId.replace(/[^a-zA-Z0-9_.-]/g, "")
    return join(this.root, `binding-${safe}.json`)
  }

  bind(taskId: string, maximumMicrousd: string, source: BudgetBinding["source"] = "task-requirement"): BudgetBinding {
    mkdirSync(this.root, { recursive: true })
    const binding: BudgetBinding = {
      taskId,
      kind: "monetary-usd",
      currency: "USD",
      maximumMicrousd,
      source,
      budgetDigest: budgetDigest({ taskId, maximumMicrousd, policyVersion: BUDGET_POLICY_VERSION }),
      policyVersion: BUDGET_POLICY_VERSION,
      boundAt: new Date().toISOString(),
    }
    const file = this.file(taskId)
    const existing = this.load(taskId)
    if (existing) {
      if (existing.maximumMicrousd !== maximumMicrousd) {
        throw new Error("budget_binding_conflict: Task 已有 BudgetBinding,金额不可变(改预算只影响未来新 Task)。")
      }
      return existing
    }
    writeFileSync(file + ".tmp", JSON.stringify(binding, null, 2), "utf8")
    renameSync(file + ".tmp", file)
    return binding
  }

  load(taskId: string): BudgetBinding | null {
    try {
      const parsed = JSON.parse(readFileSync(this.file(taskId), "utf8")) as Partial<BudgetBinding>
      if (!parsed.taskId || !parsed.maximumMicrousd) return null
      return parsed as BudgetBinding
    } catch {
      return null
    }
  }
}

export type FinancialStateFile = {
  revision: number
  reservations: BudgetReservation[]
}

export class BudgetReservationStore {
  private readonly lock: TaskBudgetLock

  constructor(
    private readonly root: string,
    lockRoot?: string,
  ) {
    this.lock = new TaskBudgetLock(lockRoot ?? join(root, "..", "locks"))
  }

  private file(taskId: string): string {
    const safe = taskId.replace(/[^a-zA-Z0-9_.-]/g, "")
    return join(this.root, `financial-${safe}.json`)
  }

  private readState(taskId: string): FinancialStateFile {
    try {
      const raw = readFileSync(this.file(taskId), "utf8")
      const parsed = JSON.parse(raw) as Partial<FinancialStateFile>
      if (!Array.isArray(parsed.reservations)) return { revision: 0, reservations: [] }
      return { revision: parsed.revision ?? 0, reservations: parsed.reservations }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return { revision: 0, reservations: [] } // 文件不存在 = 空 state(合法)
      // 文件存在但 corrupt → fail closed(不自动当 0 继续,不覆盖)
      throw new Error("budget_state_corrupt: " + String((error as Error).message))
    }
  }

  private writeState(taskId: string, state: FinancialStateFile): void {
    mkdirSync(this.root, { recursive: true })
    const file = this.file(taskId)
    const next: FinancialStateFile = { revision: state.revision + 1, reservations: state.reservations }
    writeFileSync(file + ".tmp", JSON.stringify(next, null, 2), "utf8")
    renameSync(file + ".tmp", file)
  }

  list(taskId: string): BudgetReservation[] {
    return this.readState(taskId).reservations
  }

  /**
   * 跨进程原子 reserve:acquire lock → reload latest state → idempotency check
   * → derive remaining → reserve → revision++ → commit → release。
   */
  reserve(input: {
    taskId: string
    executionId: string
    reservedMicrousd: string
    maximumMicrousd: string
    confirmedSpentMicrousd?: string
    uncertainExposureMicrousd?: string
    idempotencyKey?: string
    acquireTimeoutMs?: number
  }): ReservationMutationResult {
    const lockResult = this.lock.acquire(input.taskId, { timeoutMs: input.acquireTimeoutMs })
    if (!lockResult.ok) return { ok: false, reason: lockResult.reason }
    try {
      // 必须在 lock 内重载最新 state(禁止 lock 前读 remaining 后直接按旧值 reserve)
      let state: FinancialStateFile
      try {
        state = this.readState(input.taskId)
      } catch (error) {
        return { ok: false, reason: "budget_reservation_state_corrupt" }
      }
      const idempotencyKey = input.idempotencyKey ?? `reserve|${input.taskId}|${input.executionId}`
      const existing = state.reservations.find((r) => r.executionId === input.executionId)

      // idempotency:同 executionId 已存在
      if (existing) {
        if (existing.idempotencyKey === idempotencyKey && existing.reservedMicrousd === input.reservedMicrousd) {
          return { ok: true, reservation: existing, reason: "budget_reservation_replayed" }
        }
        return { ok: false, reason: "budget_reservation_idempotency_conflict" }
      }
      // 同 idempotencyKey 不同 executionId → conflict
      const keyDup = state.reservations.find((r) => r.idempotencyKey === idempotencyKey)
      if (keyDup) {
        return { ok: false, reason: "budget_reservation_idempotency_conflict" }
      }

      const active = state.reservations.filter((r) => r.status === "reserved" || r.status === "uncertain")
      const max = Number(input.maximumMicrousd)
      // DCOS-MODEL-COST-EVIDENCE-ACCURACY-1:confirmed spend 自动含 consumed reservations 的真实花费
      //   (consumed 时 reservedMicrousd 已被 full actual 覆盖;不依赖调用方传 spent,防 settlement 端打穿 no-double-spend)
      const confirmedSpent = state.reservations
        .filter((r) => r.status === "consumed")
        .reduce((s, r) => s + Number(r.reservedMicrousd), 0)
      const spent = confirmedSpent + Number(input.confirmedSpentMicrousd ?? "0")
      const uncertain = Number(input.uncertainExposureMicrousd ?? "0")
      const activeReserved = active.reduce((s, r) => s + Number(r.reservedMicrousd), 0)
      const available = max - spent - uncertain - activeReserved
      const requested = Number(input.reservedMicrousd)
      if (requested > available) {
        return { ok: false, reason: "budget_reservation_conflict" }
      }
      const reservation: BudgetReservation = {
        version: 2,
        executionId: input.executionId,
        taskId: input.taskId,
        budgetBindingDigest: budgetDigest({ taskId: input.taskId, maximumMicrousd: input.maximumMicrousd, policyVersion: BUDGET_POLICY_VERSION }),
        reservedMicrousd: input.reservedMicrousd,
        status: "reserved",
        idempotencyKey,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        revision: state.revision + 1,
        policyVersion: BUDGET_POLICY_VERSION,
      }
      state.reservations.push(reservation)
      this.writeState(input.taskId, state)
      return { ok: true, reservation, reason: "budget_reservation_created" }
    } finally {
      lockResult.release()
    }
  }

  /** settle/status mutation(consume/release/uncertain)统一走跨进程锁 + 合法状态转换。 */
  private mutateStatus(input: {
    taskId: string
    executionId: string
    nextStatus: BudgetReservation["status"]
    actualMicrousd?: string
    acquireTimeoutMs?: number
  }): ReservationMutationResult {
    const lockResult = this.lock.acquire(input.taskId, { timeoutMs: input.acquireTimeoutMs })
    if (!lockResult.ok) return { ok: false, reason: lockResult.reason }
    try {
      const state = this.readState(input.taskId)
      const target = state.reservations.find((r) => r.executionId === input.executionId)
      if (!target) return { ok: false, reason: "budget_reservation_missing" }
      // consumed 幂等:已 consumed + 相同 actual → existing;不同 actual → conflict(不静默改)
      if (input.nextStatus === "consumed" && target.status === "consumed") {
        if (input.actualMicrousd !== undefined && target.reservedMicrousd !== input.actualMicrousd) {
          return { ok: false, reason: "budget_reservation_consume_conflict" }
        }
        return { ok: true, reservation: target, reason: "budget_reservation_consumed" }
      }
      if (target.status === input.nextStatus) {
        // idempotent:已处于目标状态 → 返回 existing(released/uncertain 重复操作安全)
        return { ok: true, reservation: target, reason: `budget_reservation_${input.nextStatus}` }
      }
      // 合法转换(§31):reserved→consumed/released/uncertain;uncertain→consumed/released
      const legal: Record<BudgetReservation["status"], BudgetReservation["status"][]> = {
        reserved: ["consumed", "released", "uncertain"],
        uncertain: ["consumed", "released"],
        consumed: [],
        released: [],
      }
      if (!legal[target.status].includes(input.nextStatus)) {
        return { ok: false, reason: "budget_reservation_state_conflict" }
      }
      if (input.nextStatus === "consumed" && input.actualMicrousd !== undefined) {
        const existingActual = target.reservedMicrousd
        if (target.status === "consumed") {
          // 已 consumed,重复 settle 必须一致
          if (existingActual !== input.actualMicrousd) {
            return { ok: false, reason: "budget_reservation_consume_conflict" }
          }
          return { ok: true, reservation: target, reason: "budget_reservation_consumed" }
        }
        target.reservedMicrousd = input.actualMicrousd // 记录真实花费(可能 > reserved,不截断)
      }
      target.status = input.nextStatus
      target.updatedAt = new Date().toISOString()
      this.writeState(input.taskId, state)
      return { ok: true, reservation: target, reason: `budget_reservation_${input.nextStatus}` }
    } finally {
      lockResult.release()
    }
  }

  settle(taskId: string, executionId: string, status: "consumed" | "released", actualMicrousd?: string): ReservationMutationResult {
    return this.mutateStatus({ taskId, executionId, nextStatus: status, actualMicrousd })
  }

  markUncertain(taskId: string, executionId: string): ReservationMutationResult {
    return this.mutateStatus({ taskId, executionId, nextStatus: "uncertain" })
  }
}
