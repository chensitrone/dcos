/**
 * Runtime health probes（DCOS-RUNTIME-HEALTH-RELIABILITY-1）。
 * 原则:
 *  - probe 不是执行:不创建 Task/Execution、不改 Board、不触发 review_pending。
 *  - probe 最小副作用:binary exists/version、local endpoint health。不跑模型推理、不创建 Computer。
 *  - 不读取/持久 credential(Hermes config 等)。
 *  - Rakazo:分层检查 api(3100)+ supervisor(7091);worker consumption 不可观测 → 如实 unknown。
 */
import { execFile } from "node:child_process"
import { access } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

const execFileP = promisify(execFile)

export type RuntimeProbeResult = {
  runtimeId: string
  probeSucceeded: boolean
  reasonCode: "ok" | "binary_missing" | "process_unreachable" | "endpoint_unreachable" | "required_service_unavailable" | "probe_timeout" | "probe_invalid_response"
  version?: string
}

function timeoutP<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("probe_timeout")), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

/** Harness:binary exists + version(dsh --version,无业务副作用)。Windows 下 npm shim 是 .cmd,spawn 需 shell 模式。 */
export async function probeDeepseekHarness(
  input: { binaryPath?: string; timeoutMs?: number } = {},
): Promise<RuntimeProbeResult> {
  const timeoutMs = input.timeoutMs ?? 10_000
  // 候选:显式路径 → env → PATH 手动解析(Node access 不做 PATH 解析)
  const candidates: string[] = []
  if (input.binaryPath) {
    candidates.push(input.binaryPath)
  } else {
    if (process.env.DSH_BIN) candidates.push(process.env.DSH_BIN)
    const pathSep = process.platform === "win32" ? ";" : ":"
    const pathDirs = (process.env.PATH ?? "").split(pathSep).filter(Boolean)
    for (const dir of pathDirs) {
      for (const name of ["dsh", "dsh.cmd", "dsh.exe"]) {
        candidates.push(join(dir, name))
      }
    }
  }
  // 1) binary 存在性(platform-independent)
  let found: string | undefined
  for (const candidate of candidates) {
    try {
      await timeoutP(access(candidate), timeoutMs)
      found = candidate
      break
    } catch {
      continue
    }
  }
  if (!found) {
    return { runtimeId: "deepseek-harness", probeSucceeded: false, reasonCode: "binary_missing" }
  }
  // 2) version(shell 模式兼容 .cmd shim;失败不致命——binary 存在已足够判 healthy)
  try {
    const result = await timeoutP(
      execFileP(found, ["--version"], { timeout: timeoutMs, windowsHide: true, shell: process.platform === "win32" }),
      timeoutMs,
    )
    const version = (result.stdout || "").trim().split("\n")[0] || undefined
    return { runtimeId: "deepseek-harness", probeSucceeded: true, reasonCode: "ok", version }
  } catch {
    return { runtimeId: "deepseek-harness", probeSucceeded: true, reasonCode: "ok" }
  }
}

/** Hermes:binary exists + version(--version,不读 config/credential)。 */
export async function probeHermesAgent(
  input: { binaryPath?: string; timeoutMs?: number } = {},
): Promise<RuntimeProbeResult> {
  const timeoutMs = input.timeoutMs ?? 10_000
  const candidates = input.binaryPath
    ? [input.binaryPath]
    : [
        process.env.HERMES_BIN,
        process.env.LOCALAPPDATA
          ? join(process.env.LOCALAPPDATA, "hermes", "hermes-agent", "venv", "Scripts", "hermes.exe")
          : undefined,
      ].filter((p): p is string => Boolean(p))
  for (const candidate of candidates) {
    try {
      await timeoutP(access(candidate), timeoutMs)
      const result = await timeoutP(
        execFileP(candidate, ["--version"], { timeout: timeoutMs, windowsHide: true }),
        timeoutMs,
      )
      const version = (result.stdout || "").trim().split("\n")[0]
      return { runtimeId: "hermes-agent", probeSucceeded: true, reasonCode: "ok", version }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg.includes("ENOENT") || msg.includes("not found") || msg.includes("Cannot find")) {
        continue
      }
      return { runtimeId: "hermes-agent", probeSucceeded: false, reasonCode: "probe_timeout" }
    }
  }
  return { runtimeId: "hermes-agent", probeSucceeded: false, reasonCode: "binary_missing" }
}

/** Rakazo:api health + supervisor health 分层。worker consumption 不可观测 → 不宣称 worker healthy。 */
export async function probeRakazo(
  input: { apiUrl?: string; supervisorUrl?: string; timeoutMs?: number } = {},
): Promise<RuntimeProbeResult & { checks?: { api: string; supervisor: string; worker: "unknown" } }> {
  const timeoutMs = input.timeoutMs ?? 10_000
  const apiUrl = (input.apiUrl ?? process.env.RAKAZO_BASE_URL ?? "http://127.0.0.1:3100").replace(/\/$/, "")
  const supervisorUrl = (input.supervisorUrl ?? process.env.RAKAZO_SUPERVISOR_URL ?? "http://127.0.0.1:7091").replace(/\/$/, "")

  async function checkHealth(url: string): Promise<boolean> {
    try {
      const res = await timeoutP(fetch(url + "/health", { signal: AbortSignal.timeout(timeoutMs) }), timeoutMs)
      if (!res.ok) return false
      const body = (await res.json()) as { ok?: boolean }
      return body.ok === true
    } catch {
      return false
    }
  }

  const apiOk = await checkHealth(apiUrl)
  const supervisorOk = await checkHealth(supervisorUrl)
  if (apiOk && supervisorOk) {
    return {
      runtimeId: "rakazo",
      probeSucceeded: true,
      reasonCode: "ok",
      checks: { api: "pass", supervisor: "pass", worker: "unknown" },
    }
  }
  const reason: "endpoint_unreachable" | "required_service_unavailable" =
    apiOk ? "required_service_unavailable" : "endpoint_unreachable"
  return {
    runtimeId: "rakazo",
    probeSucceeded: false,
    reasonCode: reason,
    checks: { api: apiOk ? "pass" : "fail", supervisor: supervisorOk ? "pass" : "fail", worker: "unknown" },
  }
}

/** 统一 probe 入口(按 runtimeId)。 */
export async function probeRuntime(runtimeId: string, input?: Record<string, unknown>): Promise<RuntimeProbeResult> {
  switch (runtimeId) {
    case "deepseek-harness":
      return probeDeepseekHarness(input as { binaryPath?: string; timeoutMs?: number })
    case "hermes-agent":
      return probeHermesAgent(input as { binaryPath?: string; timeoutMs?: number })
    case "rakazo":
      return probeRakazo(input as { apiUrl?: string; supervisorUrl?: string; timeoutMs?: number })
    default:
      return { runtimeId, probeSucceeded: false, reasonCode: "probe_invalid_response" }
  }
}
