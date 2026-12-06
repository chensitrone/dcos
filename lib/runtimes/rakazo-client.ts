/**
 * RakazoClient — DCOS → Rakazo API 的轻量客户端（DCOS-RAKAZO-ADAPTER-1）。
 *
 * 边界：只通过 Rakazo 官方 HTTP API（Better Auth 登录 + oRPC /rpc/*）派单，
 * 绝不直接碰 Docker / dockerode（绕开 persistent home / browser profile /
 * computer lifecycle / lease / tool execution 会破坏 Rakazo 作为完整 Runtime 的语义）。
 *
 * 已验证契约（2026-08-17 实测）：
 * - 登录: POST /api/auth/sign-in/email {email,password} → set-cookie better-auth.session_token
 * - 派单: POST /rpc/threads/send，body {"json":{botId,text,clientNonce}} → {taskId,runId,seq}
 * - 轮询: POST /rpc/threads/messages，body {"json":{botId,before}}（before=seq 游标,传大数取最新）→ {threadId,messages[],olderCursor}
 * - oRPC input 必须包在 {"json": ...} 里（裸 body 会 400）；路径是斜杠格式（/rpc/threads/send）
 */
import { createHash, randomUUID } from "node:crypto"

export const RAKAZO_DEFAULT_POLL_INTERVAL_MS = 8_000

export type RakazoMessage = {
  id: string
  seq: number
  role: "user" | "bot"
  blocks: Array<{ kind: string; text?: string }>
  createdAt?: string
}

export type RakazoSendResult = {
  taskId: string
  runId: string
  seq: number
}

/** Public runtime-owned identity exposed by Rakazo /health. */
export type RakazoRuntimeIdentity = {
  version: string
}

export type RakazoClientOptions = {
  baseUrl: string
  email: string
  password: string
  /** Better Auth CSRF 校验需要的 Origin(web origin,默认 5173)。 */
  webOrigin?: string
  pollIntervalMs?: number
  fetchImpl?: typeof fetch
  /** DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1:supervisor API Bearer token(与 Rakazo 受信调用方契约一致)。 */
  supervisorToken?: string
  /** computer home 根目录(RAKAZO_HOME_ROOT;supervisor assertBotHomePath 校验用)。 */
  homeRoot?: string
  /** supervisor base url(默认 http://127.0.0.1:7091)。 */
  supervisorUrl?: string
}

/** 只抛分类错误码，由 runtime adapter 映射到 DCOS Failure Classifier。 */
export type RakazoClientErrorCode =
  | "login_failed"
  | "not_authenticated"
  | "send_failed"
  | "poll_failed"
  | "timeout"
  | "supervisor_failed"
  | "config"

export class RakazoClientError extends Error {
  constructor(
    readonly code: RakazoClientErrorCode,
    message: string,
    readonly status?: number,
    readonly detail?: string,
  ) {
    super(message)
    this.name = "RakazoClientError"
  }
}

export class RakazoClient {
  private readonly baseUrl: string
  private readonly email: string
  private readonly password: string
  private readonly webOrigin: string
  private readonly pollIntervalMs: number
  private readonly fetchImpl: typeof fetch
  private readonly supervisorToken?: string
  private readonly homeRoot?: string
  private readonly supervisorUrl: string
  private sessionCookie: string | null = null

  constructor(options: RakazoClientOptions) {
    if (!options.baseUrl || !options.email || !options.password) {
      throw new Error("RakazoClient 需要 baseUrl/email/password")
    }
    this.baseUrl = options.baseUrl.replace(/\/$/, "")
    this.email = options.email
    this.password = options.password
    this.webOrigin = options.webOrigin ?? "http://127.0.0.1:5173"
    this.pollIntervalMs = options.pollIntervalMs ?? RAKAZO_DEFAULT_POLL_INTERVAL_MS
    this.fetchImpl = options.fetchImpl ?? fetch
    this.supervisorToken = options.supervisorToken
    this.homeRoot = options.homeRoot
    this.supervisorUrl = (options.supervisorUrl ?? "http://127.0.0.1:7091").replace(/\/$/, "")
  }

  private cookieHeader(): Record<string, string> {
    return this.sessionCookie ? { cookie: this.sessionCookie } : {}
  }

  /** Better Auth 登录:POST /api/auth/sign-in/email(裸 body,不走 oRPC json 包装)。 */
  async login(): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // Better Auth CSRF:无 Origin 头直接 403 MISSING_OR_NULL_ORIGIN(实测)
        origin: this.webOrigin,
        referer: this.webOrigin + "/",
      },
      body: JSON.stringify({ email: this.email, password: this.password }),
      redirect: "manual",
    })
    const setCookie = res.headers.get("set-cookie")
    if (!res.ok || !setCookie) {
      throw new RakazoClientError("login_failed", `Rakazo 登录失败 HTTP ${res.status}`, res.status)
    }
    // 只取 session cookie(可能附带 path/expires 等属性,取第一个分号前的 name=value)
    const sessionPart = setCookie.split(";")[0] ?? ""
    if (!sessionPart.includes("better-auth.session_token=")) {
      throw new RakazoClientError("login_failed", "Rakazo 登录未返回 session cookie")
    }
    this.sessionCookie = sessionPart
  }

  private ensureSession(): void {
    if (!this.sessionCookie) {
      throw new RakazoClientError("not_authenticated", "Rakazo 未登录,先调用 login()")
    }
  }

  /**
   * Read the public Rakazo RPC health identity without turning metadata availability
   * into execution availability. The running API owns `version`; DCOS never
   * substitutes package.json, descriptor versions, image digests, or guessed values.
   */
  async readRuntimeIdentity(): Promise<RakazoRuntimeIdentity | null> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/rpc/health`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "rakazo://" },
        body: JSON.stringify({ json: {} }),
      })
      if (!res.ok) return null
      const body = (await res.json()) as { json?: { ok?: unknown; version?: unknown }; error?: unknown }
      if (body.error || body.json?.ok !== true) return null
      const version = typeof body.json?.version === "string" ? body.json.version.trim() : ""
      if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return null
      return { version }
    } catch {
      return null
    }
  }

  private async oRpcCall<T>(path: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    this.ensureSession()
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.cookieHeader() },
      body: JSON.stringify({ json: input }),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 300)
      throw new RakazoClientError("send_failed", `${path} HTTP ${res.status}`, res.status, detail)
    }
    const body = (await res.json()) as { json?: unknown }
    return body.json as T
  }

  /** 查询 bot(按 id 或 name 解析)。返回 botId,找不到抛错。 */
  async resolveBotId(botId?: string, botName?: string): Promise<string> {
    if (botId) return botId
    const bots = await this.oRpcCall<Array<{ id: string; name: string }>>("/rpc/bots/list", {})
    const target = botName
      ? bots.find((b) => b.name === botName)
      : bots.find((b) => b.name === "DemoBot") ?? bots[0]
    if (!target) {
      throw new RakazoClientError("send_failed", `Rakazo 找不到 bot(${botName ?? "DemoBot"})`)
    }
    return target.id
  }

  /** 派单:创建 user 消息 + task + run。返回 {taskId, runId, seq}。 */
  async sendTask(botId: string, text: string): Promise<RakazoSendResult> {
    return this.oRpcCall<RakazoSendResult>("/rpc/threads/send", {
      botId,
      text,
      clientNonce: "dcos-" + randomUUID(),
    })
  }

  /**
   * DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1:经 supervisor 真实创建/复用带资源约束的 computer。
   * 走 Rakazo supervisor API(受信调用方,非任意公共提权);resources 进入 Docker HostConfig。
   */
  async ensureComputerWithResources(input: {
    botId: string
    resources?: { memoryBytes?: number; nanoCpus?: number }
    homePath?: string
    /** DCOS-RAKAZO-DEV-ENVIRONMENT-1:environment image ref(general/dev)。 */
    image?: string
  }): Promise<{
    id: string
    resumed: boolean
    resources?: { memoryBytes?: number; nanoCpus?: number }
    imageDigest?: string | null
  }> {
    const botId = await this.resolveBotId(input.botId)
    const homePath = input.homePath ?? this.homePathFor(botId)
    return this.httpCall<{
      id: string
      resumed: boolean
      resources?: { memoryBytes?: number; nanoCpus?: number }
      imageDigest?: string | null
    }>("/computers", {
      method: "POST",
      body: JSON.stringify({ botId, homePath, workspaceId: botId, resources: input.resources ?? undefined, image: input.image }),
      botId,
    })
  }

  /** DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1:读取 computer applied resources(独立 substrate readback)。containerId 来自 POST /computers 响应,header 用 botId 身份。 */
  async getAppliedResources(
    containerId: string,
    botId: string,
  ): Promise<{ memoryBytes?: number; nanoCpus?: number; imageDigest?: string | null } | null> {
    try {
      const info = await this.httpCall<{
        id: string
        resources?: { memoryBytes?: number; nanoCpus?: number }
        imageDigest?: string | null
      }>("/computers/" + encodeURIComponent(containerId), { method: "GET", botId })
      return { ...(info.resources ?? {}), imageDigest: info.imageDigest ?? null }
    } catch {
      return null
    }
  }

  private homePathFor(botId: string): string {
    // 与 supervisor assertBotHomePath 兼容:data/homes/<botId>;根目录从 env 配置,不硬编码本机路径
    const safe = botId.replace(/[^a-zA-Z0-9_.-]/g, "")
    const root = this.homeRoot || process.env.RAKAZO_HOME_ROOT
    if (!root) throw new RakazoClientError("config", "RAKAZO_HOME_ROOT 未配置,无法确定 computer home 路径")
    return `${root.replace(/\\$/g, "")}/${safe}`
  }

  /** supervisor API 调用(Bearer token;受信调用方契约,非任意公共提权)。 */
  private async httpCall<T>(
    path: string,
    init: { method: "GET" | "POST"; body?: string; botId: string },
  ): Promise<T> {
    if (!this.supervisorToken) {
      throw new RakazoClientError("config", "RAKAZO_SUPERVISOR_TOKEN 未配置,无法执行 compute enforcement")
    }
    const res = await this.fetchImpl(this.supervisorUrl + path, {
      method: init.method,
      headers: {
        authorization: "Bearer " + this.supervisorToken,
        "content-type": "application/json",
        // supervisor assertRequestIdentity 要求 header botId 与 body botId 一致
        "x-rakazo-bot-id": init.botId,
        "x-rakazo-workspace-id": init.botId,
      },
      body: init.body,
    })
    if (!res.ok) {
      let detail = ""
      try {
        const body = (await res.json()) as { error?: string }
        detail = body.error ?? ""
      } catch {
        /* ignore */
      }
      throw new RakazoClientError("supervisor_failed", `supervisor ${init.method} ${path} 失败 HTTP ${res.status}`, res.status, detail)
    }
    return (await res.json()) as T
  }

  /**
   * DCOS-RAKAZO-RUN-STATUS-SURFACE-1:按 runId 查询历史 run 状态(provider-owned,只读)。
   * 返回 null 表示 not_found(不存在 ≠ failed);查询不触发第二次执行。
   */
  async callRunsGet(
    runId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ runId: string; status: string; startedAt?: string | null; completedAt?: string | null; error?: string | null } | null> {
    try {
      const res = await this.oRpcCall<{
        id: string
        status: string
        startedAt?: string | null
        completedAt?: string | null
        error?: string | null
      }>("/rpc/runs/get", { runId }, options.signal)
      return {
        runId: res.id,
        status: res.status,
        startedAt: res.startedAt,
        completedAt: res.completedAt,
        error: res.error,
      }
    } catch (error) {
      if (error instanceof RakazoClientError && (error.status === 404 || (error as { detail?: string }).detail?.includes("not found"))) {
        return null
      }
      throw error
    }
  }

  /** 读取消息页(升序,before 是 seq 游标,传大数取最新一页)。 */
  async listMessages(botId: string, before = 1_000_000): Promise<RakazoMessage[]> {
    const page = await this.oRpcCall<{ messages: RakazoMessage[] }>("/rpc/threads/messages", {
      botId,
      before,
    })
    return page.messages ?? []
  }

  /**
   * 轮询直到出现 seq > sentSeq 的 bot 回复(排除 "working…" 中间态)。
   * 返回回复文本(取最后一条 bot 消息),超时抛 timeout。
   */
  async pollForBotReply(botId: string, sentSeq: number, timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const messages = await this.listMessages(botId)
      const botReplies = messages
        .filter((m) => m.role === "bot" && m.seq > sentSeq)
        .map((m) => m.blocks.filter((b) => b.kind === "text").map((b) => b.text ?? "").join(""))
        .filter((t) => t.trim().length > 0 && !/^working…?$/.test(t.trim()))
      if (botReplies.length > 0) {
        return botReplies[botReplies.length - 1]
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs))
    }
    throw new RakazoClientError("timeout", `Rakazo bot 在 ${timeoutMs}ms 内未回复`)
  }
}

/** 对回复文本取 sha256 摘要(作为 artifact digest / 结果完整性证明)。 */
export function digestText(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}