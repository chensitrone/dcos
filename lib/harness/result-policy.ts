import { validatePublicTransition } from "@/lib/court-board-state"
import { createHarnessAuditRecord, normalizeHarnessEvidence } from "@/lib/harness/normalize-result"
import type {
  HarnessExecutionMapping,
  HarnessExecutionResult,
  HarnessExecutionStatus,
  HarnessIngestionPlan,
} from "@/lib/harness/types"
import type { CourtBoardStatus } from "@/lib/types"

export type HarnessStatusPlan = Readonly<{
  requestedCourtBoardStatus: CourtBoardStatus
  reason: string
}>

const HARNESS_STATUS_PLANS: Record<HarnessExecutionStatus, HarnessStatusPlan> = {
  queued: {
    requestedCourtBoardStatus: "open",
    reason: "Harness queued 只能请求保留在 DCOS 待执行入口。",
  },
  running: {
    requestedCourtBoardStatus: "in_progress",
    reason: "Harness running 只能请求 DCOS 标记执行中。",
  },
  succeeded: {
    requestedCourtBoardStatus: "review_pending",
    reason: "Harness succeeded 只代表执行结束，必须进入 DCOS 待审核。",
  },
  failed: {
    requestedCourtBoardStatus: "blocked",
    reason: "Harness failed 保留错误与 evidence，并请求 DCOS 标记阻塞。",
  },
  canceled: {
    requestedCourtBoardStatus: "blocked",
    reason: "Harness canceled 无完成权，只能请求 DCOS 标记阻塞并等待裁决。",
  },
}

export function planHarnessStatus(status: HarnessExecutionStatus): HarnessStatusPlan {
  return HARNESS_STATUS_PLANS[status]
}

type PlanHarnessResultInput = {
  mapping: HarnessExecutionMapping
  callbackTaskId: string
  result: HarnessExecutionResult
  currentCourtBoardStatus: CourtBoardStatus
  processedExecutionIds: ReadonlySet<string>
  receivedAt: string
}

function reject(reason: string): HarnessIngestionPlan {
  return {
    accepted: false,
    reused: false,
    reason,
    requestedCourtBoardStatus: null,
    evidence: [],
    auditRecord: null,
    processedExecutionId: null,
  }
}

export function planHarnessResultIngestion(input: PlanHarnessResultInput): HarnessIngestionPlan {
  const { mapping, result } = input

  if (input.callbackTaskId !== mapping.dcosTaskId) {
    return reject("callback taskId 与 DCOS execution mapping 不一致。")
  }
  if (result.executionId !== mapping.executionId) {
    return reject("Harness executionId 与 DCOS execution mapping 不一致。")
  }
  if (result.reportedTaskId !== undefined && result.reportedTaskId !== mapping.dcosTaskId) {
    return reject("Harness 自报 taskId 与 DCOS execution mapping 不一致。")
  }

  if (input.processedExecutionIds.has(mapping.executionId)) {
    return {
      accepted: true,
      reused: true,
      reason: "相同 executionId 已处理；本次不生成状态、evidence 或审计副作用。",
      requestedCourtBoardStatus: null,
      evidence: [],
      auditRecord: null,
      processedExecutionId: null,
    }
  }

  const statusPlan = planHarnessStatus(result.status)
  const transitionError = validatePublicTransition(
    input.currentCourtBoardStatus,
    statusPlan.requestedCourtBoardStatus,
    [],
  )
  if (transitionError) {
    return reject(`Harness 状态请求被 DCOS 状态机拒绝：${transitionError}`)
  }

  const evidence = normalizeHarnessEvidence(mapping, result, input.receivedAt)
  const auditRecord = createHarnessAuditRecord(
    mapping,
    result,
    statusPlan.requestedCourtBoardStatus,
    input.receivedAt,
    evidence,
  )

  return {
    accepted: true,
    reused: false,
    reason: statusPlan.reason,
    requestedCourtBoardStatus: statusPlan.requestedCourtBoardStatus,
    evidence,
    auditRecord,
    processedExecutionId: mapping.executionId,
  }
}
