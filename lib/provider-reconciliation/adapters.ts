/**
 * Provider Reconciliation Adapters(DCOS-PROVIDER-RECONCILIATION-1)。
 *
 * 诚实边界(更新于 DCOS-RAKAZO-RUN-STATUS-SURFACE-1 之后):
 *   - DeepSeek / Hermes(deepseek)/ OpenRouter 无状态查询接口 → UnsupportedProviderReconciler。
 *   - Rakazo 已有真实 runs.get status surface(按 runId 查询 runs 表 durable record)
 *     → RakazoStatusReconciler 通过真实 oRPC 调用 runs.get 查询 provider-owned 状态。
 *   - 状态映射(与中书令冻结契约一致,provider 原始语义由 DCOS 侧解释):
 *       queued/leased/running/waiting_input/waiting_takeover → running
 *       completed → completed;failed → failed;cancelled → cancelled
 *       not_found / query error / 网络不可达 → unknown(绝不编造终态)
 *   - MOCK 仅用于单元测试;真实路径绝不使用 fixture。
 */
import type { ProviderOperationRef, ProviderReconciler, ProviderTruth } from "@/lib/provider-reconciliation/types"
import { UNSUPPORTED_PROVIDER_RECONCILIATION } from "@/lib/provider-reconciliation/types"
import { unknownTruth } from "@/lib/provider-reconciliation/policy"
import { RAKAZO_PROVIDER_ID } from "@/lib/runtimes/rakazo-runtime"
import { HERMES_DEFAULT_PROVIDER } from "@/lib/runtimes/hermes-runtime"
import type { RakazoClient } from "@/lib/runtimes/rakazo-client"

/** 无 adapter provider 的错误(UNSUPPORTED_PROVIDER_RECONCILIATION)。 */
export class UnsupportedProviderReconciliationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnsupportedProviderReconciliationError"
    this.code = UNSUPPORTED_PROVIDER_RECONCILIATION
  }
  readonly code: string
}

/** 无 adapter 的 provider:查询必然失败(UNSUPPORTED_PROVIDER_RECONCILIATION)。 */
export class UnsupportedProviderReconciler implements ProviderReconciler {
  constructor(readonly providerId: string) {}
  async queryStatus(): Promise<ProviderTruth> {
    throw new UnsupportedProviderReconciliationError(
      "provider " + this.providerId + " 无 reconciliation adapter;不允许伪造查询结果(" + UNSUPPORTED_PROVIDER_RECONCILIATION + ")",
    )
  }
}

/**
 * Test-controlled reconciler(MOCK,诚实标注):fixture 决定 truth;无 fixture → unknown。
 * 只用于单元测试与本地实验;绝不用于伪造真实 provider 证据。
 */
export class TestControlledProviderReconciler implements ProviderReconciler {
  constructor(
    readonly providerId: string,
    private readonly fixture: (operation: ProviderOperationRef) => ProviderTruth | null | Promise<ProviderTruth>,
  ) {}

  /** MOCK 标注,防止被误当真实 provider 证据。 */
  readonly mock = true

  async queryStatus(operation: ProviderOperationRef): Promise<ProviderTruth> {
    const truth = await this.fixture(operation)
    if (!truth) return unknownTruth("test-controlled fixture 无此 operation 的结果(" + (operation.providerExecutionRef ?? "no-ref") + ")")
    return truth
  }
}

/** Rakazo status surface 返回的原始 provider 状态(8 态,原样)。 */
export type RakazoRunStatus =
  | "queued" | "leased" | "running" | "waiting_input" | "waiting_takeover"
  | "completed" | "failed" | "cancelled"

/** runs.get 响应结构(provider-owned;status 直接来自 runs.status)。 */
export type RakazoRunStatusResponse = {
  runId: string
  status: RakazoRunStatus
  startedAt?: string | null
  completedAt?: string | null
  error?: string | null
}

/** 真实 Rakazo reconciler:通过 runs.get status surface 查询 provider-owned 状态。 */
export class RakazoStatusReconciler implements ProviderReconciler {
  readonly providerId = RAKAZO_PROVIDER_ID
  /** 真实路径无 mock 标注。 */
  readonly mock = false

  constructor(
    private readonly client: RakazoClient,
    private readonly options: {
      /** runs.get 调用超时(默认 10s)。 */
      timeoutMs?: number
    } = {},
  ) {}

  async queryStatus(operation: ProviderOperationRef): Promise<ProviderTruth> {
    const ref = operation.providerExecutionRef
    if (!ref) {
      return unknownTruth("Rakazo operation 无 providerExecutionRef(runId),无法查询 runs.get。")
    }
    try {
      const truth = await this.queryRunsGet(ref)
      return truth
    } catch (error) {
      // 查询失败(网络/超时/非 not_found)→ unknown,绝不伪装终态
      return unknownTruth("Rakazo runs.get 查询失败: " + (error as Error).message)
    }
  }

  private async queryRunsGet(runId: string): Promise<ProviderTruth> {
    const timeoutMs = this.options.timeoutMs ?? 10_000
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      await this.client.login()
      const result = await this.client.callRunsGet(runId, { signal: controller.signal })
      if (result === null) {
        // not_found:找不到 operation ≠ 失败 → unknown
        return unknownTruth("Rakazo runs.get: runId " + runId + " 不存在(not_found),无法确认执行状态。")
      }
      if (!isRakazoRunStatus(result.status)) {
        return unknownTruth("Rakazo runs.get 返回未知状态: " + result.status)
      }
      const typed: RakazoRunStatusResponse = {
        runId: result.runId,
        status: result.status,
        startedAt: result.startedAt,
        completedAt: result.completedAt,
        error: result.error,
      }
      return mapRakazoRunStatus(result.status, typed)
    } catch (error) {
      if (controller.signal.aborted) {
        return unknownTruth("Rakazo runs.get 查询超时(" + timeoutMs + "ms)。")
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}

/** runs.get 返回的状态是否合法(8 态白名单)。 */
export function isRakazoRunStatus(value: string): value is RakazoRunStatus {
  return ["queued", "leased", "running", "waiting_input", "waiting_takeover", "completed", "failed", "cancelled"].includes(value)
}

/** provider 原始状态 → DCOS ProviderTruth(中书令冻结契约)。 */
export function mapRakazoRunStatus(status: RakazoRunStatus, raw?: Partial<RakazoRunStatusResponse>): ProviderTruth {
  switch (status) {
    case "queued":
    case "leased":
    case "running":
    case "waiting_input":
    case "waiting_takeover":
      return { status: "running", detail: "rakazo status=" + status + "(provider-owned)", ...(raw?.runId ? { providerExecutionRef: raw.runId } : {}) }
    case "completed":
      return { status: "completed", detail: "rakazo status=completed(provider-owned, runs.get)", ...(raw?.runId ? { providerExecutionRef: raw.runId } : {}) }
    case "failed":
      return { status: "failed", detail: "rakazo status=failed(provider-owned): " + (raw?.error ?? ""), ...(raw?.runId ? { providerExecutionRef: raw.runId } : {}) }
    case "cancelled":
      // ProviderTruth 无 cancelled 位(4 态);如实映射 unknown,不冒充 completed/failed。
      return unknownTruth("rakazo status=cancelled(provider-owned 终态;DCOS ProviderTruth 无 cancelled 位,映射 unknown 不冒充成功/失败)")
    default:
      return unknownTruth("Rakazo runs.get 返回未知状态: " + status)
  }
}

/** 兼容旧注册表签名(测试/旧代码用)。 */
export class RakazoProviderReconciler extends TestControlledProviderReconciler {
  constructor(fixture?: (operation: ProviderOperationRef) => ProviderTruth | null | Promise<ProviderTruth>) {
    super(RAKAZO_PROVIDER_ID, fixture ?? (() => null))
  }
}

/** provider 已知且无 adapter 的集合(fail closed:不在表内 → unsupported)。 */
export const SUPPORTED_RECONCILABLE_PROVIDERS: ReadonlySet<string> = new Set([RAKAZO_PROVIDER_ID])

/**
 * provider reconciler 注册表:
 *   rakazo → 默认 test-controlled(单元测试);真实路径经 resolveRakazoStatusReconciler 注入真实 client。
 *   deepseek / hermes-default / openrouter → unsupported
 */
export function createProviderReconciler(
  providerId: string,
  options?: { rakazoFixture?: (operation: ProviderOperationRef) => ProviderTruth | null | Promise<ProviderTruth> },
): ProviderReconciler {
  if (providerId === RAKAZO_PROVIDER_ID) {
    return new RakazoProviderReconciler(options?.rakazoFixture)
  }
  return new UnsupportedProviderReconciler(providerId)
}

export { HERMES_DEFAULT_PROVIDER }