/**
 * Hermes Agent Runtime(DCOS-RUNTIME-ADAPTER-REAL-2,真实第二 Runtime)。
 * runtimeId=hermes-agent,provider=hermes,Class B 契约:
 *   进程 exit code + bounded text + 可识别 artifact(adapter 独立验证)。
 * 复用:ExecutionRuntime 契约 / resolveApprovedHarnessWorkspace 路径 containment /
 *       runDshProcess bounded runner。
 * 诚实声明:hermes agent 默认从用户 home 根操作;workspace 边界为 DCOS 验证级
 * (path guard != OS sandbox;agent 理论上可访问 workspace 外 — Known Limitation)。
 */
import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { tmpdir } from "node:os"
import { resolveApprovedHarnessWorkspace } from "@/lib/harness/adapter"
import { runDshProcess, resolveHermesBinaryPath, resolveHermesVersion } from "@/lib/runtimes/hermes-process"
import type { DshProcessOutcome, DshProcessRunner } from "@/lib/harness/dsh-process"
import type { ExecutionRequest, ExecutionResult, ExecutionRuntime, RuntimeDescriptor } from "@/lib/execution-router/types"
import type { RuntimeInvocationBinding } from "@/lib/execution-dispatch/integrity"
import { parseHermesUsageFile, type HermesUsageFile } from "@/lib/providers/usage"

export const HERMES_DEFAULT_MODEL = "deepseek-v4-flash"
/** PROVIDER-BINDING-INTEGRITY-1:hermes 默认 provider(本机 config 审计:deepseek)。 */
export const HERMES_DEFAULT_PROVIDER = "deepseek"
export const HERMES_RUNTIME_ID = "hermes-agent"

/** 真实 Harness 审计确认的默认模型(provider=DeepSeek)。 */
export function createHermesRuntimeDescriptor(options?: { enabled?: boolean }): RuntimeDescriptor {
  return {
    version: 1,
    id: HERMES_RUNTIME_ID,
    provider: "hermes",
    runtimeType: "hermes-agent",
    capabilities: ["code_edit", "file_read", "file_write", "shell"],
    security: {
      isolationLevel: "workspace",
      supportsWorkspaceBoundary: true,
      supportsTraceFirewall: true,
      artifactContainment: "verified",
      sideEffectContainment: "verified-output-only",
      osSandbox: false,
    },
    economics: { costClass: "medium" },
    serviceTier: "standard",
    reliability: { class: "pilot" },
    availability: { enabled: options?.enabled ?? true },
    priority: 8,
  }
}

export type HermesAdapterOptions = {
  hermesBin: string
  model?: string
  /** PROVIDER-DIVERSITY-1:显式 provider 切换(实测契约 --provider <provider>)。 */
  provider?: string
  timeoutMs?: number
  maxOutputBytes?: number
  runner?: DshProcessRunner
  env?: NodeJS.ProcessEnv
}

export type HermesExecutionRequest = {
  externalExecutionId: string
  instruction: string
  workspace: string
  expectedArtifacts?: Array<{ relativePath: string; expectedContent?: string }>
}

type HermesArtifactBaseline = {
  artifact: { relativePath: string; expectedContent?: string }
  absolutePath: string
  existed: boolean
  sha256?: string
}

type HermesArtifactVerification = {
  evidence: { type: string; summary: string; trustLevel: string }
  valid: boolean
  reason?: string
}

function isInside(root: string, candidate: string): boolean {
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root
  const normalizedCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate
  const pathFromRoot = relative(normalizedRoot, normalizedCandidate)
  return pathFromRoot === "" || (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot))
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex")
}

function redactOutput(value: string, env: NodeJS.ProcessEnv): string {
  let redacted = value
  const secrets = [env.DEEPSEEK_API_KEY, env.HERMES_API_KEY].filter((secret): secret is string => Boolean(secret))
  for (const secret of secrets) redacted = redacted.split(secret).join("[REDACTED]")
  return redacted
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
}

function resolveHermesExpectedArtifact(workspace: string, artifact: { relativePath: string; expectedContent?: string }): HermesArtifactBaseline {
  if (!artifact.relativePath.trim() || isAbsolute(artifact.relativePath)) {
    throw new Error("Hermes expected artifact 必须是非空相对路径。")
  }
  if (artifact.relativePath.split(/[\\/]/).includes("..")) {
    throw new Error("Hermes expected artifact 路径越界(不允许 .. 段)。")
  }
  const absolutePath = resolve(workspace, artifact.relativePath)
  if (!isInside(workspace, absolutePath)) throw new Error("Hermes expected artifact 超出授权 workspace。")
  const canonicalParent = realpathSync.native(dirname(absolutePath))
  if (!isInside(workspace, canonicalParent)) throw new Error("Hermes expected artifact 的父目录超出授权 workspace。")
  if (!existsSync(absolutePath)) return { artifact, absolutePath, existed: false }
  const canonicalPath = realpathSync.native(absolutePath)
  if (!isInside(workspace, canonicalPath) || !statSync(canonicalPath).isFile()) {
    throw new Error("Hermes expected artifact 不是授权 workspace 内的普通文件。")
  }
  return { artifact, absolutePath, existed: true, sha256: sha256(readFileSync(canonicalPath)) }
}

function verifyHermesArtifact(workspace: string, baseline: HermesArtifactBaseline): HermesArtifactVerification {
  const { artifact, absolutePath } = baseline
  if (!existsSync(absolutePath)) {
    return { valid: false, reason: artifact.relativePath + " 未生成。", evidence: { type: "file", trustLevel: "derived", summary: "预期 artifact 未生成:" + artifact.relativePath } }
  }
  const canonicalPath = realpathSync.native(absolutePath)
  if (!isInside(workspace, canonicalPath) || !statSync(canonicalPath).isFile()) {
    return { valid: false, reason: "解析到 workspace 外或非普通文件。", evidence: { type: "file", trustLevel: "verified", summary: "拒绝越界或非普通 artifact:" + artifact.relativePath } }
  }
  const content = readFileSync(canonicalPath)
  const actualSha256 = sha256(content)
  const expectedSha256 = artifact.expectedContent === undefined ? undefined : sha256(artifact.expectedContent)
  const contentMatches = expectedSha256 === undefined || expectedSha256 === actualSha256
  const mutation = baseline.existed ? (baseline.sha256 === actualSha256 ? "unchanged" : "modified") : "created"
  return {
    valid: contentMatches,
    reason: contentMatches ? undefined : artifact.relativePath + " 内容不符合 DCOS 预期。",
    evidence: {
      type: "file",
      trustLevel: "verified",
      summary: contentMatches
        ? "已核验 artifact:" + artifact.relativePath + "(" + mutation + ",sha256=" + actualSha256.slice(0, 12) + ")"
        : "artifact 内容核验失败:" + artifact.relativePath,
    },
  }
}


/** 构建 hermes argv:instruction 作为单一 argv 元素(shell:false,无拼接注入面)。 */
export function buildHermesArgs(input: {
  instruction: string
  workspace: string
  model: string
  provider?: string
  usageFile?: string
}): string[] {
  // hermes agent 从用户 home 根操作(实测);adapter 把 workspace 绝对路径注入 instruction,
  // 让 agent 在指定目录内执行文件操作;DCOS 事后按 canonical containment 验证 artifact。
  const fullInstruction = "Work directory: " + input.workspace + ". " + input.instruction
  const args = ["-z", fullInstruction, "--cli", "--no-restore-cwd", "-m", input.model]
  if (input.provider) args.push("--provider", input.provider)
  // DCOS-PROVIDER-PRICING-EVIDENCE-1:结构化 token usage(runtime-structured-metadata;解析后落 allowlisted evidence)
  if (input.usageFile) {
    args.push("--usage-file", input.usageFile)
  }
  return args
}

/**
 * HermesAgentAdapter:真实进程调用 → artifact 独立验证 → 统一 ExecutionResult。
 * 错误码直接使用既有 Failure Classifier 分类(process_nonzero / runtime_timeout /
 * credential_failure / runtime_unavailable / runtime_internal_failure / unknown),
 * 绝不新增 runtime 专属错误码绕过 Fallback policy;未知 → unknown(fail closed)。
 */
export class HermesAgentAdapter {
  private readonly model: string
  private readonly provider: string | undefined
  private readonly timeoutMs: number
  private readonly maxOutputBytes: number
  private readonly runner: DshProcessRunner
  private readonly env: NodeJS.ProcessEnv

  constructor(private readonly options: HermesAdapterOptions) {
    this.model = options.model ?? HERMES_DEFAULT_MODEL
    this.provider = options.provider
    this.timeoutMs = options.timeoutMs ?? 300_000
    this.maxOutputBytes = options.maxOutputBytes ?? 64 * 1024
    this.runner = options.runner ?? runDshProcess
    this.env = options.env ?? process.env
  }

  /**
   * PROVIDER-BINDING-INTEGRITY-1:声明本次 invocation 计划(真正 spawn 前)。
   * providerId 只来自 trusted invocation config;不读 stdout/模型输出。
   * provider 缺失时 fail closed(不默默回退 runtime default)。
   */
  describeInvocation(executionId: string): RuntimeInvocationBinding {
    if (!this.provider) {
      throw new Error("provider_binding_missing: Hermes invocation 未声明 provider,不允许使用 runtime default 代替。")
    }
    return {
      executionId,
      runtimeId: HERMES_RUNTIME_ID,
      modelId: this.model,
      providerId: this.provider,
    }
  }

  async execute(request: HermesExecutionRequest): Promise<ExecutionResult> {
    if (!request.externalExecutionId?.trim()) throw new Error("Hermes 执行必须使用 DCOS 签发的 externalExecutionId。")
    if (!request.instruction.trim()) throw new Error("instruction 不能为空。")
    const projectRoot = request.workspace.split(/[\\/]/).slice(0, -1).join(process.platform === "win32" ? "\\" : "/") || "."
    const workspace = resolveApprovedHarnessWorkspace(projectRoot, request.workspace)
    const baselines = (request.expectedArtifacts ?? []).map((artifact) => resolveHermesExpectedArtifact(workspace, artifact))
    // DCOS-PROVIDER-PRICING-EVIDENCE-1:结构化 usage(runtime-structured-metadata;解析后落 allowlisted evidence,不落原始 provider 响应)
    const usageFile = join(tmpdir(), `dcos-hermes-usage-${request.externalExecutionId.replace(/[^a-zA-Z0-9_.-]/g, "")}.json`)
    const args = buildHermesArgs({ instruction: request.instruction, workspace, model: this.model, provider: this.provider, usageFile })
    const outcome = await this.runner({
      invocation: { command: this.options.hermesBin, prefixArgs: [], version: undefined },
      args,
      cwd: workspace,
      timeoutMs: this.timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      env: this.env,
    })
    // usage 解析:缺文件/解析失败 → undefined(unknown,不猜);失败不改变 execution status
    let usage: ExecutionResult["usage"] | undefined
    try {
      const raw = JSON.parse(readFileSync(usageFile, "utf8")) as HermesUsageFile
      const parsed = parseHermesUsageFile({
        raw,
        executionId: request.externalExecutionId,
        runtimeId: HERMES_RUNTIME_ID,
        providerId: this.provider ?? "unknown",
        dcosModelId: this.model,
      })
      if (parsed) {
        usage = {
          inputTokens: parsed.inputTokens,
          outputTokens: parsed.outputTokens,
          cachedInputTokens: parsed.cachedInputTokens,
          sourceType: "runtime-structured-metadata",
        }
      }
    } catch {
      /* usage 不可得 → unknown */
    } finally {
      try {
        rmSync(usageFile, { force: true })
      } catch {
        /* ignore */
      }
    }
    const stdout = redactOutput(outcome.stdout, this.env).trim()
    const stderr = redactOutput(outcome.stderr, this.env).trim()
    const artifactVerifications = baselines.map((baseline) => verifyHermesArtifact(workspace, baseline))
    const artifactErrors = artifactVerifications.filter((v) => !v.valid).map((v) => v.reason ?? "artifact verification failed")
    const error = this.mapError(outcome, artifactErrors)
    const evidence = [
      { type: "command", trustLevel: "verified" as const, summary: "以 shell:false 启动 hermes oneshot(headless argv)。" },
      { type: "command", trustLevel: "verified" as const, summary: "hermes 进程结果:" + outcome.kind + ",exit=" + String(outcome.exitCode ?? "null") + "。" },
      ...artifactVerifications.map((v) => v.evidence),
    ]
    if (stdout) evidence.push({ type: "log", trustLevel: "raw" as const, summary: stdout.slice(0, 2000) })
    if (stderr) evidence.push({ type: "log", trustLevel: "raw" as const, summary: stderr.slice(0, 2000) })
    return {
      executionId: request.externalExecutionId,
      runtimeId: HERMES_RUNTIME_ID,
      status: error ? "failed" : "succeeded",
      output: stdout || undefined,
      evidence,
      error,
      usage,
    }
  }

  private mapError(
    outcome: DshProcessOutcome,
    artifactErrors: string[],
  ): { code?: string; message: string } | undefined {
    if (outcome.kind === "timeout") {
      return { code: "runtime_timeout", message: "hermes 执行超时,已请求清理子进程。" }
    }
    if (outcome.kind === "output-limit") {
      return { code: "runtime_internal_failure", message: "hermes 输出超过 DCOS 上限,执行已终止。" }
    }
    if (outcome.kind === "spawn-error") {
      return { code: "runtime_unavailable", message: outcome.errorMessage ?? "hermes 进程无法启动。" }
    }
    if (outcome.exitCode !== 0) {
      const lower = outcome.stderr.toLowerCase() + " " + outcome.stdout.toLowerCase()
      if (/credential|authentication|unauthorized|api.?key|401/.test(lower)) {
        return { code: "credential_failure", message: "hermes 凭据/鉴权失败。" }
      }
      return { code: "process_nonzero", message: "hermes 以非零退出码结束:" + String(outcome.exitCode ?? "unknown") + "。" }
    }
    if (artifactErrors.length > 0) {
      return { code: "process_nonzero", message: artifactErrors.join(" ") }
    }
    return undefined
  }
}

/**
 * HermesRuntime:真实第二 Runtime(ExecutionRuntime 契约)。
 * descriptor 是 DCOS registry 状态;execute 复用 adapter + bounded runner。
 */
export class HermesRuntime implements ExecutionRuntime {
  private readonly _descriptor: RuntimeDescriptor

  constructor(private readonly options: {
    projectRoot: string
    hermesBin?: string
    model?: string
    /** PROVIDER-DIVERSITY-1:显式 provider(如 openrouter)。 */
    provider?: string
    timeoutMs?: number
    enabled?: boolean
  }) {
    this._descriptor = createHermesRuntimeDescriptor({ enabled: options.enabled })
  }

  descriptor(): RuntimeDescriptor {
    return this._descriptor
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const hermesBin = resolveHermesBinaryPath({ hermesBin: this.options.hermesBin })
    const adapter = new HermesAgentAdapter({
      hermesBin,
      model: this.options.model ?? HERMES_DEFAULT_MODEL,
      // PROVIDER-BINDING-INTEGRITY-1:provider 缺省时显式绑定 hermes 默认 provider(deepseek),
      // 不把 "default" 当未知 provider;调用方仍可传 openrouter 覆盖。
      provider: this.options.provider ?? HERMES_DEFAULT_PROVIDER,
      timeoutMs: this.options.timeoutMs ?? 300_000,
    })
    const executionId = request.externalExecutionId ?? "hermes-" + randomUUID()
    const runtimeVersion = await resolveHermesVersion(hermesBin)
    const result = await adapter.execute({
      externalExecutionId: executionId,
      instruction: request.instruction,
      workspace: request.workspace ?? ".",
      expectedArtifacts: request.expectedArtifacts,
    })
    return {
      ...result,
      ...(runtimeVersion
        ? {
            runtimeEvidence: {
              runtimeVersion,
              sessionRef: `hermes-process://${result.executionId}`,
              adapterId: "hermes" as const,
              sourceEvidenceRef: `hermes-process://${result.executionId}`,
              adapterExtension: {
                model: this.options.model ?? HERMES_DEFAULT_MODEL,
                provider: this.options.provider ?? HERMES_DEFAULT_PROVIDER,
              },
            },
          }
        : {}),
    }
  }
}

export { resolveHermesBinaryPath, resolveHermesVersion, HERMES_VERSION_RE } from "@/lib/runtimes/hermes-process"
