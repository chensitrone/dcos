/**
 * Multi-process budget reservation child helper（DCOS-BUDGET-RESERVATION-CONCURRENCY-1）。
 * 由 parent spawn 独立 Node process 执行 reserve/settle/markUncertain,stdout 输出 JSON 结果。
 * 用法: node budget-reservation-child.ts <storeRoot> <op> <jsonArgs>
 *   op = reserve | settle | markUncertain
 */
import { BudgetReservationStore } from "@/lib/budget/budget-store"

async function main(): Promise<void> {
  const [, , storeRoot, op, jsonArgs] = process.argv
  if (!storeRoot || !op || !jsonArgs) {
    console.error("usage: child <storeRoot> <op> <jsonArgs>")
    process.exit(2)
  }
  const args = JSON.parse(jsonArgs) as Record<string, unknown>
  const store = new BudgetReservationStore(storeRoot)
  let result: { ok: boolean; reason?: string; reservedMicrousd?: string; revision?: number }
  switch (op) {
    case "reserve": {
      const r = store.reserve({
        taskId: String(args.taskId),
        executionId: String(args.executionId),
        reservedMicrousd: String(args.reservedMicrousd),
        maximumMicrousd: String(args.maximumMicrousd),
        confirmedSpentMicrousd: args.confirmedSpentMicrousd !== undefined ? String(args.confirmedSpentMicrousd) : undefined,
        uncertainExposureMicrousd: args.uncertainExposureMicrousd !== undefined ? String(args.uncertainExposureMicrousd) : undefined,
        idempotencyKey: args.idempotencyKey !== undefined ? String(args.idempotencyKey) : undefined,
        acquireTimeoutMs: args.acquireTimeoutMs !== undefined ? Number(args.acquireTimeoutMs) : undefined,
      })
      result = { ok: r.ok, reason: r.ok ? r.reason : r.reason, reservedMicrousd: r.ok ? r.reservation?.reservedMicrousd : undefined, revision: r.ok ? r.reservation?.revision : undefined }
      break
    }
    case "settle": {
      const r = store.settle(String(args.taskId), String(args.executionId), (args.status as "consumed" | "released") ?? "consumed", args.actualMicrousd !== undefined ? String(args.actualMicrousd) : undefined)
      result = { ok: r.ok, reason: r.ok ? r.reason : r.reason, reservedMicrousd: r.ok ? r.reservation?.reservedMicrousd : undefined }
      break
    }
    case "markUncertain": {
      const r = store.markUncertain(String(args.taskId), String(args.executionId))
      result = { ok: r.ok, reason: r.ok ? r.reason : r.reason }
      break
    }
    default:
      console.error("unknown op:", op)
      process.exit(2)
  }
  process.stdout.write(JSON.stringify(result))
  process.exit(0)
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ ok: false, reason: "child_error:" + String((err as Error).message) }))
  process.exit(1)
})
