export type OfficialStatus = "空闲" | "执行中" | "待审核" | "离线"
export type TaskPriority = "低" | "中" | "高" | "紧急"
export type TaskStatus =
  | "待分配"
  | "待执行"
  | "执行中"
  | "待审核"
  | "已完成"
  | "已驳回"
  | "已归档"
export type RiskLevel = "低" | "中" | "高"
export type TimelineEventType = "success" | "warning" | "promotion" | "demotion" | "transfer" | "tag"
export type TaskReviewResult = "成功" | "部分成功" | "失败" | "打回重做"
export type DecisionExecutionStatus = "已执行" | "执行中" | "已废弃" | "待验证"
export type RuleSeverity = "低" | "中" | "高"
export type RuleStatus = "生效中" | "待验证" | "已废弃"
export type LocalMeritRole = "负责人" | "审核人"
export type AgentRuntimeName = "Codex" | "Hermes" | "Reasonix" | "Claude Code" | "Human"
export type AgentRuntimeProvider = "codex" | "deepseek" | "claude-code" | "human"
export type AgentRuntimeInterface = "local-agent-workbench" | "cli" | "web" | "manual"
export type AgentRuntimeCostLevel = "low" | "medium" | "high"
export type AgentRuntimeExecutionType = "implementation" | "analysis" | "review" | "planning" | "coordination"
export type AgentExecutionResultType = "implementation" | "analysis" | "planning" | "review"
export type AgentExecutionBuildStatus = "passed" | "failed" | "not-applicable"
export type AgentExecutionReviewDecision = "approved" | "rejected" | "needs-revision"
export type AgentExecutionConfirmationStatus = "pending" | "accepted" | "overridden"

export type ExternalTaskReference = {
  provider: "dashi-taskboard"
  projectId: string
  issueId: string
  identifier?: string
  url?: string
  linkedAt: string
}

export type ConversationReference = {
  threadId: string
  source: "task" | "comment" | "review" | "automation"
  sourceId?: string
  title: string
  summary?: string
  recordedAt: string
}

export type Project = {
  id: string
  name: string
  path: string
  type: string
  phase: string
  techStack: string[]
  currentIssues: string[]
  prohibitions: string[]
  linkedAgents: string[]
  projectLocalPath?: string   // 本地绝对路径（供 FanBox/Claude Code/Codex 打开）
  fanboxOpenUrl?: string       // FanBox 自定义协议 URL（fanbox://open?path=...）
}

export type ProjectWorkspaceEntry = {
  name: string
  relativePath: string
  type: "directory" | "file"
  extension?: string
  size: number
  modifiedAt: string
  previewKind: "image" | "markdown" | "text" | "video" | "other"
}

export type ProjectWorkspaceSnapshot = {
  projectId: string
  projectName: string
  rootPath: string
  currentPath: string
  parentPath: string | null
  entries: ProjectWorkspaceEntry[]
  assetEntries: ProjectWorkspaceEntry[]
  readOnly: true
  note: string
}

export type Official = {
  id: string
  name: string
  titleEn?: string
  role: string
  model: string
  strengths: string[]
  weaknesses: string[]
  status: OfficialStatus
  successRate: number
  totalTasks: number
  contribution: number
  rank: string
}

export type AgentRuntime = {
  officialId: string
  runtimeName: AgentRuntimeName
  provider: AgentRuntimeProvider
  model: string
  interface: AgentRuntimeInterface
  role: string
  capabilities: string[]
  costLevel: AgentRuntimeCostLevel
  executionType: AgentRuntimeExecutionType
  enabled: boolean
  usageNote?: string
}

export type AgentReadiness = {
  officialId: string
  score: number
  level: "ready" | "partial" | "not-ready"
  missing: string[]
  evidence: string[]
}

export type OrganizationAgentReadiness = {
  score: number
  readyCount: number
  enabledCount: number
  totalCount: number
  gaps: string[]
  records: AgentReadiness[]
}

export type Task = {
  id: string
  projectId: string
  title: string
  description: string
  priority: TaskPriority
  ownerId: string
  reviewerId: string
  status: TaskStatus
  createdAt: string
  dueAt: string
  executionLog: string[]
  reviewResult: string
  riskLevel: RiskLevel
  externalTaskRefs?: ExternalTaskReference[]
  conversationRefs?: ConversationReference[]

  // ── DC×FB Phase 2: FanBox 集成字段（全部可选，不影响现有任务） ──
  /** FanBox Agent 会话 ID，用于回放/追溯 */
  agentSessionId?: string
  /** 任务需要监听的文件路径列表（FanBox 用 fs.watch 监听） */
  watchedFiles?: string[]
  /** 任务执行期间变更的文件记录（FanBox → DCOS 回传） */
  changedFiles?: FileChangeRecord[]
}

/** FanBox 文件变更记录 */
export type FileChangeRecord = {
  path: string
  action: 'created' | 'modified' | 'deleted'
  timestamp: string
}

/**
 * FanBox 操作指令 — DCOS 发给 FanBox 的动作描述
 * 当 DCOS dispatch 任务时，生成此指令让 FanBox 自动执行
 */
export type FanboxActionItem = {
  /** 动作类型 */
  action: 'open_project' | 'run_agent' | 'watch_files' | 'report_back'
  /** 项目本地绝对路径 */
  projectPath: string
  /** 终端命令（如 'codex exec "fix bug #123"'） */
  launchCommand?: string
  /** 需要监听的文件 glob */
  watchGlob?: string
  /** DCOS 回调 URL（FanBox 完成后回传结果） */
  callbackUrl?: string
}

export type ProjectState = {
  projectId: string
  currentPhase: string
  techStack: string[]
  completedItems: string[]
  currentIssues: string[]
  prohibitions: string[]
  shortTermGoals: string[]
  longTermGoals: string[]
}

export type DecisionLog = {
  id: string
  time: string
  projectId: string
  decision: string
  reason: string
  participantAgentIds: string[]
  affectedProjects: string[]
  affectedAgents: string[]
  executionStatus: DecisionExecutionStatus
  impact: string
}

export type MeritRecord = {
  officialId: string
  completedTasks: number
  successfulTasks: number
  rejectedTasks: number
  contribution: number
  strongFields: string[]
  commonIssues: string[]
  rankHistory: string[]
  contributionSources: ContributionSource[]
}

export type AgentCapabilityScores = {
  execution: number
  planning: number
  review: number
  research: number
  stability: number
  creativity: number
  costControl: number
  riskAwareness: number
}

export type TaskFitItem = {
  type: string
  score: number
}

export type AgentSuccessCase = {
  taskId: string
  title: string
  projectId: string
  contributionNote: string
  contribution: number
}

export type AgentFailureCase = {
  taskId: string
  title: string
  projectId: string
  reason: string
  improvement: string
}

export type PromotionAdvice = {
  summary: string
  risk: string
  suggestion: string
  condition: string
}

export type AgentPartner = {
  officialId: string
  name: string
  reason: string
  collaborationScore: number
}

export type RecentEvaluation = {
  summary: string
  strength: string
  risk: string
  nextSuggestion: string
}

export type TimelineEvent = {
  date: string
  event: string
  type: TimelineEventType
}

export type AgentProfile = {
  officialId: string
  recommendedPosition: string
  topPartners: AgentPartner[]
  recentEvaluation: RecentEvaluation
  capabilities: AgentCapabilityScores
  bestFor: string[]
  notFor: string[]
  taskFit: TaskFitItem[]
  successCases: AgentSuccessCase[]
  failureCases: AgentFailureCase[]
  promotionAdvice: PromotionAdvice
  timeline: TimelineEvent[]
}

export type ContributionSource = {
  taskId: string
  title: string
  contribution: number
}

export type AgentReviewImpact = {
  officialId: string
  contributionChange: number
  successRateChange: number
  newTags: string[]
  positionSuggestion: string
  rankSuggestion: string
}

export type RuleRecord = {
  id: string
  title: string
  sourceReviewId: string
  reason: string
  appliesTo: string[]
  severity: RuleSeverity
  status: RuleStatus
}

export type LocalMeritRecord = {
  id: string
  taskId: string
  taskTitle: string
  projectId: string
  officialId: string
  role: LocalMeritRole
  contribution: number
  reason: string
  createdAt: string
}

export type LocalTaskReview = {
  id: string
  taskId: string
  projectId: string
  title: string
  reason: string
  improvement: string
  relatedAgents: string[]
  createdAt: string
  canConvertToRule: boolean
  rating?: number // 1-5, human calibration signal
  sourceExecutionResultId?: string
  sourceReviewDecision?: AgentExecutionReviewDecision
  sourceReviewRisks?: string[]
  draftStatus?: "draft" | "completed"
}

export type TaskRating = {
  taskId: string
  score: number // 1-5
  ratedAt: string
}

export type LocalRuleRecord = RuleRecord & {
  createdAt: string
}

export type TaskReview = {
  id: string
  taskId: string
  projectId: string
  ownerId: string
  reviewerId: string
  result: TaskReviewResult
  contributionDelta: number
  reviewedAt: string
  summary: string
  taskBackground: string
  executionSummary: string
  reviewComment: string
  successReasons: string[]
  failureReasons: string[]
  lessons: string[]
  nextRecommendedOwnerId: string
  nextWarnings: string[]
  agentImpact: AgentReviewImpact[]
}

export type TaskRoutingExplain = {
  matchedKeywords: string[]
  matchedRules: string[]
  ownerReasons: string[]
  reviewerReasons: string[]
}

export type TaskRecommendation = TaskRoutingExplain & {
  ownerId: string
  reviewerId: string
  needsResearch: boolean
  needsStrictReview: boolean
  reason: string
  runtimeProvider?: AgentRuntimeProvider
  runtimeExecutionType?: AgentRuntimeExecutionType
  runtimeCostLevel?: AgentRuntimeCostLevel
  runtimeReason?: string
}

export type PromptPack = {
  id: string
  officialId: string
  runtimeName: string
  provider: string
  model: string
  executionType: string
  prompt: string
  taskId: string
  generatedAt: string
  finalReviewDiffIncluded?: boolean
  finalReviewDiffTruncated?: boolean
  finalReviewChangedFileCount?: number
  finalReviewDiffStat?: string
}

export type AgentExecutionResult = {
  id: string
  taskId: string
  officialId: string
  runtimeName: string
  model: string
  resultType: AgentExecutionResultType
  summary: string
  details: string
  modifiedFiles?: string[]
  buildStatus?: AgentExecutionBuildStatus
  typecheckStatus?: AgentExecutionBuildStatus
  reviewDecision?: AgentExecutionReviewDecision
  risks?: string[]
  suggestions?: string[]
  parseWarning?: string
  confirmationStatus?: AgentExecutionConfirmationStatus
  adoptedReviewDecision?: AgentExecutionReviewDecision
  originalReviewDecision?: AgentExecutionReviewDecision
  humanOverrideReason?: string
  adoptedAt?: string
  createdAt: string
}

export type GrowthTrend = "up" | "down" | "flat"

export type GrowthRankProgress = {
  currentRank: string
  nextRank: string | null
  currentScore: number
  nextThreshold: number | null
  remainingToNext: number
}

export type DynamicCapabilityChange = {
  key: keyof AgentCapabilityScores
  label: string
  before: number
  after: number
  delta: number
  reasons: string[]
}

export type AgentTrait = {
  name: string
  earnedAt: string
  reason: string
}

export type AgentPartnership = {
  officialId: string
  name: string
  successfulCollaborations: number
  totalCollaborations: number
  successRate: number
  collaborationScore: number
  recentTaskTitles: string[]
}

export type AgentGrowthEvent = {
  id: string
  date: string
  title: string
  detail: string
  delta: number
  capabilityChanges: string[]
  source: "task" | "merit" | "review" | "rule" | "dispatch" | "profile" | "execution-feedback"
}

export type AgentGrowthState = {
  officialId: string
  growthScore: number
  growthTrend: GrowthTrend
  rank: GrowthRankProgress
  dynamicScores: DynamicCapabilityChange[]
  traits: AgentTrait[]
  partnerships: AgentPartnership[]
  growthEvents: AgentGrowthEvent[]
  dispatcherMetrics?: {
    dispatchSuccessRate: number
    taskMatchAccuracy: number
    reviewPassRate: number
    collaborationSatisfaction: number
  }
}

export type OrganizationHealth = {
  score: number
  level: string
  taskCompletionRate: number
  reviewPassRate: number
  ruleCount: number
  activeAgentCount: number
  riskPenalty: number
  explanation: string[]
}

export type GrowthExplanationItem = {
  source: "base" | "task" | "review" | "merit" | "rule" | "dispatch" | "collaboration" | "penalty" | "execution-feedback"
  label: string
  delta: number
  reason: string
  relatedIds: string[]
}

export type GrowthExplanation = {
  officialId: string
  growthScore: number
  baseScore: number
  netGrowth: number
  items: GrowthExplanationItem[]
}

export type AgentNetworkStats = {
  agentAId: string
  agentBId: string
  agentAName: string
  agentBName: string
  totalCollaborations: number
  successCount: number
  successRate: number
  recentTasks: string[]
}

export type RuleImpact = {
  ruleId: string
  title: string
  beforePassRate: number
  afterPassRate: number
  avoidedFailures: number
  evidence: string[]
}

export type OrganizationMemory = {
  newRulesCount: number
  newGrowthEventsCount: number
  mostActiveAgent: {
    officialId: string
    name: string
    activityCount: number
  } | null
  mostSuccessfulPair: AgentNetworkStats | null
  mostCommonFailureReason: {
    reason: string
    count: number
  } | null
  riskHotspots: {
    keyword: string
    count: number
    evidence: string[]
  }[]
  effectiveRules: RuleImpact[]
  chronicle: {
    id: string
    time: string
    title: string
    detail: string
    source: "task" | "review" | "rule" | "growth" | "memory"
  }[]
}

export type ChronicleEvent = {
  id: string
  date: string
  title: string
  description: string
  impact: "low" | "medium" | "high"
  category: "growth" | "rule" | "partnership" | "failure" | "health" | "milestone"
  relatedAgents: string[]
  relatedTasks: string[]
}

export type HealthHistoryPoint = {
  date: string
  score: number
  reasons: string[]
}

export type RelationshipHistory = {
  agentAId: string
  agentBId: string
  agentAName: string
  agentBName: string
  date: string
  event: string
  delta: number
}

export type OrganizationMilestone = {
  id: string
  date: string
  title: string
  description: string
  achieved: boolean
}

export type OrganizationStage = {
  stage: string
  score: number
  nextStage: string | null
  remaining: number
  requirements: string[]
}

export type OrganizationEvolution = {
  stage: OrganizationStage
  healthTrend: HealthHistoryPoint[]
  chronicle: ChronicleEvent[]
  relationshipHistory: RelationshipHistory[]
  milestones: OrganizationMilestone[]
  summary: string[]
}

export type OrganizationAdvice = {
  id: string
  level: "info" | "warning" | "critical"
  category: "risk" | "growth" | "collaboration" | "rule" | "organization"
  title: string
  description: string
  recommendation: string
  evidence: string[]
}

export type OrganizationGoal = {
  id: string
  horizon: "short" | "mid" | "long"
  title: string
  description: string
  successMetric: string
  priority: number
}

export type FutureProjection = {
  currentStage: string
  projectedStage: string
  confidence: number
  reason: string
  requiredActions: string[]
}

export type OrganizationStory = {
  title: string
  summary: string
  changed: string
  futureMeaning: string
  evidence: string[]
}

export type ChronicleCenter = {
  story: OrganizationStory
  events: ChronicleEvent[]
  relationshipChronicle: ChronicleEvent[]
  ruleChronicle: ChronicleEvent[]
}

export type HeadlineEvent = {
  id: string
  date: string
  title: string
  summary: string
  impact: "high"
  category: "milestone" | "rule" | "risk" | "growth" | "partnership"
}

export type RelationshipStory = {
  agentAId: string
  agentBId: string
  title: string
  summary: string
  evidence: string[]
}

export type RuleLifecycleStep = {
  stage: "发现问题" | "形成复盘" | "沉淀制度" | "制度上线" | "制度生效" | "效果评估" | "核心制度"
  date: string
  description: string
  achieved: boolean
}

export type RuleLifecycle = {
  ruleId: string
  title: string
  currentStage: string
  impactSummary: string
  steps: RuleLifecycleStep[]
}

export type ImpactChainStep = {
  title: string
  description: string
  type: "task" | "review" | "rule" | "growth" | "partnership" | "milestone"
}

export type ImpactChain = {
  id: string
  title: string
  summary: string
  sourceEventId: string
  steps: ImpactChainStep[]
  outcome: string
  impactLevel: "low" | "medium" | "high"
}

export type LearningLoop = {
  id: string
  title: string
  problem: string
  experience: string
  rule: string
  execution: string
  result: string
  newExperience: string
}

export type OrganizationNarrative = {
  id: string
  title: string
  summary: string
  timeframe: "7d" | "30d" | "90d"
  keyEvents: string[]
  keyImpacts: string[]
  keyRelationships: string[]
  stageChange?: string
}

export type OrganizationArc = {
  title: string
  description: string
  confidence: number
}

export type RelationshipNarrative = {
  id: string
  title: string
  summary: string
  agents: string[]
  evidence: string[]
}

export type PersonalStory = {
  officialId: string
  title: string
  summary: string
  keyMoments: string[]
  relationshipNarrative?: string
}

export type NarrativeTimelineItem = {
  id: string
  date: string
  title: string
  description: string
  importance: "normal" | "important" | "turning-point"
}

export type PersonalLegacy = {
  officialId: string
  assets: string[]
  summary: string
}

export type OrganizationTension = {
  id: string
  category: "growth" | "risk" | "collaboration" | "rule" | "workload"
  level: "low" | "medium" | "high"
  title: string
  description: string
  recommendation: string
  evidence: string[]
}

export type EmergenceSignal = {
  id: string
  title: string
  description: string
  confidence: number
  category: "relationship" | "growth" | "rule" | "organization"
  evidence: string[]
}

export type FutureTrajectory = {
  currentState: string
  projectedState: string
  confidence: number
  reasons: string[]
  actions: string[]
}

export type OrganizationMomentum = {
  score: number
  direction: "up" | "stable" | "down"
  explanation: string
}

export type RelationshipEvolution = {
  id: string
  title: string
  currentStage: string
  futureTrend: string
  confidence: number
  evidence: string[]
}

export type RuleStability = {
  ruleId: string
  title: string
  state: "growing" | "stable" | "declining" | "inactive"
  description: string
  evidence: string[]
}

export type AgentDynamics = {
  officialId: string
  momentum: OrganizationMomentum
  tensions: OrganizationTension[]
  emergenceSignals: EmergenceSignal[]
  summary: string
}

export type Intervention = {
  id: string
  level: "info" | "warning" | "critical"
  category: "growth" | "risk" | "collaboration" | "rule" | "organization"
  title: string
  reason: string
  recommendation: string
  expectedImpact: string
  evidence: string[]
}

export type OrganizationFocus = {
  title: string
  reason: string
  horizon: "short" | "mid" | "long"
}

export type AgentRunMode = "dry-run" | "manual-copy" | "local-command" | "direct-api"

export type AgentRunStatus = "success" | "failed" | "requires-confirmation" | "dry-run"

export type FinalReviewChangedFile = {
  path: string
  status: string
  safeToExpand: boolean
  reason?: string
}

export type FinalReviewDiffInput = {
  projectId: string
  baseCommit?: string
  headCommit?: string
  changedFiles: FinalReviewChangedFile[]
  diffStat: string
  unifiedDiff?: string
  truncated: boolean
  warnings: string[]
}

export type FinalReviewContext = {
  taskId: string
  projectId: string
  title: string
  description: string
  modifiedFiles: string[]
  diffSummary?: string
  projectName?: string
  workSummary?: string
  reportedModifiedFiles?: string[]
  diff?: FinalReviewDiffInput
  riskLevel: "低" | "中" | "高"
}

export type AgentRunRequest = {
  taskId: string
  officialId: string
  runtimeName: string
  prompt: string
  mode: AgentRunMode
}

export type AgentRunApiBody = {
  request?: AgentRunRequest
  confirmedHighCost?: boolean
}

export type AgentRunResult = {
  id: string
  taskId: string
  officialId: string
  runtimeName: string
  mode: AgentRunMode
  status: AgentRunStatus
  output: string
  error?: string
  createdAt: string
}

export type AgentConnectorStatus = {
  officialId: string
  runtimeName: string
  provider: AgentRuntimeProvider
  mode: AgentRunMode
  commandConfigured: boolean
  costLevel: AgentRuntimeCostLevel
  confirmRequired: boolean
  directApiReserved: boolean
  enabled: boolean
  statusLabel: string
  availability?: "available" | "unavailable" | "not-configured" | "manual"
  availabilityDetail?: string
  warning?: string
}

// ── Organization Principles 家训 ──

// ── World Model: 共享记忆层类型 ──

/** 事件总线中的事件类型标识 */
export type WorldModelEventType =
  | 'task.created' | 'task.dispatched' | 'task.reported' | 'task.reviewed'
  | 'observation.recorded' | 'observation.disputed' | 'observation.confirmed'
  | 'rule.promoted' | 'rule.evaluated' | 'rule.deprecated'
  | 'dispute.raised' | 'dispute.resolved'
  | 'consensus.reached'
  | 'world_model.updated'

/** 事件总线条目 — World Model 的唯一事实来源 */
export type WorldModelEvent = {
  id: string
  actorId: string
  projectId?: string
  eventType: WorldModelEventType
  payload: Record<string, unknown>
  narrativeId?: string
  createdAt: string
}

/** 观察分类 */
export type ObservationCategory = 'pattern' | 'anomaly' | 'insight' | 'risk' | 'opportunity'

/** 观察状态 */
export type ObservationStatus = 'submitted' | 'disputed' | 'confirmed' | 'rejected'

/** 贡献者的观察条目 */
export type Observation = {
  id: string
  eventId: string
  contributorId: string
  projectId?: string
  category: ObservationCategory
  title: string
  description: string
  evidenceUrls: string[]
  tags: string[]
  status: ObservationStatus
  confirmationCount: number
  disputeCount: number
  narrativeId?: string
  createdAt: string
  updatedAt: string
}

/** 叙事链 */
export type Narrative = {
  id: string
  projectId?: string
  title: string
  summary?: string
  chain: string[]          // 有序的事件 ID 列表
  outcome?: string
  impactLevel: 'low' | 'medium' | 'high'
  status: 'active' | 'completed' | 'archived'
  createdAt: string
  updatedAt: string
}

// ── Organization Principles 家训 ──

export type PrincipleCategory =
  | "truth"
  | "review"
  | "institution"
  | "collaboration"
  | "growth"
  | "risk"
  | "human"
  | "learning"
  | "mindset"

export type Principle = {
  id: string
  title: string
  summary: string
  subtitle?: string
  category: PrincipleCategory
  appliesTo: string[]
  priority: number
  createdAt: string
}

export type PrincipleReflection = {
  principleId: string
  title: string
  practiced: boolean
  note: string
}

export type CourtBoardItemType = "task" | "result" | "review" | "question" | "escalation"

export type CourtBoardStatus = "open" | "in_progress" | "review_pending" | "done" | "needs_human" | "blocked"

export type CourtBoardProject = "BeanLink" | "DCOS" | "BeanRecruit" | "Career"

export type Comment = {
  ts: string
  role: string
  type: "汇报" | "建议" | "提醒" | "审核"
  body: string
  verdict?: "通过" | "打回" | "升级"
}

export type CourtBoardItem = {
  id: string
  threadId: string
  fromOfficialId: string
  toOfficialId: string | "all"
  type: CourtBoardItemType
  project?: CourtBoardProject
  projectId: string
  status: CourtBoardStatus
  title: string
  body: string
  linkedTaskId?: string
  /** 可选前置依赖工单 ID 列表；存在未完成前置工单时不计入可立即领取。 */
  blockedBy?: string[]
  /** 可选批次/编组 ID（Convoy），用于聚合同一目标拆出的多张子工单。 */
  convoyId?: string
  nextAction?: string
  externalTaskRefs?: ExternalTaskReference[]
  /** threadId 是当前主线程；conversationRefs 记录同一任务跨对话的关联历史。 */
  conversationRefs?: ConversationReference[]
  createdAt: string
  updatedAt: string
  /** 可选执行领取人 ID（由 MCP 桥接领单写入，供御史台审查校验 reviewerId !== claimedBy）。 */
  claimedBy?: string
  /** 可选执行领取时间（秒级 +08:00）。 */
  claimedAt?: string
  /** 最近一次结构化只读审查摘要（等待人工最终确认，不自动结案）。 */
  lastReview?: CourtBoardReviewSummary
  comments?: Comment[]
  /** 操作员对提案的裁定，独立于执行任务终审；只由专用端点写入。 */
  decisionApproval?: CourtBoardDecisionApproval
}

export type CourtBoardReviewFinding = {
  file: string
  line: number | null
  severity: "critical" | "high" | "medium" | "low"
  issue: string
}

export type CourtBoardReviewSummary = {
  verdict: "PASS" | "REJECT"
  reasonCodes: string[]
  findings: CourtBoardReviewFinding[]
  reviewerId: string
  reviewedAt: string
  requiresHumanConfirmation: true
}

export type CourtBoardDecisionApproval = {
  schemaVersion: 1
  verdict: "approved" | "rejected"
  authority: "authenticated_operator"
  decidedAt: string
  sourceUpdatedAt: string
  proposalDigest: string
  rationale: string
  idempotencyKey: string
}

export type CourtBoardHeartbeatAction = {
  id: string
  priority: "high" | "medium" | "low"
  targetOfficialId: string | "all"
  title: string
  description: string
  evidence: string[]
  linkedBoardItemIds: string[]
}

export type CourtBoardHeartbeat = {
  generatedAt: string
  mode: "dry-run"
  focusThreadId: string | null
  summary: string
  actions: CourtBoardHeartbeatAction[]
  humanApprovals: CourtBoardItem[]
  constraints: string[]
  nextWakeup: string
}

export type CourtBoardDraft = {
  generatedAt: string
  chronicleMarkdown: string
  decisionMarkdown: string
  combinedMarkdown: string
}
