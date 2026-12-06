/**
 * tests/helpers/failing-runtime.ts —— 测试专用失败注入(HARDENING-1 §14/§16/§34)。
 * 失败注入能力不属于生产 Runtime 表面:DeepSeekHarnessRuntime 不再暴露 injectFailure。
 * 本包装器位于 tests/ 下,包装真实 ExecutionRuntime(如 DeepSeekHarnessRuntime),
 * 在 execution outcome boundary 注入受控失败;descriptor() 仍来自被包装的真实 runtime,
 * 因此真实 Harness 路径仍参与 Router 首轮选择与集成验证。
 *
 * 注意:注入的是 raw error code/message(Runtime 职责),失败分类是 DCOS policy 职责
 * (classifyFailure)——Runtime 不能自报 fallbackEligible 获得权限。
 */
import { randomUUID } from "node:crypto"
import type {
  ExecutionRequest,
  ExecutionResult,
  ExecutionRuntime,
  RuntimeDescriptor,
} from "@/lib/execution-router/types"

export type InjectedOutcome = {
  code: string
  message: string
}

export class FailingTestRuntime implements ExecutionRuntime {
  constructor(
    private readonly inner: ExecutionRuntime,
    private readonly failure: InjectedOutcome,
  ) {}

  /** descriptor 来自被包装的真实 runtime(真实 Harness descriptor 参与 Router 决策)。 */
  descriptor(): RuntimeDescriptor {
    return this.inner.descriptor()
  }

  /** 在 outcome boundary 注入受控失败:不调用 inner.execute(),不消耗真实 dsh。 */
  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    void request // 注入器有意忽略 request:outcome 由注入失败决定,不执行真实任务
    return {
      executionId: "test-fail-" + randomUUID(),
      runtimeId: this.inner.descriptor().id,
      status: "failed",
      error: { code: this.failure.code, message: this.failure.message },
    }
  }
}
