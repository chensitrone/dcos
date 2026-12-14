import type { Readable, Writable } from "node:stream"

import {
  DcosBridgeError,
  dcosClaimTask,
  dcosListUnblockedTasks,
  dcosSubmitReview,
  dcosWriteMemoryInbox,
  resolveBridgeConfig,
  type DcosBridgeConfig,
} from "@/lib/mcp-bridge/bridge"
import { REJECTION_REASON_OPTIONS } from "@/lib/review/rejection-taxonomy"

export const MCP_PROTOCOL_VERSION = "2024-11-05"
export const MCP_SERVER_INFO = {
  name: "dcos-mcp-bridge",
  version: "0.1.0",
} as const

export interface JsonRpcRequest {
  jsonrpc: "2.0"
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: "2.0"
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

const REASON_CODE_ENUM = REJECTION_REASON_OPTIONS.map((item) => item.code)

export const MCP_TOOLS = [
  {
    name: "dcos_list_unblocked_tasks",
    description:
      "只读返回当前未被 blockedBy 阻塞且未被领取的 open 任务及其验收标准。需提供合法 role 与 actorId。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["role", "actorId"],
      properties: {
        role: { type: "string", description: "调用方角色（如 executor/gongbu/yushitai/reviewer/chancellor）" },
        actorId: { type: "string", description: "调用方唯一标识" },
        instanceId: { type: "string", description: "可选运行实例 ID（配置 DCOS_BRIDGE_INSTANCE_ID 时强校验）" },
        identityToken: { type: "string", description: "可选 HMAC-SHA256 作用域身份令牌（严格身份模式下必填）" },
        projectId: { type: "string", description: "可选项目过滤 ID" },
        contextMode: { type: "string", enum: ["thin", "full"], description: "可选上下文模式：thin 返回文件化索引与精简摘要，full 返回完整正文（默认 full 或随 DCOS_HARNESS_MODE）" },
      },
    },
  },
  {
    name: "dcos_claim_task",
    description:
      "仅允许执行角色（executor / gongbu / works / 工部）领取未阻塞的 open 任务并记录 claimedBy；支持 expectedResourceHash 漂移校验与三态治理（allow/escalate/deny）。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["role", "actorId", "taskId"],
      properties: {
        role: { type: "string", description: "必须为执行角色（executor / gongbu / works / 工部）" },
        actorId: { type: "string", description: "执行者唯一 ID，将写入 claimedBy" },
        instanceId: { type: "string", description: "可选运行实例 ID（配置 DCOS_BRIDGE_INSTANCE_ID 时强校验）" },
        identityToken: { type: "string", description: "可选 HMAC-SHA256 作用域身份令牌（严格身份模式下必填）" },
        taskId: { type: "string", description: "要领取的工单 ID" },
        expectedResourceHash: { type: "string", description: "可选写入前工单 SHA-256 哈希，用于防止多 Agent 并发覆盖" },
        contextMode: { type: "string", enum: ["thin", "full"], description: "可选上下文模式：thin 返回文件化索引并裁剪历史评论，full 返回完整工单" },
      },
    },
  },
  {
    name: "dcos_write_memory_inbox",
    description:
      "仅允许向 memory/inbox/ 写入结构化 Markdown 记忆草稿（严禁写入 memory/approved/，防路径穿越）；覆写已有草稿默认进入 Hold 队列等待人工确认。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["role", "actorId", "fileName", "content"],
      properties: {
        role: { type: "string", description: "调用方角色" },
        actorId: { type: "string", description: "调用方唯一标识" },
        instanceId: { type: "string", description: "可选运行实例 ID（配置 DCOS_BRIDGE_INSTANCE_ID 时强校验）" },
        identityToken: { type: "string", description: "可选 HMAC-SHA256 作用域身份令牌（严格身份模式下必填）" },
        fileName: { type: "string", description: "单层 .md 文件名（如 2026-12-04-mcp-bridge.md），禁止包含路径分隔符或 .." },
        targetPath: { type: "string", description: "保留校验字段：传入越界路径将触发 Fail-Closed 拒绝" },
        title: { type: "string", description: "草稿标题" },
        content: { type: "string", description: "Markdown 正文内容" },
        source: { type: "string", description: "来源会话或任务编号" },
        recurrenceCount: { type: "integer", minimum: 1, description: "复现次数（默认 1）" },
        suggestedApprovedFile: { type: "string", description: "建议归入的 approved 文件名" },
        expectedResourceHash: { type: "string", description: "可选写入前目标文件 SHA-256（新建时可填 NEW），漂移时拒绝覆盖" },
      },
    },
  },
  {
    name: "dcos_submit_review",
    description:
      "仅允许御史台审查角色（yushitai / reviewer / censorate / 御史台）提交结构化审查结论，严格校验 reviewerId !== claimedBy，不自动将任务标为 DONE；支持 expectedResourceHash 与高危状态挂起。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["role", "actorId", "taskId", "verdict", "reasonCodes", "findings"],
      properties: {
        role: { type: "string", description: "必须为审查角色（yushitai / reviewer / censorate / 御史台）" },
        actorId: { type: "string", description: "审查者唯一标识（不得等于任务 claimedBy）" },
        instanceId: { type: "string", description: "可选运行实例 ID（配置 DCOS_BRIDGE_INSTANCE_ID 时强校验）" },
        identityToken: { type: "string", description: "可选 HMAC-SHA256 作用域身份令牌（严格身份模式下必填）" },
        reviewerId: { type: "string", description: "可选审查者 ID，若提供必须与 actorId 一致" },
        taskId: { type: "string", description: "被审查的工单 ID" },
        verdict: { type: "string", enum: ["PASS", "REJECT"], description: "审查结论" },
        reasonCodes: {
          type: "array",
          items: { type: "string", enum: REASON_CODE_ENUM },
          description: "驳回分类编码（PASS 必须为空，REJECT 至少 1 项）",
        },
        findings: {
          type: "array",
          items: {
            type: "object",
            required: ["file", "line", "severity", "issue"],
            properties: {
              file: { type: "string" },
              line: { type: ["integer", "null"] },
              severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
              issue: { type: "string" },
            },
          },
          description: "具体问题列表",
        },
        summary: { type: "string", description: "可选审查摘要" },
        expectedResourceHash: { type: "string", description: "可选写入前工单 SHA-256 哈希，用于防止多 Agent 并发覆盖" },
      },
    },
  },
] as const

export async function dispatchToolCall(
  name: string,
  args: Record<string, unknown>,
  config: DcosBridgeConfig = {},
): Promise<unknown> {
  switch (name) {
    case "dcos_list_unblocked_tasks":
      return dcosListUnblockedTasks(args, config)
    case "dcos_claim_task":
      return dcosClaimTask(args, config)
    case "dcos_write_memory_inbox":
      return dcosWriteMemoryInbox(args, config)
    case "dcos_submit_review":
      return dcosSubmitReview(args, config)
    default:
      throw new DcosBridgeError("INVALID_ARGUMENT", `未知工具：${name}`)
  }
}

export async function handleJsonRpcMessage(
  message: unknown,
  config: DcosBridgeConfig = {},
): Promise<JsonRpcResponse | null> {
  if (!message || typeof message !== "object") {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid JSON-RPC request" },
    }
  }

  const req = message as Partial<JsonRpcRequest>
  const id = req.id ?? null
  const isNotification = req.id === undefined

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 envelope" },
    }
  }

  if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
    return null
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
      },
    }
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} }
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    }
  }

  if (req.method === "tools/call") {
    const params = req.params ?? {}
    const toolName = typeof params.name === "string" ? params.name : ""
    const toolArgs =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {}

    try {
      const data = await dispatchToolCall(toolName, toolArgs, config)
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          isError: false,
        },
      }
    } catch (error) {
      const code = error instanceof DcosBridgeError ? error.code : "INTERNAL_ERROR"
      const msg = error instanceof Error ? error.message : String(error)
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ error: msg, code }, null, 2) }],
          isError: true,
        },
      }
    }
  }

  if (isNotification) return null

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  }
}

export function startStdioMcpServer(options?: {
  input?: Readable
  output?: Writable
  config?: DcosBridgeConfig
}): void {
  const input = options?.input ?? process.stdin
  const output = options?.output ?? process.stdout
  const config: DcosBridgeConfig = {
    isOfficialBridgeEntrypoint: true,
    ...options?.config,
  }
  // Fail-fast at server startup on illegal production downgrade flags or missing multi-instance ID.
  resolveBridgeConfig(config)

  let buffer = ""
  let queue: Promise<void> = Promise.resolve()

  const processLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    queue = queue.then(async () => {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        const errorResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }
        output.write(`${JSON.stringify(errorResp)}\n`)
        return
      }
      const response = await handleJsonRpcMessage(parsed, config)
      if (response) {
        output.write(`${JSON.stringify(response)}\n`)
      }
    })
  }

  input.setEncoding("utf8")
  input.on("data", (chunk: string) => {
    buffer += chunk
    let newlineIndex = buffer.indexOf("\n")
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      processLine(line)
      newlineIndex = buffer.indexOf("\n")
    }
  })

  input.on("end", () => {
    if (buffer.trim()) {
      processLine(buffer)
      buffer = ""
    }
  })
}
