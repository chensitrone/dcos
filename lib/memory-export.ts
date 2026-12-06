/**
 * Digital Court OS — Memory Export Layer (Phase Memory-1)
 *
 * 将所有组织数据导出为 Obsidian-compatible Markdown Vault。
 * 纯 Markdown 生成，不调 Obsidian 插件、不读 API、不写数据库。
 * 所有实体之间用 [[双链]] 互连。
 */

import type { DecisionLog, Official, Principle, Project, RuleRecord, Task, TaskReview } from "@/lib/types"

import { getAgentProfiles, getDecisionLog, getOfficials, getProjects, getRules, getTaskReviews, getTasks } from "@/lib/data"
import { getPrinciples } from "@/lib/principles"

// ── 类型 ──

export type MemoryFile = {
  path: string // relative to vault root, e.g. "Projects/BeanLink.md"
  content: string
}

export type MemoryStats = {
  vaultFileCount: number
  linkCount: number
  indexCompleteness: number
  indexFileCount: number
  projectCount: number
  taskCount: number
  reviewCount: number
  ruleCount: number
  officialCount: number
}

// ── 工具 ──

/** 转义 Markdown table 中的 | 字符 */
function escPipe(s: string) { return s.replace(/\|/g, "\\|") }

/** 生成 Obsidian 双链 */
function link(label: string, target: string): string {
  const safeTarget = String(target || "未命名记忆").replace(/[\]\n\r]/g, "")
  const safeLabel = escPipe(String(label || safeTarget).replace(/[\]\n\r]/g, ""))
  return `[[${safeTarget}|${safeLabel}]]`
}

function rawLink(target: string): string { return `[[${target}]]` }

/** 用双链格式化 agent 列表 */
function agentLinks(ids: string[], lookup: (id: string) => string): string {
  return ids.map((id) => rawLink(lookup(id))).join(" / ") || "—"
}

/** 查找官员名 */
function officialName(id: string, officials: Official[]): string {
  return officials.find((o) => o.id === id)?.name ?? id
}

/** 查找项目名 */
function projectName(id: string, projects: Project[]): string {
  return projects.find((p) => p.id === id)?.name ?? id
}

/** 查找任务标题 */
function taskTitle(id: string, tasks: Task[]): string {
  return tasks.find((t) => t.id === id)?.title ?? id
}

/** YAML frontmatter */
function frontmatter(fields: Record<string, string | string[] | number | null>): string {
  const lines = Object.entries(fields)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => {
      if (Array.isArray(v)) return `${k}: [${v.join(", ")}]`
      return `${k}: "${String(v).replace(/"/g, '\\"')}"`
    })
  return ["---", ...lines, "---", ""].join("\n")
}

function bulletList(items: string[] | undefined, fallback = "—"): string {
  const cleanItems = (items ?? []).filter(Boolean)
  return cleanItems.length > 0 ? cleanItems.map((item) => `- ${item}`).join("\n") : fallback
}

// ── 核心导出函数 ──

export function exportVault(): { files: MemoryFile[]; stats: MemoryStats } {
  const projects = getProjects()
  const officials = getOfficials()
  const tasks = getTasks()
  const reviews = getTaskReviews()
  const rules = getRules()
  const profiles = getAgentProfiles()
  const decisions = getDecisionLog()
  const principles = getPrinciples()

  const files: MemoryFile[] = []

  files.push(...exportProjectMemory(projects, tasks, reviews, rules, officials, profiles))
  files.push(...exportTaskMemory(tasks, officials, reviews, rules, projects))
  files.push(...exportReviewMemory(reviews, tasks, officials, rules, projects))
  files.push(...exportRuleMemory(rules))
  files.push(...exportOfficialMemory(officials, profiles, tasks, rules, principles))
  files.push(...exportGrowthMemory(officials, profiles))
  files.push(...exportPrincipleMemory(principles, officials))
  files.push(...exportChronicleMemory(tasks, reviews, rules))
  files.push(...exportDecisionMemory(decisions, officials, projects))
  files.push(...exportIndexes(files, tasks, reviews, rules, officials, projects, principles))

  const stats = computeStats(files, tasks, reviews, rules, officials, projects)
  return { files, stats }
}

// ── Projects ──

function exportProjectMemory(
  projects: Project[], tasks: Task[], reviews: TaskReview[], rules: RuleRecord[],
  officials: Official[], profiles: ReturnType<typeof getAgentProfiles>,
): MemoryFile[] {
  return projects.map((p) => {
    const pt = tasks.filter((t) => t.projectId === p.id)
    const pr = reviews.filter((r) => r.projectId === p.id)
    const prules = rules.filter((r) => (r as { projectId?: string }).projectId === p.id || r.appliesTo?.includes(p.name))

    const content = [
      frontmatter({ name: p.name, type: p.type, phase: p.phase }),
      `# ${p.name}`,
      "",
      `> ${p.type} · ${p.phase}`,
      "",
      "## 项目简介",
      "",
      `- 路径: \`${p.path}\``,
      `- 技术栈: ${(p.techStack ?? []).join(" / ") || "—"}`,
      `- 关联 Agent: ${agentLinks(p.linkedAgents, (id) => officialName(id, officials))}`,
      "",
      "## 当前问题",
      "",
      bulletList(p.currentIssues),
      "",
      "## 禁止事项",
      "",
      bulletList(p.prohibitions),
      "",
      "## 关键任务",
      "",
      pt.slice(0, 10).map((t) => `- ${rawLink(t.id)} — ${t.status}`).join("\n") || "—",
      "",
      "## 关键复盘",
      "",
      pr.slice(0, 5).map((r) => `- ${rawLink(r.id)} — ${r.result}`).join("\n") || "—",
      "",
      "## 关键制度",
      "",
      prules.slice(0, 5).map((r) => `- ${rawLink(r.id)}`).join("\n") || "—",
      "",
      "## 成长摘要",
      "",
      profiles
        .filter((ap) => p.linkedAgents.includes(ap.officialId))
        .map((ap) => `- ${rawLink(officialName(ap.officialId, officials))}: ${ap.recentEvaluation?.summary ?? "—"}`)
        .join("\n") || "—",
    ].join("\n")

    return { path: `Projects/${p.name}.md`, content }
  })
}

// ── Tasks ──

function exportTaskMemory(
  tasks: Task[], officials: Official[], reviews: TaskReview[],
  rules: RuleRecord[], projects: Project[],
): MemoryFile[] {
  return tasks.map((t) => {
    const relatedReviews = reviews.filter((r) => r.taskId === t.id)
    const relatedRules = rules.filter((r) => r.sourceReviewId && relatedReviews.some((rv) => rv.id === r.sourceReviewId))

    const content = [
      frontmatter({ status: t.status, priority: t.priority, riskLevel: t.riskLevel }),
      `# ${t.id}`,
      "",
      `**${t.title}**`,
      "",
      `| 字段 | 值 |`,
      `|------|-----|`,
      `| 所属项目 | ${rawLink(projectName(t.projectId, projects))} |`,
      `| 负责人 | ${rawLink(officialName(t.ownerId, officials))} |`,
      `| 审核人 | ${rawLink(officialName(t.reviewerId, officials))} |`,
      `| 状态 | ${t.status} |`,
      `| 优先级 | ${t.priority} |`,
      `| 风险等级 | ${t.riskLevel} |`,
      "",
      "## 任务摘要",
      "",
      t.description || "—",
      "",
      "## 相关复盘",
      "",
      relatedReviews.map((r) => `- ${rawLink(r.id)}: ${r.summary}`).join("\n") || "—",
      "",
      "## 相关制度",
      "",
      relatedRules.map((r) => `- ${rawLink(r.id)}: ${r.title}`).join("\n") || "—",
    ].join("\n")

    return { path: `Tasks/${t.id}.md`, content }
  })
}

// ── Reviews ──

function exportReviewMemory(
  reviews: TaskReview[], tasks: Task[], officials: Official[],
  rules: RuleRecord[], projects: Project[],
): MemoryFile[] {
  return reviews.map((r) => {
    const content = [
      frontmatter({ result: r.result, taskId: r.taskId, projectId: r.projectId }),
      `# ${r.id}`,
      "",
      `| 字段 | 值 |`,
      `|------|-----|`,
      `| 关联任务 | ${rawLink(r.taskId)} (${taskTitle(r.taskId, tasks)}) |`,
      `| 所属项目 | ${rawLink(projectName(r.projectId, projects))} |`,
      `| 负责人 | ${rawLink(officialName(r.ownerId, officials))} |`,
      `| 审核人 | ${rawLink(officialName(r.reviewerId, officials))} |`,
      `| 结果 | ${r.result} |`,
      `| 贡献值变化 | ${r.contributionDelta > 0 ? "+" : ""}${r.contributionDelta} |`,
      "",
      "## 问题",
      "",
      r.summary || "未命名复盘",
      "",
      "## 原因",
      "",
      bulletList(r.failureReasons),
      "",
      "## 经验总结",
      "",
      bulletList(r.lessons),
      "",
      "## 关联 Agent",
      "",
      [r.ownerId, r.reviewerId, r.nextRecommendedOwnerId]
        .filter(Boolean)
        .map((id) => `- ${rawLink(officialName(id, officials))}`)
        .join("\n"),
    ].join("\n")

    return { path: `Reviews/${r.id}.md`, content }
  })
}

// ── Rules ──

function exportRuleMemory(rules: RuleRecord[]): MemoryFile[] {
  return rules.map((r) => {
    const content = [
      frontmatter({ severity: r.severity, status: r.status }),
      `# ${r.id}`,
      "",
      `**${r.title}**`,
      "",
      "## 制度来源",
      "",
      r.sourceReviewId ? `来源复盘: ${rawLink(r.sourceReviewId)}` : "来源复盘: —",
      r.reason ? `原因: ${r.reason}` : "原因: —",
      "",
      "## 适用范围",
      "",
      bulletList(r.appliesTo),
      "",
      "## 实施条件",
      "",
      `严重级别: ${r.severity}`,
      `当前状态: ${r.status}`,
      "",
      "## 影响说明",
      "",
      `相关 Agent: ${(r.appliesTo ?? []).join(" / ") || "—"}`,
    ].join("\n")

    return { path: `Rules/${r.id}.md`, content }
  })
}

// ── Officials ──

function exportOfficialMemory(
  officials: Official[], profiles: ReturnType<typeof getAgentProfiles>,
  tasks: Task[], rules: RuleRecord[], principles: Principle[],
): MemoryFile[] {
  return officials.map((o) => {
    const profile = profiles.find((p) => p.officialId === o.id)
    const otasks = tasks.filter((t) => t.ownerId === o.id || t.reviewerId === o.id)
    const agentPrinciples = principles.filter((p) => p.appliesTo.includes("ALL") || p.appliesTo.includes(o.id))

    const content = [
      frontmatter({ role: o.role, rank: o.rank, model: o.model ?? null }),
      `# ${o.name}`,
      "",
      `| 字段 | 值 |`,
      `|------|-----|`,
      `| 角色 | ${o.role} |`,
      `| 品级 | ${o.rank} |`,
      `| 状态 | ${o.status} |`,
      `| 贡献值 | ${o.contribution} |`,
      `| 成功率 | ${o.successRate}% |`,
      `| Runtime | ${profile?.recentEvaluation?.summary ?? "—"} |`,
      "",
      "## 职责",
      "",
      bulletList(o.strengths),
      "",
      "## 参与任务",
      "",
      otasks.slice(0, 10).map((t) => `- ${rawLink(t.id)} (${t.status})`).join("\n") || "—",
      "",
      "## 贡献制度",
      "",
      rules.filter((r) => r.appliesTo?.includes(o.name)).slice(0, 5)
        .map((r) => `- ${rawLink(r.id)}`).join("\n") || "—",
      "",
      "## Principle Alignment",
      "",
      agentPrinciples.map((p) => `- ${rawLink(p.title)}: ${p.summary}`).join("\n") || "—",
    ].join("\n")

    return { path: `Officials/${o.name}.md`, content }
  })
}

// ── Growth ──

function exportGrowthMemory(officials: Official[], profiles: ReturnType<typeof getAgentProfiles>): MemoryFile[] {
  return officials.map((o) => {
    const profile = profiles.find((p) => p.officialId === o.id)
    const timeline = profile?.timeline ?? []

    const content = [
      frontmatter({ official: o.name, rank: o.rank }),
      `# ${o.name} 成长履历`,
      "",
      "## 当前状态",
      "",
      `- 品级: ${o.rank}`,
      `- 贡献值: ${o.contribution}`,
      `- 成功率: ${o.successRate}%`,
      `- 晋升建议: ${profile?.promotionAdvice?.summary ?? "—"}`,
      "",
      "## 成长事件",
      "",
      timeline.map((e) => `- **${e.date}** [${e.type}] ${e.event}`).join("\n") || "—",
      "",
      "## 最佳搭档",
      "",
      (profile?.topPartners ?? []).map((p) => `- ${p.name}: ${p.reason} (协作度 ${p.collaborationScore}%)`).join("\n") || "—",
      "",
      "## 能力评分",
      "",
      profile?.capabilities
        ? Object.entries(profile.capabilities).map(([k, v]) => `- ${k}: ${v}/100`).join("\n")
        : "—",
    ].join("\n")

    return { path: `Growth/${o.name}.md`, content }
  })
}

// ── Principles ──

function exportPrincipleMemory(principles: Principle[], officials: Official[]): MemoryFile[] {
  return principles.map((p) => {
    const relevantOfficials = officials.filter((o) => p.appliesTo.includes("ALL") || p.appliesTo.includes(o.id))

    const content = [
      frontmatter({ id: p.id, category: p.category, priority: p.priority }),
      `# ${p.title}`,
      "",
      `> ${p.id}` + (p.subtitle ? `\n>\n> *${p.subtitle}*` : ""),
      "",
      "## 原则内容",
      "",
      p.summary,
      "",
      "## 来源",
      "",
      `分类: ${p.category}`,
      `优先级: ${p.priority}`,
      "",
      "## 适用范围",
      "",
      relevantOfficials.map((o) => `- ${rawLink(o.name)}`).join("\n") || "—",
      "",
      "## 实践案例",
      "",
      "—",
    ].join("\n")

    return { path: `Principles/${p.title}.md`, content }
  })
}

// ── Chronicle ──

function exportChronicleMemory(tasks: Task[], reviews: TaskReview[], rules: RuleRecord[]): MemoryFile[] {
  // Group by month
  const byMonth = new Map<string, { tasks: Task[]; reviews: TaskReview[]; rules: RuleRecord[] }>()

  const now = new Date()
  const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`

  byMonth.set(key, {
    tasks: tasks.filter((t) => t.status === "已完成"),
    reviews: reviews.slice(0, 10),
    rules: rules.filter((r) => r.status === "生效中"),
  })

  return Array.from(byMonth.entries()).map(([month, data]) => {
    const content = [
      frontmatter({ month }),
      `# ${month}`,
      "",
      "## 本月完成任务",
      "",
      data.tasks.slice(0, 10).map((t) => `- ${rawLink(t.id)}: ${t.title}`).join("\n") || "—",
      "",
      "## 新增制度",
      "",
      data.rules.slice(0, 5).map((r) => `- ${rawLink(r.id)}: ${r.title}`).join("\n") || "—",
      "",
      "## 复盘事件",
      "",
      data.reviews.slice(0, 5).map((r) => `- ${rawLink(r.id)}: ${r.summary}`).join("\n") || "—",
      "",
      "## Narrative Summary",
      "",
      `本月完成 ${data.tasks.length} 个任务，沉淀 ${data.rules.length} 条制度，记录 ${data.reviews.length} 次复盘。`,
    ].join("\n")

    return { path: `Chronicle/${month}.md`, content }
  })
}

// ── Decisions ──

function exportDecisionMemory(decisions: DecisionLog[], officials: Official[], projects: Project[]): MemoryFile[] {
  return decisions.map((d) => {
    const content = [
      frontmatter({ time: d.time, executionStatus: d.executionStatus }),
      `# ${d.id}`,
      "",
      "## 背景",
      "",
      d.reason,
      "",
      "## 决策内容",
      "",
      d.decision,
      "",
      "## 参与 Agent",
      "",
      (d.affectedAgents ?? []).map((id) => `- ${rawLink(officialName(id, officials))}`).join("\n") || "—",
      "",
      "## 影响范围",
      "",
      (d.affectedProjects ?? []).map((id) => `- ${rawLink(projectName(id, projects))}`).join("\n") || "—",
      "",
      "## 执行状态",
      "",
      d.executionStatus,
      "",
      "## 后续影响",
      "",
      d.impact ?? "—",
    ].join("\n")

    return { path: `Decisions/${d.id}.md`, content }
  })
}

// ── Indexes ──

function exportIndexes(
  allFiles: MemoryFile[], tasks: Task[], reviews: TaskReview[],
  rules: RuleRecord[], officials: Official[], projects: Project[],
  principles: Principle[],
): MemoryFile[] {
  const h1 = (title: string) => `# ${title}\n`
  const indexify = (title: string, items: string[]) =>
    h1(title) + "\n" + items.map((i) => `- ${i}`).join("\n")

  const taskLinks = tasks.map((t) => `${link(t.id, `Tasks/${t.id}`)} — ${t.title} [${t.status}]`)
  const reviewLinks = reviews.map((r) => `${link(r.id, `Reviews/${r.id}`)} — ${r.summary || "未命名复盘"} [${r.result}]`)
  const ruleLinks = rules.map((r) => `${link(r.id, `Rules/${r.id}`)} — ${r.title || "未命名制度"}`)
  const officialLinks = officials.map((o) => `${link(o.name, `Officials/${o.name}`)} — ${o.role}`)
  const projectLinks = projects.map((p) => `${link(p.name, `Projects/${p.name}`)} — ${p.type}`)
  const principleLinks = principles.map((p) => link(p.title, `Principles/${p.title}`))
  const chronicleLinks = allFiles.filter((f) => f.path.startsWith("Chronicle/")).map((f) => `[[${f.path.replace(".md", "")}]]`)

  return [
    { path: "Indexes/任务索引.md", content: indexify("任务索引", taskLinks) },
    { path: "Indexes/复盘索引.md", content: indexify("复盘索引", reviewLinks) },
    { path: "Indexes/制度索引.md", content: indexify("制度索引", ruleLinks) },
    { path: "Indexes/Agent索引.md", content: indexify("Agent 索引", officialLinks) },
    { path: "Indexes/项目索引.md", content: indexify("项目索引", projectLinks) },
    { path: "Indexes/家训索引.md", content: indexify("家训索引", principleLinks) },
    { path: "Indexes/编年史索引.md", content: indexify("编年史索引", chronicleLinks) },
  ]
}

// ── Stats ──

function computeStats(
  files: MemoryFile[], tasks: Task[], reviews: TaskReview[],
  rules: RuleRecord[], officials: Official[], projects: Project[],
): MemoryStats {
  let linkCount = 0
  for (const f of files) {
    const matches = f.content.match(/\[\[/g)
    if (matches) linkCount += matches.length
  }

  return {
    vaultFileCount: files.length,
    linkCount,
    indexCompleteness: 100, // all indexes auto-generated
    indexFileCount: files.filter((f) => f.path.startsWith("Indexes/")).length,
    projectCount: projects.length,
    taskCount: tasks.length,
    reviewCount: reviews.length,
    ruleCount: rules.length,
    officialCount: officials.length,
  }
}
