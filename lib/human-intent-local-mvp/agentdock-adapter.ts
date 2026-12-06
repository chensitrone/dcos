import { randomUUID } from "node:crypto"
import {
  OBSERVED_AGENTDOCK_ENVIRONMENT,
  isManagedAcceptanceRegistration,
  isManagedDomainObservation,
  managedIsolationCorrelationVerified,
  managedObservationMatches,
  type ManagedAcceptanceRegistration,
  type ManagedDomainObservation,
  type AgentDockServiceIdentity,
  type LocalMvpPreflightResult,
  type LocalMvpReviewFinding,
} from "./types"

export class AgentDockBoundaryError extends Error {
  readonly code: string
  constructor(message: string, code: string) {
    super(message)
    this.name = "AgentDockBoundaryError"
    this.code = code
  }
}

/**
 * Validates that an AgentDock endpoint is strictly loopback (127.0.0.1 / localhost / ::1) and HTTP.
 */
export function validateAgentDockLoopbackEndpoint(endpoint: string): {
  ok: true
  url: URL
} | {
  ok: false
  errorZh: string
  code: string
} {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return {
      ok: false,
      errorZh: `AgentDock 接入端点 URL 格式非法：${endpoint}`,
      code: "INVALID_ENDPOINT_URL",
    }
  }

  if (url.protocol !== "http:") {
    return {
      ok: false,
      errorZh: `安全红线：AgentDock 端点必须使用 http 协议，拒绝：${url.protocol}`,
      code: "NON_HTTP_ENDPOINT_FORBIDDEN",
    }
  }

  const hostname = url.hostname.toLowerCase()
  const isLoopback =
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"

  if (!isLoopback) {
    return {
      ok: false,
      errorZh: `安全红线：AgentDock 端点必须严格为本机回环地址（127.0.0.1 / localhost），禁止连接外部或非回环主机：${hostname}`,
      code: "NON_LOOPBACK_ENDPOINT_FORBIDDEN",
    }
  }

  const portNum = parseInt(url.port || "80", 10)
  if (isNaN(portNum) || portNum < 1 || portNum > 65535) {
    return {
      ok: false,
      errorZh: `AgentDock 端点端口非法：${url.port}`,
      code: "INVALID_ENDPOINT_PORT",
    }
  }

  return { ok: true, url }
}

/**
 * Strictly forbids access to AgentDock internal task storage (.agentdock/tasks/**)
 */
export function isForbiddenAgentDockPath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, "/").toLowerCase()
  return (
    normalized.includes(".agentdock/tasks") ||
    normalized.startsWith(".agentdock/tasks") ||
    normalized.endsWith(".agentdock/tasks") ||
    /(?:^|[\\/])\.agentdock(?=[\\/]|$)/i.test(targetPath)
  )
}

/**
 * Asserts that the runtime identity of AgentDock has not drifted between lifecycle phases.
 */
export function assertAgentDockIdentityUnchanged(
  expected: AgentDockServiceIdentity,
  actual: AgentDockServiceIdentity,
): void {
  if (
    expected.endpoint !== actual.endpoint ||
    expected.version !== actual.version ||
    expected.commit !== actual.commit
  ) {
    throw new AgentDockBoundaryError(
      `AgentDock 服务身份发生漂移 (Drift Detected): 初始 [${expected.version}@${expected.commit}], 当前 [${actual.version}@${actual.commit}]`,
      "AGENTDOCK_IDENTITY_DRIFT",
    )
  }
}

export interface AgentDockExecutorInput {
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly taskDescription: string
  readonly allowedPaths: readonly string[]
}

export interface AgentDockExecutorResult {
  readonly sessionId: string
  readonly success: boolean
  readonly changedFiles: readonly string[]
  readonly diffStat: string
  readonly unifiedDiff: string
  readonly exitCode: number
  readonly stdoutSummary: string
  readonly errorZh?: string
  readonly identity: AgentDockServiceIdentity
}

export interface AgentDockReviewerInput {
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly frozenRequest: string
  readonly allowedScope: readonly string[]
  readonly diffStat: string
  readonly unifiedDiff: string
  readonly validationResults: readonly {
    readonly checkName: string
    readonly passed: boolean
    readonly detail: string
  }[]
}

export interface AgentDockReviewerResult {
  readonly sessionId: string
  readonly success: boolean
  readonly verdict: "PASS" | "FAIL"
  readonly summaryZh: string
  readonly findings: readonly LocalMvpReviewFinding[]
  readonly errorZh?: string
  readonly identity: AgentDockServiceIdentity
}

export interface AgentDockTransport {
  preflight(): Promise<LocalMvpPreflightResult>
  runExecutorSession(input: AgentDockExecutorInput): Promise<AgentDockExecutorResult>
  runReviewerSession(input: AgentDockReviewerInput): Promise<AgentDockReviewerResult>
}

/**
 * Default production/runtime transport for AgentDock:
 * Fails closed if AgentDock is not running, not listening on loopback, or returns unknown status.
 */
export class DefaultAgentDockTransport implements AgentDockTransport {
  private endpoint: string
  private timeoutMs: number

  constructor(options?: { endpoint?: string; timeoutMs?: number }) {
    this.endpoint = options?.endpoint ?? `http://${OBSERVED_AGENTDOCK_ENVIRONMENT.defaultServiceBind}`
    this.timeoutMs = options?.timeoutMs ?? 5000
  }

  async preflight(): Promise<LocalMvpPreflightResult> {
    const loopbackCheck = validateAgentDockLoopbackEndpoint(this.endpoint)
    if (!loopbackCheck.ok) {
      return {
        ready: false,
        reasonZh: loopbackCheck.errorZh,
        observedServiceBind: this.endpoint,
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await fetch(new URL("/healthz", loopbackCheck.url), {
        method: "GET",
        signal: controller.signal,
        redirect: "error",
        cache: "no-store",
        headers: { Accept: "application/json" },
      })
      if (!res.ok) {
        return {
          ready: false,
          reasonZh: `AgentDock 健康检查失败（HTTP ${res.status}）。`,
          observedServiceBind: this.endpoint,
        }
      }

      const data: unknown = await res.json()
      if (
        typeof data !== "object" || data === null || Array.isArray(data) ||
        !("ok" in data) || data.ok !== true ||
        !("version" in data) || typeof data.version !== "string" ||
        !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(data.version)
      ) {
        return {
          ready: false,
          reasonZh: "AgentDock 健康响应不符合预期，无法确认服务状态。",
          observedServiceBind: this.endpoint,
        }
      }

      // Health proves reachability only. It supplies no commit, ACP capability,
      // reserved session identity or enforced role/scope contract.
      return {
        ready: false,
        reasonZh: `AgentDock ${data.version} 在线；DCOS 的执行与独立审查接入尚未完成，当前不能开始办理。可以先整理需求并生成提案。`,
        observedServiceBind: this.endpoint,
      }
    } catch {
      return {
        ready: false,
        reasonZh: controller.signal.aborted
          ? "AgentDock 健康检查超时，请稍后重新检查。"
          : "无法验证 AgentDock 服务，请确认本机服务已启动且健康接口返回有效 JSON。",
        observedServiceBind: this.endpoint,
      }
    } finally {
      // Keep the timeout active until the complete body has been consumed.
      clearTimeout(timer)
    }
  }

  async runExecutorSession(input: AgentDockExecutorInput): Promise<AgentDockExecutorResult> {
    const pre = await this.preflight()
    if (!pre.ready || !pre.identity) {
      throw new AgentDockBoundaryError(
        `AgentDock 执行前置校验未通过: ${pre.reasonZh}`,
        "PREFLIGHT_FAILED",
      )
    }

    for (const p of input.allowedPaths) {
      if (isForbiddenAgentDockPath(p)) {
        throw new AgentDockBoundaryError(
          `安全拦截：禁止向执行代理暴露内部目录：${p}`,
          "AGENTDOCK_PRIVATE_PATH_FORBIDDEN",
        )
      }
    }

    throw new AgentDockBoundaryError(
      "DCOS-HUMAN-INTENT-LOCAL-MVP-1 安全红线：未获得显式授权执行真实 AgentDock 外部调用。此路径在 Mock 环境或受控适配器下运行。",
      "REAL_EXECUTION_DISALLOWED_IN_CURRENT_PHASE",
    )
  }

  async runReviewerSession(input: AgentDockReviewerInput): Promise<AgentDockReviewerResult> {
    const pre = await this.preflight()
    if (!pre.ready || !pre.identity) {
      throw new AgentDockBoundaryError(
        `AgentDock 审查前置校验未通过: ${pre.reasonZh}`,
        "PREFLIGHT_FAILED",
      )
    }

    for (const p of input.allowedScope) {
      if (isForbiddenAgentDockPath(p)) {
        throw new AgentDockBoundaryError(
          `安全拦截：禁止向审查代理暴露内部目录：${p}`,
          "AGENTDOCK_PRIVATE_PATH_FORBIDDEN",
        )
      }
    }

    throw new AgentDockBoundaryError(
      "DCOS-HUMAN-INTENT-LOCAL-MVP-1 安全红线：未获得显式授权执行真实 AgentDock 外部调用。此路径在 Mock 环境或受控适配器下运行。",
      "REAL_EXECUTION_DISALLOWED_IN_CURRENT_PHASE",
    )
  }
}

/**
 * Mock Transport for unit and boundary tests.
 */
export class MockAgentDockTransport implements AgentDockTransport {
  ready = true
  failReason?: string
  identity: AgentDockServiceIdentity = {
    endpoint: "http://127.0.0.1:8765",
    version: "1.0.0-mock",
    commit: "951da9d",
    status: "ok",
    verifiedAt: new Date().toISOString(),
  }

  executorSuccess = true
  executorChangedFiles: string[] = ["src/index.ts"]
  executorDiffStat = "1 file changed, 5 insertions(+)"
  executorUnifiedDiff = "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1,3 +1,8 @@\n+export function hello() {\n+  return 'world'\n+}\n"
  executorExitCode = 0
  executorOutput = "Task completed successfully in mock environment"
  executorError?: string

  reviewerSuccess = true
  reviewerVerdict: "PASS" | "FAIL" = "PASS"
  reviewerSummaryZh = "独立审查通过：变更符合本地单一目标规范，未包含高风险操作"
  reviewerFindings: LocalMvpReviewFinding[] = [
    {
      ruleId: "RULE-LOCAL-001",
      status: "PASS",
      messageZh: "所有文件均严格位于允许工作区内部",
      fileRef: "src/index.ts",
    },
  ]
  reviewerError?: string

  executorInvocationCount = 0
  reviewerInvocationCount = 0
  throwBeforeExecutorResult = false
  throwBeforeReviewerResult = false
  overrideExecutorSessionId?: string | null
  overrideReviewerSessionId?: string | null

  lastExecutorRequest?: AgentDockExecutorInput
  lastReviewRequest?: AgentDockReviewerInput

  async preflight(): Promise<LocalMvpPreflightResult> {
    if (!this.ready) {
      return {
        ready: false,
        reasonZh: this.failReason ?? "Mock AgentDock 服务离线",
        observedServiceBind: this.identity.endpoint,
      }
    }
    return {
      ready: true,
      identity: { ...this.identity, verifiedAt: new Date().toISOString() },
      observedServiceBind: this.identity.endpoint,
    }
  }

  async runExecutorSession(input: AgentDockExecutorInput): Promise<AgentDockExecutorResult> {
    this.executorInvocationCount++
    this.lastExecutorRequest = input
    if (this.throwBeforeExecutorResult) {
      throw new AgentDockBoundaryError(
        "模拟执行代理底层传输异常（在返回结果前崩溃）",
        "AGENTDOCK_TRANSPORT_PRE_RESULT_CRASH",
      )
    }
    for (const p of input.allowedPaths) {
      if (isForbiddenAgentDockPath(p)) {
        throw new AgentDockBoundaryError(
          `安全拦截：禁止向执行代理暴露内部目录：${p}`,
          "AGENTDOCK_PRIVATE_PATH_FORBIDDEN",
        )
      }
    }
    return {
      sessionId: this.overrideExecutorSessionId !== undefined ? (this.overrideExecutorSessionId as string) : input.sessionId,
      success: this.executorSuccess,
      changedFiles: this.executorChangedFiles,
      diffStat: this.executorDiffStat,
      unifiedDiff: this.executorUnifiedDiff,
      exitCode: this.executorExitCode,
      stdoutSummary: this.executorOutput,
      errorZh: this.executorError,
      identity: { ...this.identity, verifiedAt: new Date().toISOString() },
    }
  }

  async runReviewerSession(input: AgentDockReviewerInput): Promise<AgentDockReviewerResult> {
    this.reviewerInvocationCount++
    this.lastReviewRequest = input
    if (this.throwBeforeReviewerResult) {
      throw new AgentDockBoundaryError(
        "模拟审查代理底层传输异常（在返回结果前崩溃）",
        "AGENTDOCK_TRANSPORT_PRE_RESULT_CRASH",
      )
    }
    for (const p of input.allowedScope) {
      if (isForbiddenAgentDockPath(p)) {
        throw new AgentDockBoundaryError(
          `安全拦截：禁止向审查代理暴露内部目录：${p}`,
          "AGENTDOCK_PRIVATE_PATH_FORBIDDEN",
        )
      }
    }
    return {
      sessionId: this.overrideReviewerSessionId !== undefined ? (this.overrideReviewerSessionId as string) : input.sessionId,
      success: this.reviewerSuccess,
      verdict: this.reviewerVerdict,
      summaryZh: this.reviewerSummaryZh,
      findings: this.reviewerFindings,
      errorZh: this.reviewerError,
      identity: { ...this.identity, verifiedAt: new Date().toISOString() },
    }
  }
}

/**
 * AgentDock Adapter providing controlled isolation and distinct session management.
 */
export class AgentDockAdapter {
  private transport: AgentDockTransport

  constructor(transport?: AgentDockTransport) {
    this.transport = transport ?? new DefaultAgentDockTransport()
  }

  async checkEnvironment(): Promise<LocalMvpPreflightResult> {
    return this.transport.preflight()
  }

  async execute(
    input: {
      workspaceRoot: string
      taskDescription: string
      allowedPaths: readonly string[]
      expectedIdentity: AgentDockServiceIdentity
      sessionId?: string
    },
  ): Promise<AgentDockExecutorResult> {
    const pre = await this.transport.preflight()
    if (!pre.ready || !pre.identity) {
      throw new AgentDockBoundaryError(`AgentDock 前置检查失败: ${pre.reasonZh}`, "PREFLIGHT_FAILED")
    }
    assertAgentDockIdentityUnchanged(input.expectedIdentity, pre.identity)

    const requestedSessionId = input.sessionId || `ad-exec-${randomUUID().slice(0, 12)}`
    const res = await this.transport.runExecutorSession({
      sessionId: requestedSessionId,
      workspaceRoot: input.workspaceRoot,
      taskDescription: input.taskDescription,
      allowedPaths: input.allowedPaths,
    })

    // P1-1: Strict fail-closed session identity check: transport result MUST strictly equal requested sessionId!
    if (!res || typeof res.sessionId !== "string" || res.sessionId !== requestedSessionId) {
      throw new AgentDockBoundaryError(
        `[AGENTDOCK_SESSION_IDENTITY_MISMATCH] AgentDock 执行会话标识不一致 (Session Identity Mismatch): 请求 [${requestedSessionId}], 实际返回 [${res?.sessionId ?? "缺失"}]`,
        "AGENTDOCK_SESSION_IDENTITY_MISMATCH",
      )
    }

    return res
  }

  async review(
    input: {
      workspaceRoot: string
      frozenRequest: string
      allowedScope: readonly string[]
      diffStat: string
      unifiedDiff: string
      validationResults: readonly { checkName: string; passed: boolean; detail: string }[]
      expectedIdentity: AgentDockServiceIdentity
      sessionId?: string
    },
  ): Promise<AgentDockReviewerResult> {
    const pre = await this.transport.preflight()
    if (!pre.ready || !pre.identity) {
      throw new AgentDockBoundaryError(`AgentDock 前置检查失败: ${pre.reasonZh}`, "PREFLIGHT_FAILED")
    }
    assertAgentDockIdentityUnchanged(input.expectedIdentity, pre.identity)

    const requestedSessionId = input.sessionId || `ad-rev-${randomUUID().slice(0, 12)}`
    const res = await this.transport.runReviewerSession({
      sessionId: requestedSessionId,
      workspaceRoot: input.workspaceRoot,
      frozenRequest: input.frozenRequest,
      allowedScope: input.allowedScope,
      diffStat: input.diffStat,
      unifiedDiff: input.unifiedDiff,
      validationResults: input.validationResults,
    })

    // P1-1: Strict fail-closed session identity check: transport result MUST strictly equal requested sessionId!
    if (!res || typeof res.sessionId !== "string" || res.sessionId !== requestedSessionId) {
      throw new AgentDockBoundaryError(
        `[AGENTDOCK_SESSION_IDENTITY_MISMATCH] AgentDock 审查会话标识不一致 (Session Identity Mismatch): 请求 [${requestedSessionId}], 实际返回 [${res?.sessionId ?? "缺失"}]`,
        "AGENTDOCK_SESSION_IDENTITY_MISMATCH",
      )
    }

    return res
  }
}

export const agentDockAdapter = new AgentDockAdapter()

export interface ManagedDomainClient {
  getRegistration(forCreate?: boolean): ManagedAcceptanceRegistration
  create(): Promise<ManagedDomainObservation>
  inspect(): Promise<ManagedDomainObservation>
}

interface ManagedDomainClientOptions {
  registration?: ManagedAcceptanceRegistration
  bearerToken?: string
  timeoutMs?: number
  fetcher?: typeof fetch
}

const managedWireKeys = {
  reservation_id: "reservationId", owner_id: "ownerId", role: "role", attempt_id: "attemptId",
  registration_id: "registrationId", domain_id: "domainId", state: "state",
  session_id: "agentDockSessionId", remote_session_id: "remoteSessionId", process_id: "processId",
  reason: "reason", cleanup_failed: "cleanupFailed", startup_cleanup: "startupCleanup", isolation_run_id: "isolationRunId",
} as const

const managedRemoteCodes = new Set([
  "ACP_MANAGED_AUTH_NOT_CONFIGURED", "ACP_MANAGED_NOT_CONFIGURED", "ACP_MANAGED_NOT_REGISTERED",
  "ACP_MANAGED_IDENTITY_MISMATCH", "ACP_MANAGED_CREATE_USED", "ACP_MANAGED_RUNTIME_CLOSING",
  "ACP_MANAGED_OBSERVATION_NOT_FOUND", "ACP_MANAGED_REGISTRATION_INVALID", "ACP_MANAGED_STATE_FAILED",
  "ACP_MANAGED_CREATE_UNCERTAIN", "ACP_MANAGED_CREATE_CANCELLED", "ACP_MANAGED_INVALID_REQUEST",
  "ACP_MANAGED_LOOPBACK_REQUIRED", "UNAUTHORIZED",
])

/**
 * Server-startup-only, creation/observation HTTP client. No prompt, binding,
 * execution or retry method exists. Options are internal dependency injection,
 * never populated from the API request. Production defaults are disabled.
 */
export class ManagedDomainHttpClient implements ManagedDomainClient {
  #registration?: ManagedAcceptanceRegistration
  #bearerToken = ""
  #configurationError?: string
  #fetcher: typeof fetch
  #timeoutMs: number

  constructor(options?: ManagedDomainClientOptions) {
    this.#fetcher = options?.fetcher ?? fetch
    this.#timeoutMs = options?.timeoutMs ?? 35000
    let registration: unknown = options?.registration
    let token = options?.bearerToken
    if (options === undefined) {
      // Read once at composition time. No request/actor/header can reconfigure it.
      const raw = process.env.DCOS_AGENTDOCK_MANAGED_ACCEPTANCE_JSON
      token = process.env.DCOS_AGENTDOCK_MANAGED_AUTH_TOKEN
      if (raw?.trim()) {
        try {
          if (raw.length > 16384) throw new Error("bounded startup input")
          registration = JSON.parse(raw)
        } catch {
          this.#configurationError = "AGENTDOCK_MANAGED_CONFIG_INVALID"
        }
      }
    }
    if (this.#configurationError) return
    if (registration === undefined) {
      this.#configurationError = "AGENTDOCK_MANAGED_NOT_CONFIGURED"
      return
    }
    if (!token?.trim()) {
      this.#configurationError = "AGENTDOCK_MANAGED_AUTH_NOT_CONFIGURED"
      return
    }
    if (!isManagedAcceptanceRegistration(registration) || /[\r\n\x00]/.test(token) ||
        !Number.isInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 35000) {
      this.#configurationError = "AGENTDOCK_MANAGED_CONFIG_INVALID"
      return
    }
    const endpoint = validateAgentDockLoopbackEndpoint(registration.endpoint)
    if (!endpoint.ok || endpoint.url.origin !== registration.endpoint || endpoint.url.username || endpoint.url.password) {
      this.#configurationError = "AGENTDOCK_MANAGED_CONFIG_INVALID"
      return
    }
    this.#registration = Object.freeze({ ...registration })
    this.#bearerToken = token
  }

  getRegistration(forCreate = false): ManagedAcceptanceRegistration {
    if (this.#configurationError || !this.#registration) {
      throw new AgentDockBoundaryError("受管创建登记或出站认证未配置／无效；不会发送请求。", this.#configurationError ?? "AGENTDOCK_MANAGED_NOT_CONFIGURED")
    }
    if (forCreate && !this.#registration.isolationRunId) {
      throw new AgentDockBoundaryError("新的受管创建必须绑定冻结 isolationRunId；历史记录不得自动补齐。", "AGENTDOCK_MANAGED_ISOLATION_NOT_CONFIGURED")
    }
    if (forCreate && Date.now() >= Date.parse(this.#registration.expiresAt)) {
      throw new AgentDockBoundaryError("预登记验收任务已过期；只允许查询既有观察。", "AGENTDOCK_MANAGED_REGISTRATION_EXPIRED")
    }
    return this.#registration
  }

  async create(): Promise<ManagedDomainObservation> {
    return this.#request("POST", this.getRegistration(true))
  }

  async inspect(): Promise<ManagedDomainObservation> {
    return this.#request("GET", this.getRegistration(false))
  }

  async #request(method: "POST" | "GET", registration: ManagedAcceptanceRegistration): Promise<ManagedDomainObservation> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new AgentDockBoundaryError("受管请求超时，结果不确定；禁止重发创建。", "AGENTDOCK_MANAGED_RESULT_UNCERTAIN"))
      }, this.#timeoutMs)
    })
    try {
      return await Promise.race([this.#send(method, registration, controller.signal), deadline])
    } catch (error) {
      if (error instanceof AgentDockBoundaryError) throw error
      // Raw fetch/peer errors can contain request URLs or authentication data.
      throw new AgentDockBoundaryError("受管请求结果不确定；只能查询观察，不能重发创建。", "AGENTDOCK_MANAGED_RESULT_UNCERTAIN")
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
  }

  async #send(method: "POST" | "GET", registration: ManagedAcceptanceRegistration, signal: AbortSignal): Promise<ManagedDomainObservation> {
    const url = new URL("/internal/runtime/managed-domains", registration.endpoint)
    const references = {
      reservation_id: registration.reservationId,
      attempt_id: registration.attemptId,
      registration_id: registration.registrationId,
    }
    if (method === "GET") {
      url.pathname += "/" + encodeURIComponent(registration.reservationId)
      url.searchParams.set("attempt_id", registration.attemptId)
      url.searchParams.set("registration_id", registration.registrationId)
    }
    // Exactly one fetch. No retries, redirects, fallback transport or tools/call.
    const response = await this.#fetcher(url, {
      method, signal, redirect: "error", cache: "no-store",
      headers: { Authorization: `Bearer ${this.#bearerToken}`, Accept: "application/json", "Content-Type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify(references) } : {}),
    })
    const body: unknown = await readManagedHttpJson(response)
    if (!response.ok) {
      const code = body && typeof body === "object" && "code" in body && typeof body.code === "string" && managedRemoteCodes.has(body.code)
        ? body.code : "AGENTDOCK_MANAGED_REQUEST_REJECTED"
      throw new AgentDockBoundaryError("AgentDock 拒绝受管请求；不得自动重发创建。", code)
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 2 ||
        !("ok" in body) || body.ok !== true || !("observation" in body) ||
        !body.observation || typeof body.observation !== "object" || Array.isArray(body.observation)) {
      throw new AgentDockBoundaryError("AgentDock 创建观察格式不匹配。", "AGENTDOCK_MANAGED_OBSERVATION_INVALID")
    }
    const wire = body.observation as Record<string, unknown>
    if (Object.keys(wire).some((key) => !Object.hasOwn(managedWireKeys, key))) {
      throw new AgentDockBoundaryError("AgentDock 创建观察包含未允许字段。", "AGENTDOCK_MANAGED_OBSERVATION_INVALID")
    }
    const observation: Record<string, unknown> = {}
    for (const [wireKey, localKey] of Object.entries(managedWireKeys)) {
      if (Object.hasOwn(wire, wireKey)) observation[localKey] = wire[wireKey]
    }
    if (!isManagedDomainObservation(observation) || !managedObservationMatches(registration, observation) ||
        (method === "POST" && (observation.state !== "created_inactive" || !managedIsolationCorrelationVerified(registration, observation)))) {
      throw new AgentDockBoundaryError("AgentDock 观察与本次预登记身份不匹配。", "AGENTDOCK_MANAGED_IDENTITY_MISMATCH")
    }
    return Object.freeze(observation)
  }
}

async function readManagedHttpJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("missing response body")
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let bytes = 0
  let text = ""
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > 16384) throw new Error("bounded response exceeded")
      text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
    return JSON.parse(text)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export const managedDomainClient: ManagedDomainClient = new ManagedDomainHttpClient()
