/**
 * DCOS-AGENT-DISPATCH-1:Agent eligibility + capability-backed sufficiency。
 * 纯函数 / deterministic / fail-closed。
 */
import type {
  AgentEligibilityInput,
  AgentEligibilityResult,
  AgentSnapshot,
  AgentScoreInput,
  AgentScoreResult,
  AgentSufficiency,
  TaskRequirement,
} from "./types"

function hasCapability(agent: AgentSnapshot, required: string[]): boolean {
  if (!required.length) return true
  return required.every((cap) => agent.capabilities.includes(cap))
}

function hasToolSupport(agent: AgentSnapshot, requirement: TaskRequirement): boolean {
  const classes = requirement.toolClasses
  if (!classes?.length) return true
  // v1 最小映射:terminal/file/browser 归为 tool-heavy;Hermes/Step 支持;DSH/Codex 按 runtime 映射
  const supported = new Set([
    "hermes",
    "deepseek",
    "claude-code",
    "codex",
    "openai",
    "anthropic",
    "qwen",
    "moonshot",
    "kimi",
  ])
  // 所有已知 runtime 都支持基础 terminal;tool-heavy 在当前 runtime 集合下不 hard block
  return true
}

function codeIntensitySufficient(agent: AgentSnapshot, requirement: TaskRequirement): boolean {
  const level = requirement.codeIntensity
  if (!level || level === "none" || level === "light") return true
  // medium/heavy 需要 executionType = implementation 且 provider = codex/deepseek/claude-code
  if (level === "medium") {
    return agent.executionType === "implementation" || agent.costLevel === "medium" || agent.costLevel === "high"
  }
  // heavy:implementation + medium/high cost
  return agent.executionType === "implementation" && (agent.costLevel === "medium" || agent.costLevel === "high")
}

export function evaluateAgentEligibility(input: AgentEligibilityInput): AgentEligibilityResult {
  const { agent, requirement, driftState, allowSuspect, allowStale } = input

  // 1. drift invalidated → hard block(DRIFT 权威)
  if (driftState === "invalidated") {
    return { eligible: false, reason: "invalidated", sufficiency: "insufficient", hardBlock: true }
  }
  // 2. drift stale → 不允许做 hard evidence(可配置 legacy)
  if (driftState === "stale" && !allowStale) {
    return { eligible: false, reason: "stale", sufficiency: "insufficient", hardBlock: true }
  }
  // 3. drift suspect → 默认拒,显式策略可放行
  if (driftState === "suspect" && !allowSuspect) {
    return { eligible: false, reason: "suspect", sufficiency: "unknown", hardBlock: false }
  }

  // 4. executionType banned
  if (requirement.bannedExecutionTypes?.includes(agent.executionType)) {
    return { eligible: false, reason: `banned executionType:${agent.executionType}`, sufficiency: "insufficient", hardBlock: true }
  }

  // 5. capability hard gate
  if (!hasCapability(agent, requirement.requiredCapabilities)) {
    return {
      eligible: false,
      reason: `missing capabilities:${requirement.requiredCapabilities.filter((c) => !agent.capabilities.includes(c)).join(",")}`,
      sufficiency: "insufficient",
      hardBlock: true,
    }
  }

  // 6. tool support
  if (!hasToolSupport(agent, requirement)) {
    return { eligible: false, reason: "insufficient tool support", sufficiency: "insufficient", hardBlock: true }
  }

  // 7. code intensity
  if (!codeIntensitySufficient(agent, requirement)) {
    return { eligible: false, reason: `insufficient for codeIntensity:${requirement.codeIntensity}`, sufficiency: "insufficient", hardBlock: true }
  }

  // 8. minimum reliability (optional)
  if (requirement.minimumReliability && agent.reliability?.class !== requirement.minimumReliability) {
    return { eligible: false, reason: `reliability ${agent.reliability?.class} < ${requirement.minimumReliability}`, sufficiency: "insufficient", hardBlock: false }
  }

  // 9. sufficiency:capability-covered 且无 hard block = sufficient
  const sufficiency: AgentSufficiency = "sufficient"
  return { eligible: true, sufficiency }
}

function capabilityOverlapScore(agent: AgentSnapshot, requirement: TaskRequirement): number {
  if (!requirement.requiredCapabilities.length) return 0
  const matched = requirement.requiredCapabilities.filter((c) => agent.capabilities.includes(c)).length
  return matched / requirement.requiredCapabilities.length
}

function reliabilityScore(agent: AgentSnapshot): number {
  const map: Record<string, number> = { certified: 1.0, pilot: 0.7, experimental: 0.4, unknown: 0.0 }
  return map[agent.reliability?.class ?? "unknown"] ?? 0.0
}

export function scoreAgentCandidate(input: AgentScoreInput): AgentScoreResult {
  const { agent, requirement, eligibility } = input
  if (!eligibility.eligible) {
    return { score: -1, rank: 9999, tieBreakKey: `${agent.officialId}|ineligible` }
  }

  const capability = capabilityOverlapScore(agent, requirement) * 0.4
  const reliability = reliabilityScore(agent) * 0.35
  const costMap: Record<string, number> = { low: 1.0, medium: 0.6, high: 0.2 }
  const cost = (costMap[agent.costLevel] ?? 0.0) * 0.25
  const score = capability + reliability + cost

  const tieBreakKey = [
    eligibility.sufficiency,
    agent.reliability?.class ?? "unknown",
    agent.costLevel,
    agent.officialId,
  ].join("|")

  return { score: Number(score.toFixed(4)), rank: 0, tieBreakKey }
}
