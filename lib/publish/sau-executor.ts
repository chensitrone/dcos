import "server-only"

import { execFile } from "node:child_process"
import { promisify } from "node:util"

import type { SauPublishSnapshot } from "@/lib/publish/approval-types"

const execFileAsync = promisify(execFile)

const DEFAULT_TIMEOUT_MS = 180_000
const MAX_OUTPUT_CHARACTERS = 20_000
const MAX_BUFFER_BYTES = 1024 * 1024

export class SauExecutorError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "SauExecutorError"
  }
}

export type SauExecutor = {
  execute(args: string[]): Promise<SauPublishSnapshot>
}

function validateExecutable(executable: string): string {
  const value = executable.trim()
  if (!value) {
    throw new SauExecutorError("SAU_EXECUTABLE 未配置，拒绝启动真实发布。")
  }
  if (/[\r\n]/.test(value)) {
    throw new SauExecutorError("SAU_EXECUTABLE 不能包含换行。")
  }
  if (/\s/.test(value)) {
    throw new SauExecutorError("SAU_EXECUTABLE 只能是单个可执行路径，不能携带命令行参数。")
  }
  return value
}

function truncate(value: string): string {
  if (value.length <= MAX_OUTPUT_CHARACTERS) return value
  return value.slice(0, MAX_OUTPUT_CHARACTERS) + "\n…（输出已截断）"
}

export function createSauExecutor(options?: {
  executable?: string
  env?: Record<string, string | undefined>
  timeoutMs?: number
}): SauExecutor {
  const executable = validateExecutable(
    options?.executable ?? options?.env?.SAU_EXECUTABLE ?? "sau",
  )
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return {
    async execute(args: string[]): Promise<SauPublishSnapshot> {
      const startedAt = new Date().toISOString()
      try {
        const { stdout, stderr } = await execFileAsync(executable, args, {
          shell: false,
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: MAX_BUFFER_BYTES,
          encoding: "utf8",
        })
        return {
          executable,
          args: [...args],
          exitCode: 0,
          stdout: truncate(stdout),
          stderr: truncate(stderr),
          startedAt,
          completedAt: new Date().toISOString(),
        }
      } catch (error) {
        const cause = error as {
          code?: number | string
          killed?: boolean
          stdout?: string
          stderr?: string
        }
        if (typeof cause.code === "number") {
          return {
            executable,
            args: [...args],
            exitCode: cause.code,
            stdout: truncate(cause.stdout ?? ""),
            stderr: truncate(cause.stderr ?? ""),
            startedAt,
            completedAt: new Date().toISOString(),
          }
        }
        if (cause.killed) {
          throw new SauExecutorError(`sau 子进程超时（${timeoutMs}ms）。`)
        }
        throw new SauExecutorError(
          `sau 子进程启动失败：${String(cause.code ?? (error as Error).message)}`,
        )
      }
    },
  }
}
