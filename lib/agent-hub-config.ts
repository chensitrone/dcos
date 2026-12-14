export type AgentRoleCategory = "executor" | "reviewer" | "ops" | "strategist"

export type AgentPinnedRole = "executor" | "yushitai" | "hanlin" | "strategist"

export type AgentHarnessMode = "thin" | "guided"

export const DEFAULT_AGENT_HARNESS_MODE: AgentHarnessMode = "guided"

export function resolveAgentHarnessMode(mode?: string | null): AgentHarnessMode {
  return mode === "thin" ? "thin" : "guided"
}

export const AGENT_HARNESS_MODE_LABELS: Record<AgentHarnessMode, string> = {
  thin: "Thin（旗舰极简）",
  guided: "Guided（分步强约束）",
}

export interface RegisteredAgent {
  id: string
  name: string
  role: AgentRoleCategory
  pinnedRole: AgentPinnedRole
  pinnedActorId: string
  forceHold: boolean
  harnessMode?: AgentHarnessMode
  transport: "mcp_stdio" | "cli_sandbox" | "webhook"
  description: string
  builtin: boolean
  createdAt: string
}

export const AGENT_ROLE_LABELS: Record<AgentRoleCategory, string> = {
  executor: "执行",
  reviewer: "审校",
  ops: "运维",
  strategist: "参谋",
}

export const ROLE_TO_PINNED_ROLE: Record<AgentRoleCategory, AgentPinnedRole> = {
  executor: "executor",
  reviewer: "yushitai",
  ops: "hanlin",
  strategist: "strategist",
}

export const DEFAULT_BUILTIN_AGENTS: readonly RegisteredAgent[] = [
  {
    id: "gemini-lead",
    name: "Gemini（主控参谋）",
    role: "strategist",
    pinnedRole: "strategist",
    pinnedActorId: "gemini-lead",
    forceHold: false,
    harnessMode: "thin",
    transport: "mcp_stdio",
    description: "需求拆解、依赖排期与派发中枢，仅通过只读查询与标准建单协作。",
    builtin: true,
    createdAt: "2026-12-05T00:00:00+08:00",
  },
  {
    id: "antigravity-worker",
    name: "Antigravity（代码执行）",
    role: "executor",
    pinnedRole: "executor",
    pinnedActorId: "antigravity-worker",
    forceHold: false,
    harnessMode: "thin",
    transport: "mcp_stdio",
    description: "受控代码实现与单测验证执行端，领单写入带 CAS 漂移保护。",
    builtin: true,
    createdAt: "2026-12-05T00:00:00+08:00",
  },
  {
    id: "codex-reviewer",
    name: "Codex CLI（独立审校）",
    role: "reviewer",
    pinnedRole: "yushitai",
    pinnedActorId: "codex-reviewer",
    forceHold: false,
    harnessMode: "guided",
    transport: "cli_sandbox",
    description: "只读沙箱独立审查官，强制校验 reviewerId !== claimedBy，绝不自动结案。",
    builtin: true,
    createdAt: "2026-12-05T00:00:00+08:00",
  },
  {
    id: "hermes-ops",
    name: "Hermes（巡检与记忆运维）",
    role: "ops",
    pinnedRole: "hanlin",
    pinnedActorId: "hermes-ops",
    forceHold: true,
    harnessMode: "guided",
    transport: "mcp_stdio",
    description: "负责 memory/inbox/ 草稿沉淀与例行巡检，高危写操作默认进入 Hold 队列。",
    builtin: true,
    createdAt: "2026-12-05T00:00:00+08:00",
  },
]

export function generateMcpConfigJson(
  agent: Pick<RegisteredAgent, "id" | "pinnedRole" | "pinnedActorId" | "forceHold" | "harnessMode">,
): string {
  const harnessMode = resolveAgentHarnessMode(agent.harnessMode)
  const env: Record<string, string> = {
    DCOS_BRIDGE_PINNED_ROLE: agent.pinnedRole,
    DCOS_BRIDGE_PINNED_ACTOR_ID: agent.pinnedActorId,
    DCOS_HARNESS_MODE: harnessMode,
  }
  if (agent.forceHold) {
    env.DCOS_BRIDGE_ESCALATE_TOOLS = "*"
  }

  return JSON.stringify(
    {
      mcpServers: {
        [`dcos-${agent.id}`]: {
          command: "npx",
          args: ["tsx", "scripts/dcos-mcp-server.ts"],
          env,
        },
      },
    },
    null,
    2,
  )
}

export function generateAgentConfigYaml(
  agent: Pick<RegisteredAgent, "id" | "name" | "role" | "pinnedRole" | "pinnedActorId" | "forceHold" | "harnessMode">,
): string {
  const harnessMode = resolveAgentHarnessMode(agent.harnessMode)
  const isThin = harnessMode === "thin"
  const lines = [
    `agent_id: ${agent.id}`,
    `display_name: ${JSON.stringify(agent.name)}`,
    `role: ${agent.role}`,
    "mcp_bridge:",
    "  command: npx",
    "  args:",
    "    - tsx",
    "    - scripts/dcos-mcp-server.ts",
    "  env:",
    `    DCOS_BRIDGE_PINNED_ROLE: ${agent.pinnedRole}`,
    `    DCOS_BRIDGE_PINNED_ACTOR_ID: ${agent.pinnedActorId}`,
    `    DCOS_HARNESS_MODE: ${harnessMode}`,
    ...(agent.forceHold ? ['    DCOS_BRIDGE_ESCALATE_TOOLS: "*"'] : []),
    "harness:",
    `  mode: ${harnessMode}`,
    `  context_mode: ${isThin ? "file_index" : "inline"}`,
    `  plan_gate: ${isThin ? "optional" : "required"}`,
    `  strict_schema_guidance: ${isThin ? "false" : "true"}`,
    "governance:",
    "  read_only_fast_path: true",
    `  force_hold_on_write: ${agent.forceHold ? "true" : "false"}`,
    "  require_cas_resource_hash: true",
  ]
  return `${lines.join("\n")}\n`
}
