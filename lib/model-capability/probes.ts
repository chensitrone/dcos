/**
 * Capability probes（DCOS-MODEL-CAPABILITY-EVIDENCE-1）。
 * 只测 Router 实际使用的核心 capability;probe 调用真实 provider(model-native 判定,不做本地后处理伪造)。
 * 区分:model-native(provider 模型本身) vs effective(runtime+model)。
 */
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { probeOutcomeDigest } from "./types"

export const CAPABILITY_PROBE_CONTRACT_VERSION = "capability-probe-contract-v1"

export type CapabilityProbeContract = {
  capability: string
  precondition: string
  minimalTask: string
  /** 成功判定(对 provider 原始输出;禁止 wrapper 后处理冒充)。 */
  success: (output: string) => boolean
  note?: string
}

export type ProbeResult = {
  probeId: string
  capability: string
  providerId: string
  modelId: string
  passed: boolean
  outputExcerpt: string
  observedAt: string
  /** content-addressed probe outcome digest(绑定 contract 版本 + observed result + 输出摘要)。 */
  outcomeDigest: string
}

/** 获取 hermes CLI 可执行路径(与 hermes-runtime 相同解析)。 */
export function resolveHermesBin(): string | null {
  const candidates = [
    process.env.HERMES_BIN,
    joinHome("AppData", "Local", "hermes", "hermes-agent", "venv", "Scripts", "hermes.exe"),
    joinHome("AppData", "Local", "hermes", "hermes.exe"),
    joinHome("AppData", "Local", "hermes", "hermes.cmd"),
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return null
}

function joinHome(...parts: string[]): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "."
  return [home, ...parts].join("\\")
}

/** 通过 hermes CLI 真实调用 provider(模型-native;无 wrapper 后处理)。 */
function invokeModel(input: { provider: string; model?: string; task: string; timeoutMs: number }): { ok: boolean; output: string; error?: string } {
  const bin = resolveHermesBin()
  if (!bin) return { ok: false, output: "", error: "hermes bin not found" }
  const args = ["-z", input.task, "--cli", "--no-restore-cwd"]
  if (input.provider === "openrouter") {
    args.push("--provider", "openrouter")
    if (input.model) args.push("-m", input.model)
  }
  const result = spawnSync(bin, args, { encoding: "utf8", timeout: input.timeoutMs, maxBuffer: 2 * 1024 * 1024 })
  if (result.status !== 0) {
    return { ok: false, output: String(result.stderr ?? "").slice(0, 500), error: "exit " + String(result.status) }
  }
  return { ok: true, output: String(result.stdout ?? "") }
}

const STRUCTURED_OUTPUT: CapabilityProbeContract = {
  capability: "structured_output",
  precondition: "模型能按指示输出 JSON",
  minimalTask: '只输出一个 JSON 对象,不要任何其他文字:{"name":"rakazo","count":3}',
  success: (out) => {
    try {
      const parsed = JSON.parse(out.trim())
      return parsed?.name === "rakazo" && parsed?.count === 3
    } catch {
      return false
    }
  },
  note: "严格 JSON schema 满足(非本地后处理伪造)",
}

const GENERAL_REASONING: CapabilityProbeContract = {
  capability: "general_reasoning",
  precondition: "模型能完成基础推理",
  minimalTask: "23*47 等于多少?只输出数字。",
  success: (out) => {
    const m = out.trim().match(/\d+/)
    return m !== null && Number(m[0]) === 1081
  },
}

const CODE_GENERATION: CapabilityProbeContract = {
  capability: "code_generation",
  precondition: "模型能生成可解析代码",
  minimalTask: "写一个 JavaScript 函数 add(a,b),只输出函数体。",
  success: (out) => out.includes("function add") || out.includes("const add") || out.includes("return a + b"),
}

const TOOL_REASONING: CapabilityProbeContract = {
  capability: "tool_reasoning",
  precondition: "模型能规划工具调用",
  minimalTask: "你需要调用一个读取文件的工具 tool_read_file(path)。只输出 JSON 工具调用:{\"tool\":\"tool_read_file\",\"arguments\":{\"path\":\"/tmp/x\"}}",
  success: (out) => {
    try {
      const parsed = JSON.parse(out.trim())
      return parsed?.tool === "tool_read_file" && parsed?.arguments?.path === "/tmp/x"
    } catch {
      return false
    }
  },
  note: "模型-native 工具调用规划(非 runtime 执行结果)",
}

export const ROUTING_CAPABILITY_PROBES: Record<string, CapabilityProbeContract> = {
  structured_output: STRUCTURED_OUTPUT,
  general_reasoning: GENERAL_REASONING,
  code_generation: CODE_GENERATION,
  tool_reasoning: TOOL_REASONING,
}

/** 对指定 provider/model 跑一个 capability probe(真实 provider 调用)。 */
export function runCapabilityProbe(input: {
  provider: string
  model?: string
  capability: string
  timeoutMs?: number
}): ProbeResult {
  const contract = ROUTING_CAPABILITY_PROBES[input.capability]
  const providerId = input.provider
  const modelId = input.model ?? "default"
  if (!contract) {
    return {
      probeId: `probe-${input.capability}-${Date.now()}`,
      capability: input.capability,
      providerId,
      modelId,
      passed: false,
      outputExcerpt: "no probe contract",
      observedAt: new Date().toISOString(),
      outcomeDigest: probeOutcomeDigest({ capability: input.capability, contractVersion: CAPABILITY_PROBE_CONTRACT_VERSION, passed: false, outputExcerpt: "no probe contract", providerId, modelId }),
    }
  }
  const invocation = invokeModel({
    provider: input.provider,
    model: input.model,
    task: contract.minimalTask,
    timeoutMs: input.timeoutMs ?? 120_000,
  })
  const passed = invocation.ok && contract.success(invocation.output)
  const excerpt = (invocation.ok ? invocation.output : invocation.error ?? "").slice(0, 120)
  return {
    probeId: `probe-${input.capability}-${input.provider}-${input.model ?? "default"}-${Date.now()}`,
    capability: input.capability,
    providerId,
    modelId,
    passed,
    outputExcerpt: excerpt,
    observedAt: new Date().toISOString(),
    outcomeDigest: probeOutcomeDigest({ capability: input.capability, contractVersion: CAPABILITY_PROBE_CONTRACT_VERSION, passed, outputExcerpt: excerpt, providerId, modelId }),
  }
}
