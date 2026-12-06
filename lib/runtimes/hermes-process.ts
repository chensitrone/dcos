/**
 * Hermes 进程解析与运行契约(DCOS-RUNTIME-ADAPTER-REAL-2)。
 * 真实审计(本机):Hermes Agent v0.20.1 (2026.8.13),binary 位于
 *   %LOCALAPPDATA%\hermes\hermes-agent\venv\Scripts\hermes.exe,
 *   provider=DeepSeek, model=deepseek-v4-flash(默认)。
 * 调用契约:hermes -z <instruction> --cli --no-restore-cwd -m <model>
 *   -z/--oneshot:非交互一次性执行(exit code 语义可观察)
 *   --no-restore-cwd:禁止 hermes 恢复会话 cwd(实测默认会回到用户 home)
 *   shell:false spawn;instruction 作为单一 argv 元素传递(无 shell 拼接)。
 */
import { realpathSync } from "node:fs"
import { join } from "node:path"
import { runDshProcess, type DshProcessOutcome, type DshRunInput } from "@/lib/harness/dsh-process"

export type HermesInvocation = {
  command: string
  version?: string
}

export type HermesProcessOutcome = DshProcessOutcome

export type HermesProcessRunner = (input: DshRunInput) => Promise<DshProcessOutcome>

/** 解析 Hermes 可执行文件路径(优先级:hermesBin 参数 → HERMES_BIN 环境变量 → 本机已知安装路径)。 */
export function resolveHermesBinaryPath(options?: { hermesBin?: string; localAppData?: string }): string {
  const explicit = options?.hermesBin ?? process.env.HERMES_BIN
  if (explicit) return realpathSync.native(explicit)
  const localAppData = options?.localAppData ?? process.env.LOCALAPPDATA
  if (localAppData) {
    const known = join(localAppData, "hermes", "hermes-agent", "venv", "Scripts", "hermes.exe")
    return realpathSync.native(known)
  }
  throw new Error("无法定位 hermes:未提供 hermesBin / HERMES_BIN 且 LOCALAPPDATA 未设置。")
}

export const HERMES_VERSION_RE = /v(\d+\.\d+\.\d+)/

const versionCache = new Map<string, string | undefined>()

/** 解析 Hermes 版本(运行 `hermes --version`,解析 vX.Y.Z;失败返回 undefined,不猜)。 */
export async function resolveHermesVersion(command: string): Promise<string | undefined> {
  const cached = versionCache.get(command)
  if (cached !== undefined || versionCache.has(command)) return cached
  let version: string | undefined
  try {
    const outcome = await runDshProcess({
      invocation: { command, prefixArgs: [], version: undefined },
      args: ["--version"],
      cwd: process.cwd(),
      timeoutMs: 10_000,
      maxOutputBytes: 16 * 1024,
      env: process.env,
    })
    const match = HERMES_VERSION_RE.exec(outcome.stdout)
    version = match ? match[1] : undefined
  } catch {
    version = undefined
  }
  versionCache.set(command, version)
  return version
}

export { runDshProcess }
export type { DshProcessRunner, DshRunInput } from "@/lib/harness/dsh-process"
