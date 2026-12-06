import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import type { AgentConnectorStatus, AgentRunMode, AgentRuntime } from "@/lib/types"

type RuntimeEnvConfig = {
  execMode?: string
  command?: string
  confirmRequired?: string
}

const CLAUDE_CODE_RUNTIME_NAME = "Claude Code"
const DEFAULT_CLAUDE_COMMAND = "claude"

const runtimeEnv: Record<string, RuntimeEnvConfig> = {
  Codex: {
    execMode: process.env.CODEX_EXEC_MODE,
    command: process.env.CODEX_COMMAND,
  },
  Hermes: {
    execMode: process.env.HERMES_EXEC_MODE,
    command: process.env.HERMES_COMMAND,
  },
  Reasonix: {
    execMode: process.env.REASONIX_EXEC_MODE,
    command: process.env.REASONIX_COMMAND,
  },
  "Claude Code": {
    execMode: process.env.CLAUDE_CODE_EXEC_MODE,
    command: process.env.CLAUDE_CODE_COMMAND || DEFAULT_CLAUDE_COMMAND,
    confirmRequired: process.env.CLAUDE_CODE_CONFIRM_REQUIRED,
  },
  Human: {
    execMode: "manual",
  },
}

export const globalAgentRunMode = normalizeRunMode(process.env.AGENT_RUN_MODE)

function normalizeRunMode(value?: string): AgentRunMode {
  if (value === "manual-copy" || value === "manual") return "manual-copy"
  if (value === "local-command" || value === "local") return "local-command"
  if (value === "direct-api") return "direct-api"
  return "dry-run"
}

function parseExecutableCommand(command: string) {
  const parts = command.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((part) => part.replace(/^"|"$/g, "")) ?? []
  return {
    executable: parts[0] ?? "",
    baseArgs: parts.slice(1),
  }
}

function isClaudeCodeRuntime(runtime: AgentRuntime) {
  return runtime.runtimeName === CLAUDE_CODE_RUNTIME_NAME
}

function isClaudeCodeReviewRuntime(runtime: AgentRuntime) {
  return isClaudeCodeRuntime(runtime)
    && runtime.provider === "claude-code"
    && runtime.executionType === "review"
    && runtime.costLevel === "high"
}

function probeCommand(command: string, args: string[]) {
  const { executable } = parseExecutableCommand(command)
  if (!executable) {
    return { availability: "not-configured" as const, detail: "未配置直连命令。" }
  }

  try {
    const resolvedExecutable = resolveExecutableForProbe(executable)
    const output = execFileSync(resolvedExecutable, args, {
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    }).trim()

    return { availability: "available" as const, detail: output || "CLI 可用。" }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { availability: "unavailable" as const, detail: message }
  }
}

function resolveExecutableForProbe(executable: string) {
  if (process.platform !== "win32") return executable

  const lowerName = path.basename(executable).toLowerCase()
  const shouldResolveClaudeShim = lowerName === "claude" || lowerName === "claude.cmd" || lowerName === "claude.ps1"
  if (!shouldResolveClaudeShim) return executable

  const candidates: string[] = []
  try {
    const whereOutput = execFileSync("where.exe", ["claude.cmd"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    })

    for (const shimPath of whereOutput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
      candidates.push(path.join(path.dirname(shimPath), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"))
      candidates.push(shimPath)
    }
  } catch {
    // Fall through to the original executable so the UI can show the real failure reason.
  }

  return candidates.find((candidate) => existsSync(candidate)) ?? executable
}

function probeRuntime(runtime: AgentRuntime, config: RuntimeEnvConfig) {
  if (runtime.runtimeName === "Human") {
    return { availability: "manual" as const, detail: "Human 协调角色不执行本地命令。" }
  }

  const command = config.command?.trim() ?? ""
  if (!command) {
    return { availability: "not-configured" as const, detail: "未配置直连命令。" }
  }

  if (isClaudeCodeRuntime(runtime)) {
    return probeCommand(command, ["--version"])
  }

  return { availability: "available" as const, detail: "已配置直连命令，未执行探测。" }
}

function normalizeRuntimeMode(runtime: AgentRuntime, config: RuntimeEnvConfig, availability: AgentConnectorStatus["availability"]): AgentRunMode {
  if (runtime.runtimeName === "Human") return "manual-copy"

  const envMode = normalizeRunMode(config.execMode)
  if (isClaudeCodeRuntime(runtime)) {
    if (envMode === "manual-copy") return "manual-copy"
    if ((envMode === "local-command" || globalAgentRunMode === "local-command") && availability === "available") return "local-command"
    return "manual-copy"
  }

  if (globalAgentRunMode === "dry-run") return "dry-run"
  if (globalAgentRunMode === "local-command" && envMode === "local-command") return "local-command"
  if (globalAgentRunMode === "direct-api" && envMode === "direct-api") return "direct-api"
  if (envMode === "manual-copy") return "manual-copy"
  return globalAgentRunMode
}

function statusLabel(runtime: AgentRuntime, mode: AgentRunMode, availability: AgentConnectorStatus["availability"]) {
  if (runtime.runtimeName === "Human") return "manual"
  if (availability === "unavailable") return "unavailable"
  if (availability === "not-configured") return "not configured"
  return mode
}

function normalizeConfirmRequired(runtime: AgentRuntime, config: RuntimeEnvConfig) {
  if (isClaudeCodeRuntime(runtime)) return config.confirmRequired !== "false"
  return config.confirmRequired === "true"
}

function connectorWarning(runtime: AgentRuntime, mode: AgentRunMode, config: RuntimeEnvConfig, availabilityDetail: string | undefined) {
  if (isClaudeCodeRuntime(runtime)) {
    if (!isClaudeCodeReviewRuntime(runtime)) {
      return "Claude Code runtime 配置错误：御史台必须保持 review-only 且 costLevel 为 high。"
    }
    if (mode === "local-command") {
      return "Claude Code 已进入 local-command。高成本终审仍需要页面确认与 API route 服务端校验。"
    }
    return availabilityDetail ? `Claude Code 当前未直连：${availabilityDetail}` : "Claude Code 当前未直连。"
  }

  if (runtime.costLevel === "high") return "高成本 Agent，执行前必须确认。"
  return undefined
}

export function getAgentConnectorStatuses(runtimes: AgentRuntime[]): AgentConnectorStatus[] {
  return runtimes.map((runtime) => {
    const config = runtimeEnv[runtime.runtimeName] ?? {}
    const probe = probeRuntime(runtime, config)
    const mode = normalizeRuntimeMode(runtime, config, probe.availability)
    const commandConfigured = probe.availability === "available" || Boolean(config.command?.trim())
    const confirmRequired = normalizeConfirmRequired(runtime, config)

    return {
      officialId: runtime.officialId,
      runtimeName: runtime.runtimeName,
      provider: runtime.provider,
      mode,
      commandConfigured,
      costLevel: runtime.costLevel,
      confirmRequired,
      directApiReserved: mode === "direct-api",
      enabled: isClaudeCodeRuntime(runtime)
        ? runtime.enabled && isClaudeCodeReviewRuntime(runtime)
        : runtime.enabled,
      statusLabel: statusLabel(runtime, mode, probe.availability),
      availability: probe.availability,
      availabilityDetail: probe.detail,
      warning: connectorWarning(runtime, mode, config, probe.detail),
    }
  })
}

export function getConnectorStatusForOfficial(officialId: string, runtimes: AgentRuntime[]) {
  return getAgentConnectorStatuses(runtimes).find((connector) => connector.officialId === officialId)
}

export function getRuntimeCommand(runtimeName: string) {
  return runtimeEnv[runtimeName]?.command?.trim() ?? ""
}
