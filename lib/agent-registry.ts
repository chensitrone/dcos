import type { AgentReadiness, AgentRuntime, AgentRuntimeProvider, Official, OrganizationAgentReadiness } from "@/lib/types"

export const providerLabels: Record<AgentRuntime["provider"], string> = {
  codex: "Codex",
  deepseek: "DeepSeek",
  "claude-code": "Claude Code",
  human: "Human",
}

export const executionTypeLabels: Record<AgentRuntime["executionType"], string> = {
  implementation: "代码实现",
  analysis: "分析研究",
  review: "审查评估",
  planning: "规划判断",
  coordination: "调度协调",
}

export const costLevelLabels: Record<AgentRuntime["costLevel"], string> = {
  low: "低",
  medium: "中",
  high: "高",
}

export const agentRoutingRules: Array<{
  id: string
  title: string
  provider: AgentRuntimeProvider
  description: string
}> = [
  {
    id: "RULE-AGENT-001",
    title: "Claude Code 只用于高风险终审",
    provider: "claude-code",
    description: "认证、权限、数据库、支付、消息系统、架构重构和上线前终审优先交由御史台绑定的 Claude Code。",
  },
  {
    id: "RULE-AGENT-002",
    title: "Hermes 负责分析和审查",
    provider: "deepseek",
    description: "产品分析、UI 审查、用户研究、需求拆解、长上下文整理和页面问题审查优先交由翰林院绑定的 Hermes。",
  },
  {
    id: "RULE-AGENT-003",
    title: "Reasonix 负责规划和推理",
    provider: "deepseek",
    description: "战略规划、路线图、增长方案、商业模式、优先级判断和 Alpha 测试计划优先交由军机处绑定的 Reasonix。",
  },
  {
    id: "RULE-AGENT-004",
    title: "Codex 负责实现与修复",
    provider: "codex",
    description: "代码实现、Bug 修复、页面优化和重构优先交由工部绑定的 Codex。",
  },
  {
    id: "RULE-AGENT-005",
    title: "高成本 Agent 使用限制",
    provider: "human",
    description: "是否调用 Claude Code 必须由中书令判断；普通小修小改不得直接进入高成本终审。",
  },
]

export function getRuntimeForOfficial(officialId: string, runtimes: AgentRuntime[]) {
  return runtimes.find((runtime) => runtime.officialId === officialId)
}

export function calculateAgentReadiness(official: Official, runtime: AgentRuntime | undefined): AgentReadiness {
  const missing: string[] = []
  const evidence: string[] = []
  let score = 0

  if (runtime) {
    score += 25
    evidence.push("已存在 Agent Runtime 注册记录")
  } else {
    missing.push("缺少 Agent Runtime 注册记录")
  }

  if (runtime?.enabled) {
    score += 20
    evidence.push("运行时绑定已启用")
  } else {
    missing.push("运行时绑定尚未启用")
  }

  if (runtime?.provider) {
    score += 15
    evidence.push(`已绑定运行时：${runtime.runtimeName} / ${providerLabels[runtime.provider]}`)
  } else {
    missing.push("缺少 provider")
  }

  if (runtime?.executionType) {
    score += 15
    evidence.push(`已标注执行类型：${executionTypeLabels[runtime.executionType]}`)
  } else {
    missing.push("缺少 executionType")
  }

  if ((runtime?.capabilities.length ?? 0) >= 3) {
    score += 15
    evidence.push(`能力标签 ${runtime?.capabilities.length ?? 0} 个`)
  } else {
    missing.push("能力标签不足 3 个")
  }

  if (runtime?.model && runtime.interface) {
    score += 5
    evidence.push(`模型与接口已登记：${runtime.model} / ${runtime.interface}`)
  } else {
    missing.push("缺少 model 或 interface")
  }

  if (official.model && official.role) {
    score += 10
    evidence.push("官员画像已包含模型和职责")
  } else {
    missing.push("官员画像缺少模型或职责")
  }

  return {
    officialId: official.id,
    score: Math.min(100, score),
    level: score >= 85 ? "ready" : score >= 55 ? "partial" : "not-ready",
    missing,
    evidence,
  }
}

export function calculateOrganizationAgentReadiness(officials: Official[], runtimes: AgentRuntime[]): OrganizationAgentReadiness {
  const records = officials.map((official) => calculateAgentReadiness(official, getRuntimeForOfficial(official.id, runtimes)))
  const readyCount = records.filter((record) => record.level === "ready").length
  const enabledCount = runtimes.filter((runtime) => runtime.enabled).length
  const totalCount = officials.length
  const score = totalCount === 0 ? 0 : Math.round(records.reduce((total, record) => total + record.score, 0) / totalCount)
  const gaps = Array.from(new Set(records.flatMap((record) => record.missing))).slice(0, 5)

  return {
    score,
    readyCount,
    enabledCount,
    totalCount,
    gaps,
    records,
  }
}
