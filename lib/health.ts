/**
 * Health Monitor
 *
 * 检测 Digital Court OS 系统健康状态。
 * 四维度：Data Integrity / Growth Integrity / Runtime Integrity / Chronicle Integrity
 */

import type { RuntimeWarning } from "@/lib/schema"

export type HealthStatus = "healthy" | "warning" | "degraded" | "down"

export type SystemHealth = {
  status: HealthStatus
  score: number
  issues: string[]
  checkedAt: string
}

export type HealthCheckResult = {
  health: SystemHealth
  warnings: RuntimeWarning[]
  details: {
    dataIntegrity: HealthDetail
    growthIntegrity: HealthDetail
    runtimeIntegrity: HealthDetail
    chronicleIntegrity: HealthDetail
  }
}

export type HealthDetail = {
  status: HealthStatus
  score: number
  checks: { name: string; passed: boolean; detail: string }[]
}

// ── Helpers ── //

function now(): string {
  return new Date().toISOString()
}

function healthStatusFromScore(score: number): HealthStatus {
  if (score >= 90) return "healthy"
  if (score >= 70) return "warning"
  if (score >= 40) return "degraded"
  return "down"
}

// ── Data Integrity ── //

function checkDataIntegrity(data: {
  projectCount: number
  taskCount: number
  officialCount: number
  ruleCount: number
}): HealthDetail {
  const checks: HealthDetail["checks"] = []

  checks.push({
    name: "项目数据",
    passed: data.projectCount > 0,
    detail: data.projectCount > 0 ? `${data.projectCount} 个项目` : "无项目数据",
  })

  checks.push({
    name: "任务数据",
    passed: data.taskCount > 0,
    detail: data.taskCount > 0 ? `${data.taskCount} 个任务` : "无任务数据",
  })

  checks.push({
    name: "官员数据",
    passed: data.officialCount > 0,
    detail: data.officialCount > 0 ? `${data.officialCount} 位官员` : "无官员数据",
  })

  checks.push({
    name: "制度数据",
    passed: data.ruleCount > 0,
    detail: data.ruleCount > 0 ? `${data.ruleCount} 条制度` : "无制度数据",
  })

  const passed = checks.filter((c) => c.passed).length
  const score = Math.round((passed / checks.length) * 100)

  return { status: healthStatusFromScore(score), score, checks }
}

// ── Growth Integrity ── //

function checkGrowthIntegrity(canCalculate: boolean, errorDetail?: string): HealthDetail {
  const checks: HealthDetail["checks"] = [
    {
      name: "Growth 可计算",
      passed: canCalculate,
      detail: canCalculate ? "Growth 计算正常" : errorDetail ?? "Growth 计算异常",
    },
  ]

  const passed = checks.filter((c) => c.passed).length
  const score = Math.round((passed / checks.length) * 100)

  return { status: healthStatusFromScore(score), score, checks }
}

// ── Runtime Integrity ── //

function checkRuntimeIntegrity(runtime: {
  agentCount: number
  enabledCount: number
  hasProvider: boolean
  hasExecutionType: boolean
  hasModel: boolean
}): HealthDetail {
  const checks: HealthDetail["checks"] = []

  checks.push({
    name: "Agent Registry",
    passed: runtime.agentCount > 0,
    detail: runtime.agentCount > 0 ? `${runtime.agentCount} 个 Agent 注册` : "无 Agent 注册",
  })

  checks.push({
    name: "Runtime Provider",
    passed: runtime.hasProvider,
    detail: runtime.hasProvider ? "Provider 配置正常" : "缺少 Provider 配置",
  })

  checks.push({
    name: "Execution Type",
    passed: runtime.hasExecutionType,
    detail: runtime.hasExecutionType ? "执行类型配置正常" : "缺少执行类型配置",
  })

  checks.push({
    name: "Agent 启用",
    passed: runtime.enabledCount > 0,
    detail: runtime.enabledCount > 0 ? `${runtime.enabledCount} 个 Agent 已启用` : "无已启用 Agent",
  })

  const passed = checks.filter((c) => c.passed).length
  const score = Math.round((passed / checks.length) * 100)

  return { status: healthStatusFromScore(score), score, checks }
}

// ── Chronicle Integrity ── //

function checkChronicleIntegrity(hasChronicle: boolean, chronicleCount: number, errorDetail?: string): HealthDetail {
  const checks: HealthDetail["checks"] = [
    {
      name: "Chronicle 生成",
      passed: hasChronicle,
      detail: hasChronicle ? `Chronicle 正常，${chronicleCount} 条记录` : errorDetail ?? "Chronicle 未生成",
    },
  ]

  const passed = checks.filter((c) => c.passed).length
  const score = Math.round((passed / checks.length) * 100)

  return { status: healthStatusFromScore(score), score, checks }
}

// ── 主入口 ── //

export function calculateSystemHealth(context: {
  projectCount: number
  taskCount: number
  officialCount: number
  ruleCount: number
  reviewCount: number
  growthCanCalculate: boolean
  growthErrorDetail?: string
  agentRuntime: { officialId: string; provider: string; executionType: string; model: string; enabled: boolean }[]
  hasChronicle: boolean
  chronicleCount: number
  chronicleErrorDetail?: string
  growthStateCount: number
  growthErrorCount: number
}): HealthCheckResult {
  const warnings: RuntimeWarning[] = []

  const dataIntegrity = checkDataIntegrity({
    projectCount: context.projectCount,
    taskCount: context.taskCount,
    officialCount: context.officialCount,
    ruleCount: context.ruleCount,
  })

  const growthIntegrity = checkGrowthIntegrity(context.growthCanCalculate, context.growthErrorDetail)

  const runtime = context.agentRuntime
  const runtimeIntegrity = checkRuntimeIntegrity({
    agentCount: runtime.length,
    enabledCount: runtime.filter((r) => r.enabled).length,
    hasProvider: runtime.every((r) => r.provider && r.provider.length > 0),
    hasExecutionType: runtime.every((r) => r.executionType && r.executionType.length > 0),
    hasModel: runtime.every((r) => r.model && r.model.length > 0),
  })

  const chronicleIntegrity = checkChronicleIntegrity(
    context.hasChronicle,
    context.chronicleCount,
    context.chronicleErrorDetail,
  )

  const allDetails = [dataIntegrity, growthIntegrity, runtimeIntegrity, chronicleIntegrity]
  const overallScore = Math.round(allDetails.reduce((sum, d) => sum + d.score, 0) / allDetails.length)

  const issues: string[] = []
  allDetails.forEach((detail) => {
    detail.checks.filter((c) => !c.passed).forEach((c) => issues.push(c.detail))
  })

  if (context.growthErrorCount > 0) {
    issues.push(`${context.growthErrorCount} 个 Agent 的 Growth 计算出错`)
    warnings.push({
      level: "warning",
      source: "health.growth",
      message: `${context.growthErrorCount} 个 Agent 的 Growth 计算返回降级值`,
      createdAt: now(),
    })
  }

  return {
    health: {
      status: healthStatusFromScore(overallScore),
      score: overallScore,
      issues,
      checkedAt: now(),
    },
    warnings,
    details: {
      dataIntegrity,
      growthIntegrity,
      runtimeIntegrity,
      chronicleIntegrity,
    },
  }
}
