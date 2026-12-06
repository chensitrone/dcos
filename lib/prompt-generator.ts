import type { AgentRuntime, FinalReviewDiffInput, Project, PromptPack, RuleRecord, Task, TaskRecommendation, TaskReview } from "@/lib/types"
import { isHighRiskTask } from "@/lib/agent-runner"
import { buildFinalReviewPrompt } from "@/lib/final-review-prompt"
import { getRelevantPrinciples } from "@/lib/principles"
import { isReviewerRuntime } from "@/lib/review/reviewer-runtime"

type PromptGeneratorInput = {
  task: Task
  project: Project
  runtime: AgentRuntime
  rules: RuleRecord[]
  reviews: TaskReview[]
  routingResult: TaskRecommendation
  ownerName: string
  reviewerName: string
  growthContext?: string[]
  finalReviewDiff?: FinalReviewDiffInput
  reportedModifiedFiles?: string[]
  workSummary?: string
}

function safeArray<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : []
}

function section(title: string, lines: string[]) {
  const content = lines.filter((line) => line.trim().length > 0)
  return [`## ${title}`, ...(content.length > 0 ? content : ["暂无可用上下文。"])].join("\n")
}

function relatedRules(task: Task, rules: RuleRecord[]) {
  const text = `${task.title} ${task.description} ${task.projectId}`
  const matched = rules.filter((rule) => {
    const haystack = `${rule.id} ${rule.title} ${rule.reason} ${safeArray(rule.appliesTo).join(" ")}`
    return haystack.includes(task.projectId) || ["认证", "权限", "数据库", "重构", "页面", "UI", "发布", "表单", "验收"].some((keyword) => text.includes(keyword) && haystack.includes(keyword))
  })
  return (matched.length > 0 ? matched : rules.slice(0, 3)).slice(0, 5)
}

function relatedReviews(task: Task, reviews: TaskReview[]) {
  const text = `${task.title} ${task.description} ${task.projectId}`
  const matched = reviews.filter((review) => {
    const haystack = `${review.id} ${review.taskId} ${review.projectId} ${review.summary} ${safeArray(review.lessons).join(" ")} ${safeArray(review.failureReasons).join(" ")}`
    return review.projectId === task.projectId || ["认证", "权限", "移动端", "页面", "UI", "发布", "表单", "验收"].some((keyword) => text.includes(keyword) && haystack.includes(keyword))
  })
  return matched.slice(0, 4)
}

function taskBindingContext(task: Task, project: Project): string[] {
  if (!task.id.trim() || !project.id.trim()) return []
  return [
    "DCOS_TASK_CONTEXT_V1",
    `taskId: ${task.id}`,
    `projectId: ${project.id}`,
    "",
    "交审绑定规则：",
    "- 只有完成提交、必需检查通过、受审文件干净后，才可在最终回复中输出精确 READY 标记：DCOS_HANDOFF_READY_V1 taskId=<taskId> headCommit=<40位完整hash>",
    "- 阻塞、提问、等待用户输入或尚未提交时，禁止输出 READY。",
  ]
}

function runtimeOpening(runtime: AgentRuntime, ownerName: string) {
  if (isReviewerRuntime(runtime)) {
    return [
      `你现在是 Digital Court OS 中的【${ownerName}】。`,
      `当前 reviewer runtime 是 ${runtime.runtimeName} / ${runtime.model}。`,
      "你只负责只读终审、风险判断和通过条件，不修改代码。",
      "只根据锁定的 Git 证据和机器验证结果下结论。",
    ]
  }

  switch (runtime.runtimeName) {
    case "Codex":
      return [
        `你现在是 Digital Court OS 中的【${ownerName}】。`,
        "你的运行工具是 Codex。",
        "你只负责代码实现、Bug 修复、页面优化和小范围重构。",
        "不要擅自扩大任务范围。",
        "不要修改与任务无关的代码。",
        "如果任务涉及认证、权限、数据库、支付、消息系统或大规模重构，请先停止并提示需要御史台终审。",
      ]
    case "Hermes":
      return [
        `你现在是 Digital Court OS 中的【${ownerName}】。`,
        "你的运行工作台是 Hermes。",
        `底层模型是 ${runtime.model}。`,
        "你不负责写代码。",
        "你只负责分析、审查、拆解、总结和提出建议。",
        "请基于任务、项目背景、已有制度和复盘，输出结构化分析。",
      ]
    case "Reasonix":
      return [
        `你现在是 Digital Court OS 中的【${ownerName}】。`,
        "你的运行工作台是 Reasonix。",
        `底层模型是 ${runtime.model}。`,
        "你不负责写代码。",
        "你负责战略判断、路线规划、风险判断、阶段目标和优先级安排。",
      ]
    case "Claude Code":
      return [
        `你现在是 Digital Court OS 中的【${ownerName}】。`,
        "你的运行工具是 Claude Code。",
        `底层模型是 ${runtime.model}。`,
        "你是高成本终审 Agent。",
        "只有在涉及认证、权限、数据库、支付、消息系统、大规模重构、上线前检查时才应调用。",
        "你不负责日常小修小改。",
        "你负责发现高风险问题、判断是否允许通过、给出修复条件。",
      ]
    case "Human":
      return [
        `你现在是 Digital Court OS 中的【${ownerName}】。`,
        "你是人工协调者。",
        "你负责判断任务是否应该派发、派给谁、是否需要高成本终审，以及任务是否需要拆分。",
      ]
    default:
      return [`你现在是 Digital Court OS 中的【${ownerName}】。`, "请根据运行时配置完成本次任务判断。"]
  }
}

function outputFormat(runtime: AgentRuntime) {
  if (isReviewerRuntime(runtime)) {
    return ["严格 JSON verdict", "具体证据", "分级风险", "必须修复项", "建议项"]
  }

  switch (runtime.runtimeName) {
    case "Codex":
      return ["修改文件列表", "修改原因", "验证结果", "风险点", "是否需要御史台复审"]
    case "Hermes":
      return ["当前问题判断", "用户视角分析", "关键风险", "优先级排序", "最小改造建议", "不建议开发的功能", "可交给工部执行的任务清单"]
    case "Reasonix":
      return ["当前阶段判断", "最大风险", "战略目标", "优先级排序", "下一步路线图", "7 天行动计划", "暂时不要做的事项", "应交给哪些官员执行"]
    case "Claude Code":
      return ["是否通过", "风险等级", "发现的问题", "必须修复项", "建议修复项", "是否需要回退", "通过条件", "是否需要新增制度"]
    case "Human":
      return ["是否允许派发", "推荐负责人", "推荐审核人", "是否需要高成本御史终审", "是否需要先做辅助分析", "是否需要拆分任务", "派发理由"]
    default:
      return ["结论", "依据", "下一步"]
  }
}

export function generatePromptPack(input: PromptGeneratorInput): PromptPack {
  const relatedRuleRecords = relatedRules(input.task, input.rules)
  const relatedReviewRecords = relatedReviews(input.task, input.reviews)
  const generatedAt = new Date().toISOString()
  const id = `PROMPT-${input.task.id}-${input.runtime.officialId}-${Date.now()}`

  if (isReviewerRuntime(input.runtime) && isHighRiskTask(input.task)) {
    const prompt = buildFinalReviewPrompt({
      taskId: input.task.id,
      projectId: input.project.id,
      projectName: input.project.name,
      title: input.task.title,
      description: input.task.description,
      modifiedFiles: input.reportedModifiedFiles ?? [],
      reportedModifiedFiles: input.reportedModifiedFiles ?? [],
      diffSummary: input.finalReviewDiff?.diffStat,
      workSummary: input.workSummary,
      riskLevel: input.task.riskLevel,
      diff: input.finalReviewDiff,
    })

    return {
      id,
      officialId: input.runtime.officialId,
      runtimeName: input.runtime.runtimeName,
      provider: input.runtime.provider,
      model: input.runtime.model,
      executionType: input.runtime.executionType,
      prompt,
      taskId: input.task.id,
      generatedAt,
      finalReviewDiffIncluded: Boolean(input.finalReviewDiff),
      finalReviewDiffTruncated: Boolean(input.finalReviewDiff?.truncated),
      finalReviewChangedFileCount: input.finalReviewDiff?.changedFiles.length ?? 0,
      finalReviewDiffStat: input.finalReviewDiff?.diffStat,
    }
  }

  // ── 自动推导相关家训 ──
  const principles = getRelevantPrinciples({
    riskLevel: input.task.riskLevel,
    priority: input.task.priority,
    title: input.task.title,
    description: input.task.description ?? "",
    projectId: input.task.projectId,
  })

  const prompt = [
    ...runtimeOpening(input.runtime, input.ownerName),
    "",
    section("项目背景", [
      `项目名称：${input.project.name}`,
      `项目路径：${input.project.path}`,
      `项目类型：${input.project.type}`,
      `当前阶段：${input.project.phase}`,
      `技术栈：${safeArray(input.project.techStack).join(" / ") || "未记录"}`,
      `当前问题：${safeArray(input.project.currentIssues).join("；") || "未记录"}`,
      `禁止事项：${safeArray(input.project.prohibitions).join("；") || "未记录"}`,
    ]),
    section("任务内容", [
      `任务编号：${input.task.id}`,
      `任务标题：${input.task.title}`,
      `任务描述：${input.task.description || "未记录"}`,
      `优先级：${input.task.priority}`,
      `风险等级：${input.task.riskLevel}`,
      `负责人：${input.ownerName}`,
      `审核人：${input.reviewerName}`,
      `任务状态：${input.task.status}`,
    ]),
    ...(input.runtime.runtimeName === "Codex"
      ? [section("DCOS 任务交审绑定", taskBindingContext(input.task, input.project))]
      : []),
    section("Agent Runtime", [
      `runtimeName：${input.runtime.runtimeName}`,
      `provider：${input.runtime.provider}`,
      `model：${input.runtime.model}`,
      `interface：${input.runtime.interface}`,
      `executionType：${input.runtime.executionType}`,
      `costLevel：${input.runtime.costLevel}`,
      `usageNote：${input.runtime.usageNote ?? "未记录"}`,
    ]),
    section(
      "相关制度",
      relatedRuleRecords.map((rule) => `${rule.id}｜${rule.title}｜${rule.reason}`),
    ),
    section(
      "相关复盘",
      relatedReviewRecords.map((review) => `${review.id}｜${review.summary}｜经验：${safeArray(review.lessons).join("；") || "暂无"}`),
    ),
    section("路由依据", [
      `推荐原因：${input.routingResult.reason}`,
      `命中关键词：${input.routingResult.matchedKeywords.join(" / ") || "无"}`,
      `命中规则：${input.routingResult.matchedRules.join(" / ") || "无"}`,
      `Runtime：${input.routingResult.runtimeReason ?? input.runtime.runtimeName}`,
    ]),
    section("成本提醒", [
      input.runtime.costLevel === "high" ? "这是高成本 Agent。只有高风险终审、架构审查、权限/数据库/上线前检查才应使用。" : "这是普通成本或低成本配置，仍然只生成 Prompt，不自动执行。",
    ]),
    section("验收标准", [
      "输出必须能被 Digital Court OS 记录为任务执行依据。",
      "如果发现任务边界不清，先提出需要澄清的问题。",
      "如果发现需要高风险终审，明确说明应交给御史台。",
      "不要调用外部 API，不要假设已经执行真实 Agent。",
    ]),
    section("输出格式", outputFormat(input.runtime).map((item, index) => `${index + 1}. ${item}`)),
    section("组织成长上下文", input.growthContext ?? []),
    section(
      "组织原则 | Digital Court 家训",
      principles.length > 0
        ? principles.map((p) => `${p.id}｜${p.title}｜${p.summary}`)
        : ["本次任务未匹配特定家训。始终遵循 Digital Court 总纲。"],
    ),
  ].join("\n\n")

  return {
    id,
    officialId: input.runtime.officialId,
    runtimeName: input.runtime.runtimeName,
    provider: input.runtime.provider,
    model: input.runtime.model,
    executionType: input.runtime.executionType,
    prompt,
    taskId: input.task.id,
    generatedAt,
  }
}
