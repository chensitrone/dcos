/**
 * Defensive Runtime Wrappers
 *
 * 所有 Growth / Narrative / Dynamics / Chronicle / Interventions 计算
 * 统一包裹 try/catch，出现异常返回安全默认值而非抛出。
 */

import type { RuntimeWarning } from "@/lib/schema"

// ── 安全的默认返回值 ── //

type CalcResult<T> = {
  data: T
  error: boolean
  warnings: RuntimeWarning[]
}

function safeWrap<T>(
  fn: () => T,
  fallback: T,
  source: string,
  label: string,
): CalcResult<T> {
  try {
    const result = fn()
    return { data: result, error: false, warnings: [] }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      data: fallback,
      error: true,
      warnings: [
        {
          level: "critical" as const,
          source: `defensive.${source}`,
          message: `${label} 计算崩溃: ${message}。已使用降级默认值。`,
          createdAt: new Date().toISOString(),
        },
      ],
    }
  }
}

// ── 用于 GrowthCommandCenter 的防御性包装 ── //

import type {
  AgentGrowthState,
  OrganizationHealth,
  OrganizationMemory,
  OrganizationEvolution,
} from "@/lib/types"

// 降级用的空 AgentGrowthState
export function emptyAgentGrowthState(officialId: string): AgentGrowthState {
  return {
    officialId,
    growthScore: 0,
    growthTrend: "flat",
    rank: { currentRank: "从九品", nextRank: null, currentScore: 0, nextThreshold: 100, remainingToNext: 100 },
    dynamicScores: [],
    traits: [],
    partnerships: [],
    growthEvents: [],
  }
}

// 降级用的空 OrganizationHealth
export function emptyOrganizationHealth(): OrganizationHealth {
  return {
    score: 0,
    level: "需要整顿",
    taskCompletionRate: 0,
    reviewPassRate: 0,
    ruleCount: 0,
    activeAgentCount: 0,
    riskPenalty: 0,
    explanation: ["系统健康度计算失败，显示降级默认值。"],
  }
}

// 降级用的空 OrganizationMemory
export function emptyOrganizationMemory(): OrganizationMemory {
  return {
    newRulesCount: 0,
    newGrowthEventsCount: 0,
    mostActiveAgent: null,
    mostSuccessfulPair: null,
    mostCommonFailureReason: null,
    riskHotspots: [],
    effectiveRules: [],
    chronicle: [],
  }
}

// 降级用的空 OrganizationEvolution
export function emptyOrganizationEvolution(): OrganizationEvolution {
  return {
    stage: { stage: "萌芽期", score: 0, nextStage: null, remaining: 100, requirements: [] },
    healthTrend: [],
    chronicle: [],
    relationshipHistory: [],
    milestones: [],
    summary: ["OrganizationEvolution 计算失败，使用降级默认值。"],
  }
}

// ── 导出 safeWrap 供外部使用 ── //

export { safeWrap, type CalcResult }
