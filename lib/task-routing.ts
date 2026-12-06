import agentRuntime from "@/data/agent_runtime.json"
import { costLevelLabels, executionTypeLabels } from "@/lib/agent-registry"
import { CLAUDE_FINAL_REVIEW_KEYWORDS as FINAL_REVIEW_KEYWORDS } from "@/lib/agent-runner"
import type { AgentRuntime, TaskRecommendation } from "@/lib/types"

const runtimes = agentRuntime as AgentRuntime[]

function getRuntime(officialId: string) {
  return runtimes.find((runtime) => runtime.officialId === officialId)
}

function runtimeLabel(runtime: AgentRuntime | undefined) {
  if (!runtime) return "未绑定 Agent Runtime"
  return `${runtime.runtimeName} / ${runtime.model} / ${executionTypeLabels[runtime.executionType]} / 成本${costLevelLabels[runtime.costLevel]}`
}

const keywordRoutes = [
  {
    keywords: ["代码", "Bug", "bug", "页面", "修复", "页面优化", "重构", "implementation"],
    ownerId: "works",
    reason: "任务内容涉及代码实现、Bug 修复或页面优化，推荐工部执行。",
    rule: "RULE-AGENT-004：Codex 负责实现与修复",
    ownerReasons: ["命中实现 / 修复关键词", "工部已绑定 Codex", "适合代码实现、Bug 修复、页面优化和小范围重构"],
  },
  {
    keywords: ["审查", "风险", "检查", "安全", "review"],
    ownerId: "censorate",
    reason: "任务内容涉及审查、风险或检查，推荐御史台处理。",
    rule: "风险 / 检查 / 审查 → 御史台",
    ownerReasons: ["任务内容涉及审查、风险或检查", "御史台适合发现验收风险", "审查结论可进入 Result Feedback 与复盘"],
  },
  {
    keywords: ["方案", "调研", "技术选型", "产品分析", "UI审查", "UI 审查", "增长方案", "需求拆解", "analysis"],
    ownerId: "academy",
    reason: "任务内容涉及方案、调研、产品分析或需求拆解，推荐翰林院先分析。",
    rule: "RULE-AGENT-002：Hermes 负责分析和审查",
    ownerReasons: ["命中分析 / 调研关键词", "翰林院已绑定 Hermes", "适合产品分析、UI 审查、用户研究、需求拆解和长上下文整理"],
  },
  {
    keywords: ["战略", "商业", "方向", "复杂规划", "路线图", "planning"],
    ownerId: "council",
    reason: "任务内容涉及战略、商业或方向判断，推荐军机处规划。",
    rule: "RULE-AGENT-003：Reasonix 负责规划和推理",
    ownerReasons: ["命中规划 / 战略关键词", "军机处已绑定 Reasonix", "适合战略规划、路线图、复杂推理、优先级判断和商业分析"],
  },
]

const allKeywords = Array.from(new Set(keywordRoutes.flatMap((item) => item.keywords).concat(FINAL_REVIEW_KEYWORDS)))

function isFinalReviewTask(text: string) {
  const normalized = text.toLowerCase()
  return FINAL_REVIEW_KEYWORDS.some((keyword) => normalized.includes(keyword.toLowerCase()))
}

export function recommendTaskRoute(title: string, description: string): TaskRecommendation {
  const text = `${title} ${description}`
  const finalReview = isFinalReviewTask(text)
  const route = finalReview
    ? {
        ownerId: "censorate",
        reason: "任务命中高风险终审范围，推荐御史台使用当前 reviewer runtime 基于 Git diff 审查。",
        rule: "RULE-AGENT-001：御史台 reviewer 只用于高风险终审 / Git diff 审查",
        ownerReasons: ["命中御史台终审关键词或高风险条件", "御史台已绑定只读 reviewer runtime", "终审 Prompt 将包含 Git diff 审查数据", "适合认证、权限、数据库、支付、消息、架构重构和上线前终审"],
      }
    : keywordRoutes.find((item) => item.keywords.some((keyword) => text.includes(keyword)))

  const matchedKeywords = allKeywords.filter((keyword) => text.toLowerCase().includes(keyword.toLowerCase()))
  const matchedRules = keywordRoutes
    .filter((item) => item.keywords.some((keyword) => text.includes(keyword)))
    .map((item) => item.rule)

  const ownerId = route?.ownerId ?? "secretariat"
  const runtime = getRuntime(ownerId)
  const needsResearch = ownerId === "academy" || ["方案", "调研", "技术选型", "需求拆解"].some((keyword) => text.includes(keyword))
  const needsStrictReview = ownerId === "censorate" || ["审查", "风险", "检查", "权限", "安全", "认证"].some((keyword) => text.includes(keyword))
  const reviewerReasons = needsStrictReview
    ? ["当前任务存在风险或审查关键词", "御史台负责风险识别与验收边界", finalReview ? "终审将基于 Git diff 审查真实变更" : "适合把执行结果转化为验收清单"]
    : ["所有任务默认由御史台做最终审核", "保持任务完成后的组织记忆质量", "防止执行结果缺少验收依据"]

  return {
    ownerId,
    reviewerId: "censorate",
    needsResearch,
    needsStrictReview,
    reason: route?.reason ?? "未命中特定部门规则，默认由中书令协调分派，御史台审核。",
    matchedKeywords,
    matchedRules: route?.rule ? Array.from(new Set([route.rule, ...matchedRules])) : matchedRules.length > 0 ? matchedRules : ["未命中特定规则 → 中书令协调"],
    ownerReasons: [...(route?.ownerReasons ?? ["未命中特定部门规则", "中书令适合复杂任务拆解 / 跨部门协调", "默认先由中书令判断任务边界"]), `Runtime：${runtimeLabel(runtime)}`],
    reviewerReasons,
    runtimeProvider: runtime?.provider,
    runtimeExecutionType: runtime?.executionType,
    runtimeCostLevel: runtime?.costLevel,
    runtimeReason: runtimeLabel(runtime),
  }
}
