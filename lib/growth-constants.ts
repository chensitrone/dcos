/**
 * 集中管理 lib/growth.ts 中的业务阈值与权重常量。
 *
 * 抽取原则：只收纳语义明确、表达业务规则的魔法数字（成长值增减、等级/影响力分线、
 * 风险阈值、特质达成门槛等）。无歧义的字面量（如 slice(0, N)、排序、百分比换算的
 * 100、四舍五入精度）保留在原处，不在此处堆砌。
 */

// ---------------------------------------------------------------------------
// 成长值增减（calculateAgentGrowthState / calculateGrowthExplanation）
// ---------------------------------------------------------------------------

/** 作为负责人完成任务获得的成长值 */
export const GROWTH_TASK_COMPLETED = 10
/** 作为审核人通过任务获得的成长值 */
export const GROWTH_TASK_REVIEW_PASSED = 5
/** 普通任务被驳回扣减的成长值 */
export const GROWTH_TASK_REJECTED = -8
/** 高风险/紧急任务被驳回扣减的成长值 */
export const GROWTH_TASK_REJECTED_HIGH_RISK = -23
/** 参与制度沉淀获得的成长值 */
export const GROWTH_RULE_CONTRIBUTION = 6
/** 本地驳回复盘扣减的成长值 */
export const GROWTH_LOCAL_REVIEW_PENALTY = -8
/** 连续驳回（达到阈值后）的额外扣减 */
export const GROWTH_STREAK_FAIL_PENALTY = -10

/** 历史贡献值折算为成长基线的系数 */
export const CONTRIBUTION_TO_GROWTH_RATIO = 0.2
/** 本地功劳贡献值折算为成长值的系数 */
export const LOCAL_MERIT_TO_GROWTH_RATIO = 0.5

/** 触发连续失败额外扣减所需的最少驳回次数 */
export const STREAK_FAIL_REJECT_THRESHOLD = 2

// ---------------------------------------------------------------------------
// 能力分（AgentCapabilityScores）
// ---------------------------------------------------------------------------

/** 缺省能力分基线 */
export const CAPABILITY_BASELINE = 50
/** 能力分 / 各类比率的下界 */
export const SCORE_MIN = 0
/** 能力分 / 各类比率的上界 */
export const SCORE_MAX = 100

// ---------------------------------------------------------------------------
// Agent 特质达成门槛（calculateTraits）
// ---------------------------------------------------------------------------

/** 「执行专家」所需完成的负责人任务数 */
export const TRAIT_EXECUTION_EXPERT_THRESHOLD = 3
/** 「风险守卫者」所需审核通过任务数 */
export const TRAIT_RISK_GUARD_THRESHOLD = 3
/** 「战略研究员」所需研究类任务数 */
export const TRAIT_RESEARCHER_THRESHOLD = 2
/** 「开拓者」所需创意类任务数 */
export const TRAIT_PIONEER_THRESHOLD = 2
/** 「协调者」所需协作链路任务数 */
export const TRAIT_COORDINATOR_THRESHOLD = 4
/** 「制度建设者」所需参与制度数 */
export const TRAIT_RULE_BUILDER_THRESHOLD = 1
/** 「复盘修正中」所需本地驳回复盘数 */
export const TRAIT_LOCAL_REJECT_THRESHOLD = 1

// ---------------------------------------------------------------------------
// 组织健康度（calculateOrganizationHealth）
// ---------------------------------------------------------------------------

/** 健康度评级：高效运转下限 */
export const HEALTH_LEVEL_EXCELLENT = 90
/** 健康度评级：稳定发展下限 */
export const HEALTH_LEVEL_STABLE = 80
/** 健康度评级：基本稳定下限 */
export const HEALTH_LEVEL_BASIC = 60

/** 健康度加权：任务完成率权重 */
export const HEALTH_WEIGHT_COMPLETION = 0.35
/** 健康度加权：审核通过率权重 */
export const HEALTH_WEIGHT_REVIEW = 0.25
/** 健康度加权：制度分权重 */
export const HEALTH_WEIGHT_RULE = 0.2
/** 健康度加权：活跃度分权重 */
export const HEALTH_WEIGHT_ACTIVE = 0.2

/** 每条制度折算的制度分 */
export const HEALTH_RULE_SCORE_PER_RULE = 12
/** 每个高风险失败的健康度扣分 */
export const HEALTH_RISK_PENALTY_PER_FAILURE = 4
/** 高风险失败扣分上限 */
export const HEALTH_RISK_PENALTY_CAP = 25

// ---------------------------------------------------------------------------
// 影响力分级（impactFromDelta）
// ---------------------------------------------------------------------------

/** 影响力判定为「高」的成长值绝对值下限 */
export const IMPACT_HIGH_THRESHOLD = 10
/** 影响力判定为「中」的成长值绝对值下限 */
export const IMPACT_MEDIUM_THRESHOLD = 5

// ---------------------------------------------------------------------------
// 组织里程碑（calculateMilestones）
// ---------------------------------------------------------------------------

/** 里程碑：完成任务数目标 */
export const MILESTONE_TASK_COUNT = 50
/** 里程碑：沉淀制度数目标 */
export const MILESTONE_RULE_COUNT = 10
/** 里程碑：组织健康度目标 */
export const MILESTONE_HEALTH_SCORE = 90
/** 里程碑：Agent 晋升正七品对应的成长值 */
export const MILESTONE_RANK_SEVEN_SCORE = 1000

// ---------------------------------------------------------------------------
// 兜底日期
// ---------------------------------------------------------------------------

/**
 * RuleRecord 类型本身不含任何日期字段（仅 LocalRuleRecord 扩展出 createdAt）。
 * 当规则对象缺少 createdAt 时，用此集中常量作为事件时间兜底，避免散落写死。
 */
export const RULE_FALLBACK_DATE = "2026-06-05"
