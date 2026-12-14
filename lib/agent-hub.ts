import "server-only"

import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

import {
  DEFAULT_AGENT_HARNESS_MODE,
  DEFAULT_BUILTIN_AGENTS,
  resolveAgentHarnessMode,
  ROLE_TO_PINNED_ROLE,
  type AgentHarnessMode,
  type AgentRoleCategory,
  type RegisteredAgent,
} from "@/lib/agent-hub-config"
import { toIsoSecondsBeijing } from "@/lib/court-board"
import { withFileLock } from "@/lib/mcp-bridge/governance"

const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,48}$/
const ALLOWED_ROLES = new Set<AgentRoleCategory>(["executor", "reviewer", "ops", "strategist"])
const ALLOWED_HARNESS_MODES = new Set<AgentHarnessMode>(["thin", "guided"])
const ALLOWED_TRANSPORTS = new Set<RegisteredAgent["transport"]>(["mcp_stdio", "cli_sandbox", "webhook"])
const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/

export class AgentHubError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = "AgentHubError"
    this.code = code
    this.status = status
  }
}

/**
 * Resolves the agent registry JSON path.
 * Automatically isolates to the same directory as DCOS_BOARD_PATH when in Demo mode
 * (or uses explicit DCOS_AGENTS_PATH), never touching real data/agents.json during demos.
 */
export function resolveAgentHubPath(explicitPath?: string): string {
  if (explicitPath?.trim()) return path.resolve(explicitPath.trim())
  if (process.env.DCOS_AGENTS_PATH?.trim()) return path.resolve(process.env.DCOS_AGENTS_PATH.trim())
  if (process.env.DCOS_BOARD_PATH?.trim()) {
    return path.join(path.dirname(path.resolve(process.env.DCOS_BOARD_PATH.trim())), "agents.json")
  }
  return path.join(process.cwd(), "data", "agents.json")
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

async function readCustomAgentsUnlocked(filePath: string): Promise<RegisteredAgent[]> {
  try {
    const raw = await fs.readFile(filePath, "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return structuredClone(parsed as RegisteredAgent[])
  } catch (error) {
    if (errorCode(error) === "ENOENT") return []
    throw error
  }
}

async function writeAgentsAtomicUnlocked(filePath: string, agents: RegisteredAgent[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tempPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`)
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(agents, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
    await fs.rename(tempPath, filePath)
  } finally {
    await fs.unlink(tempPath).catch(() => undefined)
  }
}

function mergeWithBuiltins(stored: RegisteredAgent[]): RegisteredAgent[] {
  const byId = new Map<string, RegisteredAgent>()
  for (const builtin of DEFAULT_BUILTIN_AGENTS) {
    byId.set(builtin.id, { ...builtin })
  }
  for (const item of stored) {
    if (item && typeof item.id === "string" && item.id.trim()) {
      byId.set(item.id, {
        ...item,
        harnessMode: resolveAgentHarnessMode(item.harnessMode),
      })
    }
  }
  return [...byId.values()]
}

export async function listRegisteredAgents(options?: { agentsPath?: string }): Promise<RegisteredAgent[]> {
  const filePath = resolveAgentHubPath(options?.agentsPath)
  const stored = await readCustomAgentsUnlocked(filePath)
  return mergeWithBuiltins(stored)
}

export interface RegisterAgentInput {
  id?: unknown
  name?: unknown
  role?: unknown
  forceHold?: unknown
  harnessMode?: unknown
  transport?: unknown
  description?: unknown
}

function slugifyAgentId(name: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
  if (ascii.length >= 2 && AGENT_ID_PATTERN.test(ascii)) return ascii
  return `agent-${randomUUID().slice(0, 8)}`
}

export async function registerAgent(
  input: RegisterAgentInput,
  options?: { agentsPath?: string; now?: () => Date },
): Promise<{ agent: RegisteredAgent; agents: RegisteredAgent[] }> {
  const rawName = typeof input.name === "string" ? input.name.trim() : ""
  if (!rawName || rawName.length > 60 || FORBIDDEN_CHARS.test(rawName)) {
    throw new AgentHubError("INVALID_AGENT_NAME", "智能体名称必须为 1–60 字符的有效字符串。")
  }

  const rawRole = typeof input.role === "string" ? input.role.trim() : ""
  if (!ALLOWED_ROLES.has(rawRole as AgentRoleCategory)) {
    throw new AgentHubError("INVALID_AGENT_ROLE", "角色必须是 executor / reviewer / ops / strategist 之一。")
  }
  const role = rawRole as AgentRoleCategory

  const rawId = typeof input.id === "string" && input.id.trim() ? input.id.trim().toLowerCase() : slugifyAgentId(rawName)
  if (!AGENT_ID_PATTERN.test(rawId)) {
    throw new AgentHubError("INVALID_AGENT_ID", "智能体 ID 仅允许小写字母、数字、点、短横线或下划线（2–49 字符）。")
  }

  const forceHold = Boolean(input.forceHold)
  let harnessMode: AgentHarnessMode = DEFAULT_AGENT_HARNESS_MODE
  if (input.harnessMode !== undefined && input.harnessMode !== null && input.harnessMode !== "") {
    const rawHarnessMode = typeof input.harnessMode === "string" ? input.harnessMode.trim() : ""
    if (!ALLOWED_HARNESS_MODES.has(rawHarnessMode as AgentHarnessMode)) {
      throw new AgentHubError("INVALID_HARNESS_MODE", "模型分层模式必须是 thin 或 guided。")
    }
    harnessMode = rawHarnessMode as AgentHarnessMode
  }
  const rawTransport = typeof input.transport === "string" && input.transport.trim() ? input.transport.trim() : "mcp_stdio"
  if (!ALLOWED_TRANSPORTS.has(rawTransport as RegisteredAgent["transport"])) {
    throw new AgentHubError("INVALID_TRANSPORT", "接入方式必须是 mcp_stdio / cli_sandbox / webhook。")
  }
  const transport = rawTransport as RegisteredAgent["transport"]

  const rawDescription = typeof input.description === "string" ? input.description.trim() : ""
  if (rawDescription.length > 240 || FORBIDDEN_CHARS.test(rawDescription)) {
    throw new AgentHubError("INVALID_DESCRIPTION", "说明不能超过 240 字符且不能包含控制字符。")
  }

  const filePath = resolveAgentHubPath(options?.agentsPath)
  const now = options?.now ?? (() => new Date())

  return withFileLock(filePath, async () => {
    const stored = await readCustomAgentsUnlocked(filePath)
    const merged = mergeWithBuiltins(stored)
    if (merged.some((existing) => existing.id === rawId)) {
      throw new AgentHubError("AGENT_ALREADY_EXISTS", `智能体 ID「${rawId}」已存在，请换一个标识。`, 409)
    }

    const agent: RegisteredAgent = {
      id: rawId,
      name: rawName,
      role,
      pinnedRole: ROLE_TO_PINNED_ROLE[role],
      pinnedActorId: rawId,
      forceHold,
      harnessMode,
      transport,
      description: rawDescription || `自定义${role}智能体（通过 Agent Hub 接入）。`,
      builtin: false,
      createdAt: toIsoSecondsBeijing(now()),
    }

    const nextStored = [...stored, agent]
    await writeAgentsAtomicUnlocked(filePath, nextStored)
    return { agent, agents: mergeWithBuiltins(nextStored) }
  })
}
