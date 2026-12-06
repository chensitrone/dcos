import { execFile, spawn } from "node:child_process"
import { access } from "node:fs/promises"
import path from "node:path"
import { getRuntimeCommand } from "@/lib/agent-connectors"
import {
  buildSafeAgentPrompt,
  createAgentRunResultId,
  createDryRunResult,
  createManualCopyResult,
  isBlockedCommand,
  isClaudeRuntime,
  nowRunLabel,
  validateAgentRunRequest,
} from "@/lib/agent-runner"
import type { AgentConnectorStatus, AgentRunRequest, AgentRunResult, AgentRuntime, Task } from "@/lib/types"

function runtimeFromRequest(request: AgentRunRequest): AgentRuntime {
  const runtimeName = request.runtimeName as AgentRuntime["runtimeName"]
  const providerMap: Record<string, AgentRuntime["provider"]> = {
    Codex: "codex",
    Hermes: "deepseek",
    Reasonix: "deepseek",
    "Claude Code": "claude-code",
    Human: "human",
  }
  const costMap: Record<string, AgentRuntime["costLevel"]> = {
    Codex: "medium",
    Hermes: "low",
    Reasonix: "low",
    "Claude Code": "high",
    Human: "low",
  }
  const executionMap: Record<string, AgentRuntime["executionType"]> = {
    Codex: "implementation",
    Hermes: "analysis",
    Reasonix: "planning",
    "Claude Code": "review",
    Human: "coordination",
  }

  return {
    officialId: request.officialId,
    runtimeName,
    provider: providerMap[request.runtimeName] ?? "human",
    model: request.runtimeName,
    interface: request.runtimeName === "Human" ? "manual" : "cli",
    role: "Agent Runner runtime validation",
    capabilities: [],
    costLevel: costMap[request.runtimeName] ?? "low",
    executionType: executionMap[request.runtimeName] ?? "coordination",
    enabled: true,
  }
}

function connectorFromRequest(request: AgentRunRequest, runtime: AgentRuntime): AgentConnectorStatus {
  const commandConfigured = Boolean(getRuntimeCommand(request.runtimeName))
  return {
    officialId: request.officialId,
    runtimeName: request.runtimeName,
    provider: runtime.provider,
    mode: request.mode,
    commandConfigured,
    costLevel: runtime.costLevel,
    confirmRequired: request.runtimeName === "Claude Code",
    directApiReserved: request.mode === "direct-api",
    enabled: runtime.enabled,
    statusLabel: commandConfigured ? request.mode : "not configured",
    availability: commandConfigured ? "available" : "not-configured",
    availabilityDetail: commandConfigured ? "命令已配置。" : "未配置直连命令。",
    warning: runtime.costLevel === "high" ? "高成本 Agent，执行前必须确认。" : undefined,
  }
}

function parseExecutableCommand(command: string) {
  const parts = command.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((part) => part.replace(/^"|"$/g, "")) ?? []
  return {
    executable: parts[0] ?? "",
    baseArgs: parts.slice(1),
  }
}

function isWindowsShellScript(executable: string) {
  return /\.(cmd|bat)$/i.test(executable)
}

function quoteWindowsCommandPart(value: string) {
  return /\s/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value
}

function formatLocalCommandError(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

async function fileExists(filePath: string) {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

async function runLocalCommand(command: string, prompt: string): Promise<{ output: string; error?: string }> {
  if (!command.trim()) {
    return { output: "", error: "直连命令为空，请先配置对应 *_COMMAND 环境变量。" }
  }

  if (isBlockedCommand(command)) {
    return {
      output: "",
      error: "命令被安全策略拦截：不允许删除文件、git commit、git push 或 git reset。",
    }
  }

  const safePrompt = buildSafeAgentPrompt(prompt)
  const { executable, baseArgs } = parseExecutableCommand(command)
  if (!executable) {
    return { output: "", error: "无法解析直连命令。" }
  }

  const usesPromptTemplate = baseArgs.some((arg) => arg.includes("{prompt}"))
  const finalArgs = baseArgs.map((arg) => arg.replaceAll("{prompt}", safePrompt))
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>

    try {
      if (process.platform === "win32" && isWindowsShellScript(executable)) {
        const comspec = process.env.ComSpec || "cmd.exe"
        const commandLine = [executable, ...finalArgs].map(quoteWindowsCommandPart).join(" ")
        child = spawn(comspec, ["/d", "/s", "/c", commandLine], {
          shell: false,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        })
      } else {
        child = spawn(executable, finalArgs, {
          shell: false,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        })
      }
    } catch (error) {
      resolve({
        output: "",
        error: `本地命令启动失败：${formatLocalCommandError(error)}`,
      })
      return
    }

    let stdout = ""
    let stderr = ""
    let settled = false

    const finish = (result: { output: string; error?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const timer = setTimeout(() => {
      child.kill()
      finish({ output: stdout.trim(), error: "本地命令执行超时，已停止。" })
    }, 300000)

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString()
    })
    child.on("error", (error) => {
      finish({ output: stdout.trim(), error: `本地命令执行失败：${error.message}` })
    })
    child.on("close", (code) => {
      finish({
        output: stdout.trim() || "本地命令已执行，但没有 stdout 输出。",
        error: code === 0 ? undefined : stderr.trim() || `本地命令退出码：${code}`,
      })
    })

    if (!usesPromptTemplate) {
      child.stdin?.write(safePrompt)
    }
    child.stdin?.end()
  })
}

async function runClaudeCodePrint(command: string, prompt: string): Promise<{ output: string; error?: string }> {
  if (!command.trim()) {
    return { output: "", error: "未配置 CLAUDE_CODE_COMMAND。" }
  }

  if (isBlockedCommand(command)) {
    return {
      output: "",
      error: "Claude Code 命令被安全策略拦截：不允许删除文件、git commit、git push 或 git reset。",
    }
  }

  const { executable, baseArgs } = parseExecutableCommand(command)
  if (!executable) {
    return { output: "", error: "无法解析 CLAUDE_CODE_COMMAND。" }
  }

  const resolvedExecutable = await resolveClaudeExecutable(executable)
  const removedClaudeOptions = new Set(["-p", "--print", "--permission-mode", "--model"])
  const safeBaseArgs = baseArgs.filter((arg, index, args) => {
    const previous = args[index - 1]
    if (arg.includes("{prompt}")) return false
    if (removedClaudeOptions.has(arg)) return false
    if (previous === "--permission-mode" || previous === "--model") return false
    return true
  })
  const finalArgs = [...safeBaseArgs, "--print", prompt]

  return new Promise((resolve) => {
    execFile(
      resolvedExecutable,
      finalArgs,
      {
        shell: false,
        windowsHide: true,
        timeout: 300000,
        maxBuffer: 1024 * 1024 * 8,
      },
      (error, stdout, stderr) => {
        const output = stdout.trim()
        if (error) {
          resolve({
            output,
            error: stderr.trim() || error.message,
          })
          return
        }

        resolve({
          output: output || "Claude Code 已执行，但没有 stdout 输出。",
        })
      },
    )
  })
}

async function execFileText(executable: string, args: string[]) {
  return new Promise<string>((resolve) => {
    execFile(executable, args, { shell: false, windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? "" : stdout.trim())
    })
  })
}

async function resolveClaudeExecutable(executable: string) {
  if (process.platform !== "win32") return executable

  const lowerName = path.basename(executable).toLowerCase()
  const shouldResolveShim = lowerName === "claude" || lowerName === "claude.cmd" || lowerName === "claude.ps1"
  if (!shouldResolveShim) return executable

  const candidates: string[] = []
  if (path.isAbsolute(executable)) {
    candidates.push(path.join(path.dirname(executable), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"))
  }

  const whereOutput = await execFileText("where.exe", ["claude.cmd"])
  for (const shimPath of whereOutput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
    candidates.push(path.join(path.dirname(shimPath), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"))
  }

  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate
  }

  return executable
}

export async function runAgentFromRequest(request: AgentRunRequest, confirmedHighCost = false, task?: Task): Promise<AgentRunResult> {
  const runtime = runtimeFromRequest(request)
  const connector = connectorFromRequest(request, runtime)
  const validation = validateAgentRunRequest({ request, runtime, connector, task, confirmedHighCost })

  if (request.mode === "dry-run") {
    return createDryRunResult(request, "当前 AGENT_RUN_MODE 保持 dry-run，或用户手动选择了 dry-run。")
  }

  if (request.mode === "manual-copy") {
    return createManualCopyResult(request)
  }

  if (validation === "requires-confirmation") {
    return {
      id: createAgentRunResultId(request.taskId, request.officialId),
      taskId: request.taskId,
      officialId: request.officialId,
      runtimeName: request.runtimeName,
      mode: request.mode,
      status: "requires-confirmation",
      output: "Claude Code 是高成本终审角色。请在页面确认后再调用。",
      createdAt: nowRunLabel(),
    }
  }

  if (validation) {
    return {
      id: createAgentRunResultId(request.taskId, request.officialId),
      taskId: request.taskId,
      officialId: request.officialId,
      runtimeName: request.runtimeName,
      mode: request.mode,
      status: "failed",
      output: "Agent Runner 未执行。",
      error: validation,
      createdAt: nowRunLabel(),
    }
  }

  if (request.mode === "direct-api") {
    return {
      id: createAgentRunResultId(request.taskId, request.officialId),
      taskId: request.taskId,
      officialId: request.officialId,
      runtimeName: request.runtimeName,
      mode: request.mode,
      status: "failed",
      output: "direct-api 仅预留接口，本阶段不调用外部 API。",
      error: "direct-api reserved",
      createdAt: nowRunLabel(),
    }
  }

  const command = getRuntimeCommand(request.runtimeName)
  const localResult = isClaudeRuntime(request.runtimeName)
    ? await runClaudeCodePrint(command, request.prompt)
    : await runLocalCommand(command, request.prompt)

  return {
    id: createAgentRunResultId(request.taskId, request.officialId),
    taskId: request.taskId,
    officialId: request.officialId,
    runtimeName: request.runtimeName,
    mode: request.mode,
    status: localResult.error ? "failed" : "success",
    output: localResult.output,
    error: localResult.error,
    createdAt: nowRunLabel(),
  }
}
