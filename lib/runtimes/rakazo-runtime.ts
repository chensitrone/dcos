/**
 * Rakazo Runtime — DCOS 把 Rakazo 当完整 Runtime 的 adapter（DCOS-RAKAZO-ADAPTER-1）。
 *
 * 复用 DCOS ExecutionRuntime 契约 / Failure Classifier / Trace Firewall 语义。
 * 派单路径：DCOS → RakazoClient(oRPC /rpc/threads/send) → Rakazo Worker → Pi → Supervisor → Docker Computer。
 * Adapter 绝不直接碰 Docker；只输出 portable normalized facts + artifact digest，
 * 不携带 reasoning / 完整上下文 / cookies / raw blocks（Rakazo Browser Profile 可能是真登录态,必须隔离）。
 */
import { randomUUID } from "node:crypto"
import type {
  ExecutionRequest,
  ExecutionResult,
  ExecutionRuntime,
  RuntimeDescriptor,
} from "@/lib/execution-router/types"
import { RakazoClient, RakazoClientError, digestText, type RakazoRuntimeIdentity, type RakazoSendResult } from "./rakazo-client"
import {
  verifyRequestedVsApplied,
  containerIdDigest,
  type AppliedComputeEvidence,
  type RakazoComputeEnforcementPlan,
} from "./rakazo-compute-enforcement"

export const RAKAZO_RUNTIME_ID = "rakazo"
export const RAKAZO_DEFAULT_MODEL = "runtime-default"
/**
 * Rakazo 内部模型供应商(OpenRouter)不受 DCOS 独立绑定/验证控制。
 * providerId 用 runtime-local opaque 标识符,明确不参与 Provider Diversity
 * (Runtime diversity ≠ Provider diversity;DCOS-RAKAZO-ORCHESTRATOR-INTEGRATION-1 §29)。
 */
export const RAKAZO_PROVIDER_ID = "rakazo-internal"

/** descriptor 是 DCOS registry/config 状态。Docker 容器是 OS 级隔离,如实声明。 */
export function createRakazoRuntimeDescriptor(options?: { enabled?: boolean }): RuntimeDescriptor {
  return {
    version: 1,
    id: RAKAZO_RUNTIME_ID,
    provider: RAKAZO_PROVIDER_ID,
    runtimeType: "rakazo-computer",
    capabilities: [
      "browser_interaction",
      "computer_interaction",
      "file_read",
      "file_write",
      "shell",
      "web",
      "research",
      "artifact_generation",
      "structured_output",
    ],
    security: {
      isolationLevel: "os",
      supportsWorkspaceBoundary: true,
      supportsTraceFirewall: true,
      artifactContainment: "verified",
      sideEffectContainment: "sandboxed",
      osSandbox: true,
    },
    economics: { costClass: "medium" },
    serviceTier: "heavy",
    reliability: { class: "pilot" },
    availability: { enabled: options?.enabled ?? true },
    priority: 5,
  }
}

export type RakazoRuntimeOptions = {
  baseUrl?: string
  email?: string
  password?: string
  botId?: string
  botName?: string
  model?: string
  provider?: string
  timeoutMs?: number
  enabled?: boolean
  /** DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1 */
  supervisorToken?: string
  homeRoot?: string
  supervisorUrl?: string
}

/** 从环境读取 Rakazo 配置(.env.local)。 */
export function resolveRakazoRuntimeOptions(env: NodeJS.ProcessEnv = process.env): Required<
  Pick<RakazoRuntimeOptions, "baseUrl" | "email" | "password">
> & Pick<RakazoRuntimeOptions, "botId" | "botName" | "timeoutMs" | "supervisorToken" | "homeRoot" | "supervisorUrl"> {
  return {
    baseUrl: env.RAKAZO_BASE_URL ?? "http://127.0.0.1:3100",
    email: env.RAKAZO_EMAIL ?? "demo@rakazo.local",
    password: env.RAKAZO_PASSWORD ?? "",
    botId: env.RAKAZO_BOT_ID,
    botName: env.RAKAZO_BOT_NAME,
    timeoutMs: env.RAKAZO_TIMEOUT_MS ? Number(env.RAKAZO_TIMEOUT_MS) : undefined,
    supervisorToken: env.RAKAZO_SUPERVISOR_TOKEN,
    homeRoot: env.RAKAZO_HOME_ROOT,
    supervisorUrl: env.RAKAZO_SUPERVISOR_URL,
  }
}

/**
 * RakazoAdapter:真实 API 调用 → normalized result + evidence。
 * 错误码复用既有 Failure Classifier(credential_failure / runtime_unavailable /
 * runtime_timeout / runtime_internal_failure / process_nonzero),不新增 runtime 专属码。
 */
export class RakazoAdapter {
  private readonly client: RakazoClient
  private readonly botId: string | undefined
  private readonly botName: string | undefined
  private readonly timeoutMs: number

  constructor(
    private readonly options: {
      baseUrl: string
      email: string
      password: string
      botId?: string
      botName?: string
      timeoutMs?: number
      model?: string
      provider?: string
      client?: RakazoClient
      /** DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1 */
      supervisorToken?: string
      homeRoot?: string
      supervisorUrl?: string
    },
  ) {
    this.client =
      options.client ??
      new RakazoClient({
        baseUrl: options.baseUrl,
        email: options.email,
        password: options.password,
        supervisorToken: options.supervisorToken,
        homeRoot: options.homeRoot,
        supervisorUrl: options.supervisorUrl,
      })
    this.botId = options.botId
    this.botName = options.botName
    this.timeoutMs = options.timeoutMs ?? 600_000
  }

  describeInvocation(executionId: string) {
    return {
      executionId,
      runtimeId: RAKAZO_RUNTIME_ID,
      modelId: this.options.model ?? RAKAZO_DEFAULT_MODEL,
      // Rakazo 内部模型调用不受 DCOS 独立控制:opaque runtime-local provider,不冒充 Provider Diversity 成员
      providerId: this.options.provider ?? RAKAZO_PROVIDER_ID,
    }
  }

  async execute(request: {
    externalExecutionId: string
    instruction: string
    taskId: string
    requirementsDigest?: string
    expectedArtifacts?: Array<{ relativePath: string }>
    /** DCOS-RAKAZO-COMPUTE-PROFILE-1:DCOS 选定档位(控制面 metadata;Rakazo API 无 profile 字段,applied 不可观测)。 */
    computeProfile?: string
    /** DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1:exact enforcement plan(binding 派生)。 */
    enforcementPlan?: RakazoComputeEnforcementPlan
  }): Promise<ExecutionResult> {
    if (!request.externalExecutionId?.trim()) throw new Error("Rakazo 执行必须使用 DCOS 签发的 externalExecutionId")
    if (!request.instruction.trim()) throw new Error("instruction 不能为空")

    const evidence: ExecutionResult["evidence"] = []
    let runtimeIdentity: RakazoRuntimeIdentity | null = null
    let sent: RakazoSendResult | null = null
    try {
      await this.client.login()
      const botId = await this.client.resolveBotId(this.botId, this.botName)
      evidence.push({
        type: "rakazo",
        trustLevel: "verified",
        summary: `通过 Rakazo oRPC API 派单, bot=${botId}, execution=${request.externalExecutionId}`,
      })
      if (request.computeProfile) {
        evidence.push({
          type: "compute-profile",
          trustLevel: "verified",
          summary: `DCOS 选定档位 profile=${request.computeProfile}(requested;Rakazo API 无 profile 字段,applied resource shape 不可独立观测)`,
        })
      }
      // DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1:substrate enforcement(在 bot 开始工作前验证)
      if (request.enforcementPlan) {
        const plan = request.enforcementPlan
        const comp = await this.client.ensureComputerWithResources({
          botId,
          resources: plan.docker,
          image: plan.imageRef,
        })
        const applied = await this.client.getAppliedResources(comp.id, botId)
        const verify = verifyRequestedVsApplied({ plan, applied })
        if (!verify.ok) {
          return {
            executionId: request.externalExecutionId,
            runtimeId: RAKAZO_RUNTIME_ID,
            status: "failed",
            evidence: [
              ...evidence,
              { type: "compute-enforcement", trustLevel: "verified", summary: verify.reason },
            ],
            error: { code: "compute_enforcement_conflict", message: verify.reason },
          }
        }
        const appliedEvidence: AppliedComputeEvidence = {
          executionId: request.externalExecutionId,
          containerIdDigest: containerIdDigest(comp.id),
          requested: plan.docker,
          applied: verify.applied,
          environmentClass: plan.environmentClass,
          verifiedAt: new Date().toISOString(),
          verifier: "dcos",
        }
        evidence.push({
          type: "compute-enforcement",
          trustLevel: "verified",
          summary:
            `enforcement applied(独立 substrate readback): ` +
            `env=${plan.environmentClass} resource=${plan.resourceClass} ` +
            `memory=${verify.applied.memoryBytes} nanoCpus=${verify.applied.nanoCpus} ` +
            `image=${plan.imageRef} imageDigest=${verify.applied.imageDigest || "n/a"} ` +
            `containerDigest=${appliedEvidence.containerIdDigest} policy=${plan.policyVersion}`,
        })
      }

      // 把 DCOS 任务身份注入 prompt,让 bot 知道自己在执行哪个工单
      const promptParts = [
        `DCOS 工单任务(executionId=${request.externalExecutionId}, taskId=${request.taskId})。`,
        request.requirementsDigest ? `需求摘要: ${request.requirementsDigest}` : undefined,
        request.expectedArtifacts?.length
          ? `完成后请在容器 home 下生成这些文件并报告路径: ${request.expectedArtifacts.map((a) => a.relativePath).join(", ")}`
          : undefined,
        request.instruction,
      ].filter((part): part is string => Boolean(part))

      // Read the runtime-owned API version immediately before run creation. Metadata
      // is best-effort: missing /rpc/health version never blocks execution and is never
      // replaced with package/descriptor/image guesses.
      runtimeIdentity = await this.client.readRuntimeIdentity()
      sent = await this.client.sendTask(botId, promptParts.join("\n\n"))
      evidence.push({
        type: "tool",
        trustLevel: "derived",
        summary: `Rakazo run 已入队 taskId=${sent.taskId} runId=${sent.runId} seq=${sent.seq}`,
      })

      const reply = await this.client.pollForBotReply(botId, sent.seq, this.timeoutMs)
      const digest = digestText(reply)
      evidence.push({
        type: "normalized-fact",
        trustLevel: "derived",
        summary: `bot 回复摘要: ${truncate(reply, 1200)}`,
      })
      evidence.push({
        type: "artifact",
        trustLevel: "verified",
        summary: `结果完整性 digest=sha256:${digest.slice(0, 16)}(回复文本)`,
      })
      const runtimeEvidence = rakazoRuntimeEvidence(runtimeIdentity, sent)
      return {
        executionId: request.externalExecutionId,
        runtimeId: RAKAZO_RUNTIME_ID,
        status: "succeeded",
        output: truncate(reply, 4000),
        evidence,
        // PROVIDER-RECONCILIATION-1:真实 provider 执行引用(Rakazo runId)回传,供 operation 链持久化
        providerExecutionRef: sent.runId,
        ...(runtimeEvidence ? { runtimeEvidence } : {}),
      }
    } catch (err) {
      const runtimeEvidence = rakazoRuntimeEvidence(runtimeIdentity, sent)
      return {
        executionId: request.externalExecutionId,
        runtimeId: RAKAZO_RUNTIME_ID,
        status: "failed",
        evidence,
        ...(sent?.runId ? { providerExecutionRef: sent.runId } : {}),
        ...(runtimeEvidence ? { runtimeEvidence } : {}),
        error: mapRakazoError(err),
      }
    }
  }
}

function rakazoRuntimeEvidence(
  identity: RakazoRuntimeIdentity | null,
  sent: RakazoSendResult | null,
): ExecutionResult["runtimeEvidence"] | undefined {
  if (!identity?.version || !sent?.runId) return undefined
  return {
    runtimeVersion: identity.version,
    sessionRef: `rakazo-run://${sent.runId}`,
    adapterId: "rakazo",
    sourceEvidenceRef: `rakazo-run://${sent.runId}`,
    adapterExtension: {
      taskId: sent.taskId,
      seq: sent.seq,
      versionSource: "/rpc/health",
    },
  }
}

export function mapRakazoError(err: unknown): { code: string; message: string } {
  if (err instanceof RakazoClientError) {
    switch (err.code) {
      case "login_failed":
      case "not_authenticated":
        return { code: "credential_failure", message: `Rakazo 凭据/鉴权失败: ${err.message}` }
      case "timeout":
        return { code: "runtime_timeout", message: `Rakazo 执行超时: ${err.message}` }
      case "send_failed":
        if (err.status === 401 || err.status === 403) {
          return { code: "credential_failure", message: `Rakazo API 鉴权失败 HTTP ${err.status}` }
        }
        return { code: "runtime_internal_failure", message: `Rakazo API 调用失败: ${err.message}` }
      default:
        return { code: "runtime_internal_failure", message: err.message }
    }
  }
  // fetch 层网络错误(Node fetch 抛 TypeError "fetch failed")
  if (err instanceof TypeError) {
    return { code: "runtime_unavailable", message: `Rakazo API 不可达: ${err.message}` }
  }
  return { code: "unknown", message: err instanceof Error ? err.message : String(err) }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max) + `…(截断,共 ${value.length} 字符)`
}

/**
 * RakazoRuntime:真实 Runtime(ExecutionRuntime 契约)。
 * descriptor 是 DCOS registry 状态;execute 复用 adapter。
 */
export class RakazoRuntime implements ExecutionRuntime {
  private readonly _descriptor: RuntimeDescriptor

  constructor(private readonly options: RakazoRuntimeOptions) {
    this._descriptor = createRakazoRuntimeDescriptor({ enabled: options.enabled })
  }

  descriptor(): RuntimeDescriptor {
    return this._descriptor
  }

  /** 配置可用性检查(仅检查必需配置是否存在,不动态探测/不碰凭据值)。 */
  configured(): boolean {
    const cfg = resolveRakazoRuntimeOptions()
    return Boolean(
      (this.options.password ?? cfg.password) &&
      (this.options.baseUrl ?? cfg.baseUrl) &&
      (this.options.email ?? cfg.email),
    )
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const cfg = resolveRakazoRuntimeOptions()
    const adapter = new RakazoAdapter({
      baseUrl: this.options.baseUrl ?? cfg.baseUrl,
      email: this.options.email ?? cfg.email,
      password: this.options.password ?? cfg.password,
      botId: this.options.botId ?? cfg.botId,
      botName: this.options.botName ?? cfg.botName,
      timeoutMs: this.options.timeoutMs ?? cfg.timeoutMs ?? 600_000,
      model: this.options.model ?? RAKAZO_DEFAULT_MODEL,
      provider: this.options.provider ?? RAKAZO_PROVIDER_ID,
      supervisorToken: this.options.supervisorToken ?? cfg.supervisorToken,
      homeRoot: this.options.homeRoot ?? cfg.homeRoot,
      supervisorUrl: this.options.supervisorUrl ?? cfg.supervisorUrl,
    })
    const executionId = (request as { externalExecutionId?: string }).externalExecutionId ?? "rakazo-" + randomUUID()
    return adapter.execute({
      externalExecutionId: executionId,
      instruction: request.instruction,
      taskId: request.taskId,
      requirementsDigest: (request as { requirementsDigest?: string }).requirementsDigest,
      computeProfile: request.computeProfile,
      enforcementPlan: (request as { enforcementPlan?: RakazoComputeEnforcementPlan }).enforcementPlan,
      expectedArtifacts: request.expectedArtifacts,
    })
  }
}
