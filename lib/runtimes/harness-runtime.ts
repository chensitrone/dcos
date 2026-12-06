import { resolveDshInvocation } from "@/lib/harness/dsh-process"
import { DeepSeekHarnessAdapter } from "@/lib/harness/deepseek-adapter"
import { prepareHarnessDispatch } from "@/lib/harness/adapter"
import { randomUUID } from "node:crypto"
import type {
  ExecutionRequest,
  ExecutionResult,
  ExecutionRuntime,
  RuntimeDescriptor,
} from "@/lib/execution-router/types"

/**
 * DeepSeek Harness Runtime:真实已有 Runtime。
 * descriptor 是 DCOS registry/config 状态(不是 Runtime 自报)。
 * 安全属性如实声明:workspace boundary + Trace Firewall 已验证;
 * 不声明 OS sandbox(Windows guard != OS sandbox)。
 */
export function createHarnessRuntimeDescriptor(options?: { enabled?: boolean }): RuntimeDescriptor {
  return {
    version: 1,
    id: "deepseek-harness",
    provider: "deepseek",
    runtimeType: "harness",
    capabilities: [
      "file_read",
      "file_write",
      "shell",
      "test_execution",
      "structured_output",
      "artifact_generation",
    ],
    security: {
      isolationLevel: "workspace",
      supportsWorkspaceBoundary: true,
      supportsTraceFirewall: true,
      artifactContainment: "verified",
      sideEffectContainment: "workspace-guarded",
      osSandbox: false,
    },
    economics: { costClass: "low" },
    serviceTier: "lightweight",
    reliability: { class: "pilot" },
    availability: { enabled: options?.enabled ?? true },
    priority: 10,
  }
}

/** 真实 Harness 执行:复用现有 adapter + dispatch 准备。 */
export class DeepSeekHarnessRuntime implements ExecutionRuntime {
  private readonly _descriptor: RuntimeDescriptor

  /**
   * 生产 constructor 只接受真实配置(projectRoot / timeoutMs / enabled)。
   * 失败注入能力不在生产 Runtime 表面(HARDENING-1):测试通过 tests/helpers/failing-runtime.ts
   * 的 FailingTestRuntime 包装器在 execution outcome boundary 注入受控失败。
   */
  constructor(private readonly options: {
    projectRoot: string
    timeoutMs?: number
    enabled?: boolean
  }) {
    this._descriptor = createHarnessRuntimeDescriptor({ enabled: options.enabled })
  }

  descriptor(): RuntimeDescriptor {
    return this._descriptor
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const invocation = resolveDshInvocation()
    const adapter = new DeepSeekHarnessAdapter({
      projectRoot: this.options.projectRoot,
      invocation,
      timeoutMs: this.options.timeoutMs ?? 180_000,
      ...(process.env.DCOS_TOOL_ENFORCEMENT_EVIDENCE_ROOT ? { enforcementEvidenceRoot: process.env.DCOS_TOOL_ENFORCEMENT_EVIDENCE_ROOT } : {}),
    })
    const executionId = request.externalExecutionId ?? "harness-" + randomUUID()
    const dispatch = prepareHarnessDispatch({
      dcosTaskId: request.taskId,
      projectId: "digital-court-os",
      instruction: request.instruction,
      workspace: request.workspace ?? ".",
      expectedArtifacts: request.expectedArtifacts,
      authorityProjection: request.authorityProjection,
    }, {
      projectRoot: this.options.projectRoot,
      executionId,
      now: new Date().toISOString(),
    })
    const result = await adapter.execute(dispatch.request)
    const sessionRef = result.session?.sessionId ?? result.sessionBinding?.sessionRoot ?? result.rawReference
    const runtimeVersion = result.sessionBinding?.dshVersion ?? invocation.version
    return {
      executionId,
      runtimeId: "deepseek-harness",
      status: result.status === "succeeded" ? "succeeded" : result.status === "failed" ? "failed" : "canceled",
      output: result.output,
      evidence: result.evidence?.map((e) => ({ type: e.type, summary: e.summary, trustLevel: e.trustLevel })),
      error: result.error ? { code: result.error.code, message: result.error.message } : undefined,
      ...(sessionRef && runtimeVersion
        ? {
            runtimeEvidence: {
              runtimeVersion,
              sessionRef,
              adapterId: "harness" as const,
              ...(result.rawReference ? { sourceEvidenceRef: result.rawReference } : {}),
              adapterExtension: {
                nativeExecutionId: result.executionId,
                sessionStatus: result.session?.status ?? "unavailable",
              },
            },
          }
        : {}),
    }
  }
}
