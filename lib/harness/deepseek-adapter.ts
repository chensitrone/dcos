import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, relative, resolve } from "node:path"

import { resolveApprovedHarnessWorkspace, type HarnessAdapter } from "@/lib/harness/adapter"
import {
  assertHarnessProjection,
  auditHarnessToolCalls,
  checkHarnessArtifactScopes,
  HarnessEnforcementError,
} from "@/lib/runtime-enforcement/harness"
import { ToolEnforcementEvidenceStore } from "@/lib/runtime-enforcement/evidence"
import {
  buildDshEnvironment,
  resolveDshInvocation,
  runDshProcess,
  type DshInvocation,
  type DshProcessOutcome,
  type DshProcessRunner,
} from "@/lib/harness/dsh-process"
import {
  createHarnessSessionBinding,
  isPathInside,
  resolveHarnessSessionBindingPaths,
} from "@/lib/harness/session/binding"
import { parseHarnessSession } from "@/lib/harness/session/parse"
import {
  resolveHarnessSessionLimits,
  type HarnessSessionBinding,
  type HarnessSessionLimits,
} from "@/lib/harness/session/types"
import { HarnessLifecycleCollector } from "@/lib/harness/stability/snapshot"
import type { HarnessLifecycleProcessFacts } from "@/lib/harness/stability/types"
import type {
  HarnessEvidence,
  HarnessExecutionRequest,
  HarnessExecutionResult,
  HarnessExpectedArtifact,
} from "@/lib/harness/types"
import type { RuntimeInvocationBinding } from "@/lib/execution-dispatch/integrity"

type DeepSeekHarnessAdapterOptions = {
  projectRoot: string
  invocation?: DshInvocation
  runner?: DshProcessRunner
  timeoutMs?: number
  maxOutputBytes?: number
  env?: NodeJS.ProcessEnv
  session?: {
    approvedRoot: string
    limits?: Partial<HarnessSessionLimits>
  }
  stability?: {
    pilot: string
    collector: HarnessLifecycleCollector
  }
  /** DCOS-RUNTIME-ENFORCEMENT-HARNESS-INTEGRATION-1:tool enforcement evidence root(可选,缺失则不落盘)。 */
  enforcementEvidenceRoot?: string
}

type ArtifactBaseline = {
  artifact: HarnessExpectedArtifact
  absolutePath: string
  existed: boolean
  sha256?: string
}

type ArtifactVerification = {
  evidence: HarnessEvidence
  valid: boolean
  reason?: string
}

const DEFAULT_TIMEOUT_MS = 120_000
const TASK_PREFIX = "DCOS controlled task. "

type SessionConfiguration = {
  approvedRoot: string
  limits: HarnessSessionLimits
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

function resolveExpectedArtifact(
  workspace: string,
  artifact: HarnessExpectedArtifact,
): ArtifactBaseline {
  if (!artifact.relativePath.trim() || isAbsolute(artifact.relativePath)) {
    throw new Error("Harness expected artifact 必须是非空相对路径。")
  }
  const absolutePath = resolve(workspace, artifact.relativePath)
  if (!isInside(workspace, absolutePath)) {
    throw new Error("Harness expected artifact 超出授权 workspace。")
  }

  const canonicalParent = realpathSync.native(dirname(absolutePath))
  if (!isInside(workspace, canonicalParent)) {
    throw new Error("Harness expected artifact 的父目录超出授权 workspace。")
  }

  if (!existsSync(absolutePath)) return { artifact, absolutePath, existed: false }
  const canonicalPath = realpathSync.native(absolutePath)
  if (!isInside(workspace, canonicalPath) || !statSync(canonicalPath).isFile()) {
    throw new Error("Harness expected artifact 不是授权 workspace 内的普通文件。")
  }
  return {
    artifact,
    absolutePath,
    existed: true,
    sha256: sha256(readFileSync(canonicalPath)),
  }
}

function verifyArtifact(workspace: string, baseline: ArtifactBaseline): ArtifactVerification {
  const { artifact, absolutePath } = baseline
  if (!existsSync(absolutePath)) {
    return {
      valid: false,
      reason: `${artifact.relativePath} 未生成。`,
      evidence: {
        type: "file",
        trustLevel: "derived",
        summary: `预期 artifact 未生成：${artifact.relativePath}`,
        uri: artifact.relativePath,
        metadata: { exists: false },
      },
    }
  }

  const canonicalPath = realpathSync.native(absolutePath)
  if (!isInside(workspace, canonicalPath) || !statSync(canonicalPath).isFile()) {
    return {
      valid: false,
      reason: `${artifact.relativePath} 解析到 workspace 外或不是普通文件。`,
      evidence: {
        type: "file",
        trustLevel: "verified",
        summary: `拒绝越界或非普通 artifact：${artifact.relativePath}`,
        uri: artifact.relativePath,
        metadata: { exists: true, accepted: false },
      },
    }
  }

  const content = readFileSync(canonicalPath)
  const actualSha256 = sha256(content)
  const expectedSha256 = artifact.expectedContent === undefined
    ? undefined
    : sha256(artifact.expectedContent)
  const contentMatches = expectedSha256 === undefined || expectedSha256 === actualSha256
  const mutation = baseline.existed
    ? baseline.sha256 === actualSha256 ? "unchanged" : "modified"
    : "created"

  return {
    valid: contentMatches,
    reason: contentMatches ? undefined : `${artifact.relativePath} 内容不符合 DCOS 预期。`,
    evidence: {
      type: "file",
      trustLevel: "verified",
      summary: contentMatches
        ? `已核验 artifact：${artifact.relativePath}（${mutation}）`
        : `artifact 内容核验失败：${artifact.relativePath}`,
      uri: artifact.relativePath,
      metadata: {
        exists: true,
        mutation,
        bytes: content.byteLength,
        sha256: actualSha256,
        expectedSha256,
        contentMatches,
      },
    },
  }
}

function redactOutput(value: string, env: NodeJS.ProcessEnv): string {
  let redacted = value
  const secrets = [env.DEEPSEEK_API_KEY].filter((secret): secret is string => Boolean(secret))
  for (const secret of secrets) redacted = redacted.split(secret).join("[REDACTED]")
  return redacted
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
}

function processError(outcome: DshProcessOutcome, artifactErrors: string[]) {
  if (outcome.kind === "timeout") {
    return { code: "DSH_TIMEOUT", message: "dsh 执行超时，已请求清理子进程。" }
  }
  if (outcome.kind === "output-limit") {
    return { code: "DSH_OUTPUT_LIMIT", message: "dsh 输出超过 DCOS 上限，执行已终止。" }
  }
  if (outcome.kind === "spawn-error") {
    return { code: "DSH_SPAWN_ERROR", message: outcome.errorMessage ?? "dsh 进程无法启动。" }
  }
  if (outcome.exitCode !== 0) {
    return { code: "DSH_EXIT_NONZERO", message: `dsh 以非零退出码结束：${outcome.exitCode ?? "unknown"}。` }
  }
  if (artifactErrors.length > 0) {
    return { code: "DSH_ARTIFACT_VERIFICATION_FAILED", message: artifactErrors.join(" ") }
  }
  return undefined
}

export class DeepSeekHarnessAdapter implements HarnessAdapter {
  private readonly projectRoot: string
  private readonly invocation: DshInvocation
  private readonly runner: DshProcessRunner
  private readonly timeoutMs: number
  private readonly maxOutputBytes?: number
  private readonly env: NodeJS.ProcessEnv
  private readonly session?: SessionConfiguration
  private readonly stability?: DeepSeekHarnessAdapterOptions["stability"]
  private readonly enforcementEvidenceRoot?: string

  constructor(options: DeepSeekHarnessAdapterOptions) {
    this.projectRoot = realpathSync.native(options.projectRoot)
    this.invocation = options.invocation ?? resolveDshInvocation()
    this.runner = options.runner ?? runDshProcess
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxOutputBytes = options.maxOutputBytes
    this.env = options.env ?? buildDshEnvironment()
    this.enforcementEvidenceRoot = options.enforcementEvidenceRoot
    if (options.session) {
      const approvedRoot = realpathSync.native(options.session.approvedRoot)
      const temporaryRoot = realpathSync.native(tmpdir())
      if (!isPathInside(temporaryRoot, approvedRoot)) {
        throw new Error("Harness Session approvedRoot 必须位于 OS 临时目录内。")
      }
      this.session = {
        approvedRoot,
        limits: resolveHarnessSessionLimits(options.session.limits),
      }
    }
    if (options.stability && !this.session) {
      throw new Error("Harness stability diagnostics 需要独立 Session root。")
    }
    this.stability = options.stability
  }

  /**
   * PROVIDER-BINDING-INTEGRITY-1:Harness 为 fixed-provider runtime。
   * invocation provider 固定为 deepseek(model runtime-default,真实契约不支持显式模型选择)。
   * 作为 adapter trusted fact 声明;不读 stdout 自报。
   */
  describeInvocation(executionId: string): RuntimeInvocationBinding {
    return {
      executionId,
      runtimeId: "deepseek-harness",
      modelId: "runtime-default",
      providerId: "deepseek",
    }
  }

  async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionResult> {
    if (!request.externalExecutionId?.trim()) {
      throw new Error("真实 Harness 执行必须使用 DCOS 签发的 externalExecutionId。")
    }
    const executionId = request.externalExecutionId
    if (!request.instruction.trim()) throw new Error("instruction 不能为空。")

    // DCOS-RUNTIME-ENFORCEMENT-HARNESS-INTEGRATION-1:PRE-SPAWN gate。
    // 无 projection → dsh 禁止启动(tool invocation count = 0);声明 artifact
    // 超出 projection filesystem.write scopes → 同样禁止启动。
    const projection = assertHarnessProjection(request.authorityProjection)
    const artifactViolations = checkHarnessArtifactScopes({
      projection,
      artifacts: request.expectedArtifacts ?? [],
    })
    if (artifactViolations.length > 0) {
      throw new HarnessEnforcementError("ARTIFACT_SCOPE_DENIED", "expectedArtifacts 超出 projection scopes: " + artifactViolations.join("; "))
    }
    const enforcementEvidence = this.enforcementEvidenceRoot
      ? new ToolEnforcementEvidenceStore(this.enforcementEvidenceRoot)
      : undefined

    const workspace = resolveApprovedHarnessWorkspace(this.projectRoot, request.workspace)
    const baselines = (request.expectedArtifacts ?? []).map((artifact) => (
      resolveExpectedArtifact(workspace, artifact)
    ))
    const lifecycle = this.stability?.collector
    const processFacts: HarnessLifecycleProcessFacts = {}
    if (this.session && this.stability) {
      const paths = resolveHarnessSessionBindingPaths({
        approvedRoot: this.session.approvedRoot,
        dcosExecutionId: request.externalExecutionId,
      })
      lifecycle?.register({
        executionId: request.externalExecutionId,
        executionIdHash: paths.executionIdHash,
        approvedRoot: this.session.approvedRoot,
        executionRoot: paths.executionRoot,
        sessionRoot: paths.sessionRoot,
        ownershipMarkerPath: paths.ownershipMarkerPath,
      })
      lifecycle?.capture(request.externalExecutionId, "before_root_create", { process: processFacts })
    }
    const sessionBinding: HarnessSessionBinding | undefined = this.session
      ? createHarnessSessionBinding({
          approvedRoot: this.session.approvedRoot,
          dcosExecutionId: request.externalExecutionId,
          dshVersion: this.invocation.version ?? "unknown",
          workspace,
          ownershipPilot: this.stability?.pilot,
        })
      : undefined
    if (sessionBinding && lifecycle) {
      lifecycle.capture(request.externalExecutionId, "after_root_create", { process: processFacts })
    }
    const processArgs = ["--profile", "headless"]
    if (sessionBinding) processArgs.push("--patch", sessionBinding.patchPath)
    processArgs.push(`${TASK_PREFIX}${request.instruction}`)
    if (sessionBinding && lifecycle) {
      lifecycle.capture(request.externalExecutionId, "before_spawn", {
        process: { ...processFacts, spawnAttempted: false },
      })
    }
    const outcome = await this.runner({
      invocation: this.invocation,
      args: processArgs,
      cwd: workspace,
      timeoutMs: this.timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      env: this.env,
      onLifecycleEvent: sessionBinding && lifecycle
        ? (event) => {
            if (event.type === "spawn-returned") {
              Object.assign(processFacts, {
                spawnAttempted: true,
                childHandleCreated: true,
                pid: event.pid,
                running: false,
              })
              if (!lifecycle.hasPhase(executionId, "after_spawn")) {
                lifecycle.capture(executionId, "after_spawn", { process: processFacts })
              }
              return
            }
            if (event.type === "spawn-succeeded") {
              Object.assign(processFacts, {
                spawnAttempted: true,
                childHandleCreated: true,
                spawnSucceeded: true,
                pid: event.pid,
                running: true,
              })
              if (!lifecycle.hasPhase(executionId, "running")) {
                lifecycle.capture(executionId, "running", { process: processFacts })
              }
              return
            }
            Object.assign(processFacts, {
              pid: event.pid,
              running: false,
              exitCode: event.exitCode,
              signal: event.signal,
              outcomeKind: event.outcomeKind,
            })
            if (!lifecycle.hasPhase(executionId, "after_exit")) {
              lifecycle.capture(executionId, "after_exit", { process: processFacts })
            }
          }
        : undefined,
    })

    Object.assign(processFacts, {
      spawnAttempted: true,
      childHandleCreated: outcome.kind !== "spawn-error" || outcome.pid !== undefined,
      spawnSucceeded: outcome.kind !== "spawn-error",
      pid: outcome.pid,
      running: false,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      outcomeKind: outcome.kind,
    })
    if (sessionBinding && lifecycle) {
      if (!lifecycle.hasPhase(request.externalExecutionId, "after_spawn")) {
        lifecycle.capture(request.externalExecutionId, "after_spawn", { process: processFacts })
      }
      if (!lifecycle.hasPhase(request.externalExecutionId, "running")) {
        lifecycle.capture(request.externalExecutionId, "running", { process: processFacts })
      }
      if (!lifecycle.hasPhase(request.externalExecutionId, "after_exit")) {
        lifecycle.capture(request.externalExecutionId, "after_exit", { process: processFacts })
      }
    }

    const stdout = redactOutput(outcome.stdout, this.env).trim()
    const stderr = redactOutput(outcome.stderr, this.env).trim()
    const artifactVerifications = baselines.map((baseline) => verifyArtifact(workspace, baseline))
    const artifactErrors = artifactVerifications
      .filter((verification) => !verification.valid)
      .map((verification) => verification.reason ?? "artifact verification failed")
    if (sessionBinding && lifecycle) {
      lifecycle.capture(request.externalExecutionId, "before_parse", { process: processFacts })
    }
    const session = sessionBinding && this.session
      ? parseHarnessSession(sessionBinding, this.session.limits, {
          onDiscoveryComplete: (observation) => {
            lifecycle?.capture(executionId, "after_discovery", {
              process: processFacts,
              session: observation.status === "succeeded"
                ? { discoveryStatus: "succeeded" }
                : {
                    discoveryStatus: observation.status,
                    errorCode: observation.errorCode,
                  },
            })
          },
        })
      : undefined
    // DCOS-RUNTIME-ENFORCEMENT-HARNESS-INTEGRATION-1:POST-HOC audit of
    // observed tool/call events against the projection(capability level)。
    // only tool/CALL events are tool invocations; tool/result events carry no
    // tool name and must NOT be audited as calls
    const observedToolCalls = (session?.evidence ?? [])
      .filter((entry) => entry.type === "tool" && (entry.metadata as Record<string, unknown> | undefined)?.sessionEventType === "tool/call")
      .map((entry) => ({
        name: String((entry.metadata as Record<string, unknown> | undefined)?.name ?? "unknown"),
        summary: entry.summary,
      }))
    const audit = await auditHarnessToolCalls({
      toolCalls: observedToolCalls,
      projection,
      executionId,
      runtimeId: "deepseek-harness",
      evidence: enforcementEvidence,
      now: new Date(),
    })
    const toolViolations = audit.denied
    const baseError = processError(outcome, artifactErrors)
    const enforcementError = toolViolations.length > 0
      ? { code: "TOOL_ENFORCEMENT_DENIED", message: "harness tool call 超出 projection: " + toolViolations.map((v) => v.toolName).join(", ") }
      : undefined
    const error = baseError ?? enforcementError
    if (sessionBinding && lifecycle) {
      lifecycle.capture(request.externalExecutionId, "after_parse", {
        process: processFacts,
        session: session
          ? {
              discoveryStatus: lifecycle.hasPhase(request.externalExecutionId, "after_discovery")
                ? undefined
                : "not_attempted",
              parseStatus: session.status,
              errorCode: session.errorCode,
            }
          : { discoveryStatus: "not_attempted", parseStatus: "unavailable" },
      })
    }

    const evidence: HarnessEvidence[] = [
      {
        type: "command",
        trustLevel: "verified",
        summary: "以 shell:false 启动 dsh headless one-shot。",
        metadata: {
          cwd: workspace,
          pid: outcome.pid,
          runtimeVersion: this.invocation.version,
          taskTransport: "single-argv",
        },
      },
      {
        type: "command",
        trustLevel: "verified",
        summary: `dsh 进程结果：${outcome.kind}，exit=${outcome.exitCode ?? "null"}。`,
        metadata: {
          kind: outcome.kind,
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          cleanupConfirmed: outcome.cleanupConfirmed,
          startedAt: outcome.startedAt,
          finishedAt: outcome.finishedAt,
        },
      },
      ...artifactVerifications.map((verification) => verification.evidence),
    ]
    if (sessionBinding && session) {
      evidence.push({
        type: "artifact",
        trustLevel: session.status === "supported" ? "verified" : "derived",
        summary: session.status === "supported"
          ? "Session artifact 已通过本次 execution 独立 root、路径和版本校验。"
          : `Session evidence 不可用：${session.errorCode ?? session.status}。`,
        metadata: {
          sessionRoot: sessionBinding.sessionRoot,
          artifactPaths: session.artifactPaths,
          artifactCount: session.artifactCount,
          sessionStatus: session.status,
          sessionFormat: session.format,
          errorCode: session.errorCode,
          unknownEventCount: session.unknownEventCount,
          ignoredKnownEventCount: session.ignoredKnownEventCount,
        },
      })
      evidence.push(...session.evidence)
    }
    if (stdout) {
      evidence.push({ type: "log", trustLevel: "raw", summary: stdout, metadata: { channel: "stdout" } })
    }
    if (stderr) {
      evidence.push({ type: "log", trustLevel: "raw", summary: stderr, metadata: { channel: "stderr" } })
    }
    for (const receipt of audit.evidence) {
      evidence.push({
        type: "tool_enforcement_receipt",
        trustLevel: "observed",
        summary: `Tool enforcement ${receipt.decision}: ${receipt.toolName} (${receipt.capability})${receipt.reason ? " " + receipt.reason : ""}`,
        metadata: { evidenceId: receipt.evidenceId, reason: receipt.reason, finalTruthAuthority: false },
      })
    }

    return {
      executionId: request.externalExecutionId,
      status: error ? "failed" : "succeeded",
      output: stdout || undefined,
      evidence,
      error,
      startedAt: outcome.startedAt,
      finishedAt: outcome.finishedAt,
      rawReference: `dsh-process://${request.externalExecutionId}`,
      sessionBinding,
      session,
      raw: {
        process: {
          kind: outcome.kind,
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          pid: outcome.pid,
          cleanupConfirmed: outcome.cleanupConfirmed,
        },
        stdout,
        stderr,
        session: session ? {
          status: session.status,
          format: session.format,
          artifactCount: session.artifactCount,
          eventCount: session.events.length,
          unknownEventCount: session.unknownEventCount,
          ignoredKnownEventCount: session.ignoredKnownEventCount,
          errorCode: session.errorCode,
        } : undefined,
      },
    }
  }
}