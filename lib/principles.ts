/**
 * Organization Principles 家训系统
 *
 * 负责：
 * 1. 加载所有家训
 * 2. 按 Agent 匹配适用家训
 * 3. 按任务类型/分类匹配相关家训（供 Prompt Generator 注入）
 * 4. 生成复盘反省项
 */

import principles from "@/data/principles.json"
import type { Principle, PrincipleReflection } from "@/lib/types"

// ── 加载器 ──

let cached: Principle[] | null = null

export function getPrinciples(): Principle[] {
  if (!cached) {
    cached = (principles as Principle[]).sort((a, b) => a.priority - b.priority)
  }
  return cached
}

// ── 查询函数 ──

/** 获取总纲 (priority 0) */
export function getPreamble(): Principle | undefined {
  return getPrinciples().find((p) => p.priority === 0)
}

/** 按分类获取 */
export function getPrinciplesByCategory(category: string): Principle[] {
  return getPrinciples().filter((p) => p.category === category)
}

/** 按 Agent ID 获取适用家训（ALL + 指定 agent） */
export function getPrinciplesForAgent(officialId: string): Principle[] {
  return getPrinciples().filter(
    (p) => p.appliesTo.includes("ALL") || p.appliesTo.includes(officialId),
  )
}

/** 按优先级降序获取 */
export function getTopPrinciples(limit: number): Principle[] {
  return getPrinciples().filter((p) => p.priority > 0).slice(0, limit)
}

// ── Prompt Context 注入 ──

type TaskContext = {
  riskLevel: string
  priority: string
  description: string
  title: string
  projectId: string
}

const CATEGORY_TRIGGER_KEYWORDS: Record<string, string[]> = {
  risk: ["认证", "支付", "权限", "数据库", "生产环境", "密码", "token", "api", "key", "secret", "登录", "注册"],
  review: ["复盘", "审核", "审查", "检查", "review", "验收"],
  growth: ["成长", "学习", "优化", "重构", "改进"],
  institution: ["制度", "规则", "规范", "流程", "沉淀"],
  collaboration: ["协作", "合作", "配合", "联合"],
  truth: ["debug", "排查", "诊断", "调查", "分析"],
}

/** 根据任务 + 分类关键词匹配相关家训 */
export function getRelevantPrinciples(
  task: TaskContext,
  maxCount = 3,
): Principle[] {
  const all = getPrinciples()
  const text = `${task.title} ${task.description} ${task.riskLevel} ${task.priority}`.toLowerCase()

  // 高风险/紧急任务 → 总是注入 DC-PRINCIPLE-007
  const forced: Set<string> = new Set()
  if (task.riskLevel === "高" || task.priority === "紧急") {
    forced.add("DC-PRINCIPLE-007")
    forced.add("DC-PRINCIPLE-008")
  }

  // 关键词匹配
  const scored = all
    .filter((p) => p.priority > 0)
    .map((p) => {
      let score = forced.has(p.id) ? 100 : 0
      const keywords = CATEGORY_TRIGGER_KEYWORDS[p.category] ?? []
      for (const kw of keywords) {
        if (text.includes(kw.toLowerCase())) score += 10
      }
      return { principle: p, score }
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)

  return scored.slice(0, maxCount).map(({ principle }) => principle)
}

// ── 复盘反思路 ──

/** 为复盘生成家训反思路 */
export function generatePrincipleReflections(
  taskContext: TaskContext,
): PrincipleReflection[] {
  const relevant = getRelevantPrinciples(taskContext, 5)
  const preamble = getPreamble()

  const reflections: PrincipleReflection[] = []

  // 总纲总是反省
  if (preamble) {
    reflections.push({
      principleId: preamble.id,
      title: preamble.title,
      practiced: true,
      note: "",
    })
  }

  for (const p of relevant) {
    reflections.push({
      principleId: p.id,
      title: p.title,
      practiced: false,
      note: "",
    })
  }

  return reflections
}

/** 将 PrincipleReflection 转换为显示文本 */
export function formatReflection(r: PrincipleReflection): string {
  const status = r.practiced ? "✅ 已践行" : "⚠️ 需要关注"
  return `${status} ${r.title}` + (r.note ? ` → ${r.note}` : "")
}
