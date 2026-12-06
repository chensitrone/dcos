import { planHarnessResultIngestion } from "@/lib/harness/result-policy"
import type { HarnessCallbackProcessorDeps } from "@/lib/harness/callback/types"
import type {
  HarnessExecutionMapping,
  HarnessExecutionResult,
} from "@/lib/harness/types"
import type { CourtBoardStatus } from "@/lib/types"

export type CallbackGovernancePlannerOptions = {
  /** 查询 DCOS task 当前状态(供状态机校验)。Pilot 可返回 open。 */
  getCurrentStatus: (taskId: string) => Promise<CourtBoardStatus>
  /** 已处理 executionId 集合(防跨路径重复副作用)。 */
  processedExecutionIds?: ReadonlySet<string>
}

/**
 * 复用既有 result-policy 的 governance 规划器。
 * callback 的 succeeded/failed/canceled 映射与同步路径完全一致:
 * succeeded → review_pending;failed/canceled → blocked;永不 done。
 */
export function createCallbackGovernancePlanner(
  options: CallbackGovernancePlannerOptions,
): HarnessCallbackProcessorDeps["planGovernance"] {
  return async (input) => {
    const mapping: HarnessExecutionMapping = {
      executionId: input.executionId,
      dcosTaskId: input.dcosTaskId,
      projectId: input.projectId,
      source: "deepseek-harness",
      createdAt: new Date().toISOString(),
    }
    const result: HarnessExecutionResult = {
      executionId: input.executionId,
      status: input.status,
      evidence: input.evidence,
      output: input.outputSummary,
      finishedAt: new Date().toISOString(),
    }
    const current = await options.getCurrentStatus(input.dcosTaskId)
    const plan = planHarnessResultIngestion({
      mapping,
      callbackTaskId: input.dcosTaskId,
      result,
      currentCourtBoardStatus: current,
      processedExecutionIds: options.processedExecutionIds ?? new Set<string>(),
      receivedAt: new Date().toISOString(),
    })
    return {
      requestedCourtBoardStatus: plan.requestedCourtBoardStatus ?? "",
      accepted: plan.accepted,
      reason: plan.reason,
      governanceEffect: plan.accepted ? (plan.requestedCourtBoardStatus ?? "noop") : "rejected",
    }
  }
}