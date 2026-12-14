import type { AgentHarnessMode } from "@/lib/agent-hub-config"
import { parseDcosTaskContext } from "@/lib/agent-native-contract"
import { buildThinContextIndex, formatThinContextIndexMarkdown } from "@/lib/context-index"
import type { ReworkMeterReading } from "@/lib/review/rework-meter"
import type { CourtBoardItem, CourtBoardProject } from "@/lib/types"

export type DispatchTier = "quick_fix" | "standard_ticket"

export const DISPATCH_TIER_OPTIONS: ReadonlyArray<{
  value: DispatchTier
  label: string
  hint: string
}> = [
  {
    value: "quick_fix",
    label: "小修快道",
    hint: "明确单点修改：先读代码 → 最小改动 → 实跑检查 → 本地提交待审。",
  },
  {
    value: "standard_ticket",
    label: "标准工单",
    hint: "中等或跨模块改动：先确认方案与允许路径（Plan Gate）→ 实现验证 → 本地提交待审。",
  },
]

const PROJECT_MAP: Record<string, CourtBoardProject> = {
  douchain: "BeanLink",
  "digital-court-os": "DCOS",
  beanlink: "BeanRecruit",
}

export function resolveCourtBoardProject(projectId: string): CourtBoardProject | undefined {
  return PROJECT_MAP[projectId.trim().toLowerCase()]
}

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

export function buildDispatchTaskId(now: Date = new Date(), suffix?: string): string {
  const stamp = [
    now.getUTCFullYear(),
    pad2(now.getUTCMonth() + 1),
    pad2(now.getUTCDate()),
  ].join("")
  const time = [pad2(now.getUTCHours()), pad2(now.getUTCMinutes()), pad2(now.getUTCSeconds())].join("")
  const token = (suffix?.trim() || Math.random().toString(36).slice(2, 6)).toUpperCase().replace(/[^A-Z0-9]/g, "0").slice(0, 4) || "0000"
  return `INTENT-${stamp}-${time}-${token}`
}

function singleLineTitle(raw: string, maxChars = 60): string {
  const normalized = raw.replace(/\s+/g, " ").trim()
  if (!normalized) return "本地意图派发任务"
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, maxChars - 1)}…`
}

function normalizeContractProjectId(projectId: string): string {
  const cleaned = projectId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(cleaned) ? cleaned : "local-project"
}

function getTierMeta(tier: DispatchTier) {
  return DISPATCH_TIER_OPTIONS.find((item) => item.value === tier) ?? DISPATCH_TIER_OPTIONS[0]
}

export interface BuildLocalDispatchInput {
  taskId?: string
  projectId: string
  projectName: string
  workspacePath: string
  intentText: string
  tier: DispatchTier
  allowedPaths?: string
  summaryZh?: string
  sourceRunId?: string
  nowIso?: string
  harnessMode?: AgentHarnessMode
  meter?: ReworkMeterReading
  boardFile?: string
}

export function buildLocalDispatchBoardItem(input: BuildLocalDispatchInput): CourtBoardItem {
  const nowIso = input.nowIso ?? new Date().toISOString()
  const id = input.taskId?.trim() || buildDispatchTaskId(new Date(nowIso))
  const tierMeta = getTierMeta(input.tier)
  const mappedProject = resolveCourtBoardProject(input.projectId)
  const trimmedAllowed = input.allowedPaths?.trim()
  const trimmedRunId = input.sourceRunId?.trim()
  const trimmedSummary = input.summaryZh?.trim()

  const bodyLines = [
    `- **分流级别**：${tierMeta.label}（\`${input.tier}\`）`,
    `- **目标项目**：${input.projectName}（\`${input.projectId}\`）`,
    `- **物理工作区**：\`${input.workspacePath || "(未登记物理路径)"}\``,
    trimmedAllowed ? `- **允许改动路径（Scope）**：\`${trimmedAllowed}\`` : null,
    trimmedRunId ? `- **来源草稿 RunId**：\`${trimmedRunId}\`` : null,
    "",
    "### 原始意图",
    input.intentText.trim(),
    trimmedSummary ? `\n### 规整摘要\n${trimmedSummary}` : null,
    "",
    "### 完成权分离与验收（RULE-DONE-001）",
    "- 完成后仅将状态置为 `review_pending`，并附真实 `typecheck / lint / test / build` 结果与 `git log -1 --format=\"%h %ci %s\"`；不得自行置为 `done`。",
  ].filter((line): line is string => line !== null)

  const item: CourtBoardItem = {
    id,
    threadId: `intent-${id.toLowerCase()}`,
    fromOfficialId: "secretariat",
    toOfficialId: "works",
    type: "task",
    ...(mappedProject ? { project: mappedProject } : {}),
    projectId: input.projectId,
    status: "open",
    title: singleLineTitle(trimmedSummary || input.intentText),
    body: bodyLines.join("\n"),
    nextAction:
      input.tier === "standard_ticket"
        ? "先确认实现方案与允许改动路径（Plan Gate），再由本地 Agent 实现并提交 review_pending。"
        : "由本地 Agent 按最小改动实现、实跑验证并提交 review_pending。",
    createdAt: nowIso,
    updatedAt: nowIso,
    comments: [],
  }

  return item
}

export function buildLocalDispatchPromptPack(
  input: Omit<BuildLocalDispatchInput, "sourceRunId" | "nowIso">,
): { text: string; contextJson: string } {
  const tierMeta = getTierMeta(input.tier)
  const safeProjectId = normalizeContractProjectId(input.projectId)
  const workspacePath = input.workspacePath.trim() || "(请补充本地项目绝对路径)"
  const parsedContext = parseDcosTaskContext({
    projectId: safeProjectId,
    workspacePath,
    actor: "codex",
    mode: "authorized_write",
  })

  const contextPayload = parsedContext.ok
    ? parsedContext.context
    : {
        projectId: safeProjectId,
        workspacePath,
        actor: "codex" as const,
        mode: "authorized_write" as const,
      }

  const contextJson = JSON.stringify(contextPayload, null, 2)
  const trimmedAllowed = input.allowedPaths?.trim()
  const trimmedSummary = input.summaryZh?.trim()

  if (input.harnessMode === "thin") {
    const allowedList = trimmedAllowed
      ? trimmedAllowed.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)
      : undefined
    const index = buildThinContextIndex({
      taskId: input.taskId?.trim() || "UNASSIGNED",
      projectId: input.projectId,
      boardFile: input.boardFile,
      allowedPaths: allowedList,
      body: trimmedSummary || input.intentText,
    })
    const thinSections = [
      `# DCOS Thin Dispatch（${tierMeta.label} / thin）`,
      "",
      `- **工单编号**：${input.taskId?.trim() || "（尚未写入议事厅）"}`,
      `- **目标项目**：${input.projectName}（\`${input.projectId}\`）`,
      `- **工作区路径**：\`${workspacePath}\``,
      "",
      "## DCOS_TASK_CONTEXT",
      "```json",
      contextJson,
      "```",
      "",
      formatThinContextIndexMarkdown(index, input.meter),
      "",
      "## 任务意图",
      trimmedSummary || input.intentText.trim(),
      "",
      "## 出入口门禁（不可违背）",
      "- `RULE-WRITE-001`：未经明确授权不改写运行态 JSON、不触发真实外部写入、不自动 `git push`。",
      "- `RULE-DONE-001`：完成后仅提交 `REVIEW_PENDING` 并附实跑检查与 `git log -1 --format=\"%h %ci %s\"`，严禁自审结案。",
    ]
    return {
      text: thinSections.join("\n"),
      contextJson,
    }
  }

  const executionProtocol =
    input.tier === "standard_ticket"
      ? [
          "1. **Plan Gate（先定方案与边界）**：先读现有代码并列出拟改文件清单与验证计划；若需超出下方允许路径，先停止并回报中书令拍板。",
          "2. **最小实现**：严禁顺手重构无关页面、数据结构或新增多余生产依赖。",
          "3. **独立验证**：执行真实 `typecheck / lint / test / build`，如实贴出命令与输出。",
          "4. **交审收尾（RULE-DONE-001）**：本地提交 `<类型>: <任务标题> [<任务编号>]`，状态仅置 `REVIEW_PENDING`，禁止自行宣布已完成或 `git push`。",
        ]
      : [
          "1. **先读后改**：定位目标文件后直接做最小必要改动，不引入多余抽象或无关修改。",
          "2. **真实验证**：运行相关单测、`typecheck` 与必要的构建检查，严禁无实跑先报完成。",
          "3. **交审收尾（RULE-DONE-001）**：本地提交 `<类型>: <任务标题> [<任务编号>]`，状态仅置 `REVIEW_PENDING`，禁止自行结案或 `git push`。",
        ]

  const sections = [
    `# DCOS 本地派活契约包（WORKFLOW）`,
    "",
    "## 任务定位",
    `- **工单编号**：${input.taskId?.trim() || "（尚未写入议事厅，可先本地试跑或点击写入议事厅）"}`,
    `- **目标项目**：${input.projectName}（\`${input.projectId}\`）`,
    `- **工作区路径**：\`${workspacePath}\``,
    `- **分流模式**：${tierMeta.label}（\`${input.tier}\`）— ${tierMeta.hint}`,
    trimmedAllowed ? `- **允许改动路径（Scope）**：\`${trimmedAllowed}\`` : "- **允许改动路径（Scope）**：未显式限定（请遵守最小改动原则）",
    "",
    "## DCOS_TASK_CONTEXT",
    "```json",
    contextJson,
    "```",
    "",
    "## 需求原文",
    input.intentText.trim(),
    ...(trimmedSummary ? ["", "## 规整摘要", trimmedSummary] : []),
    "",
    "## 执行协议",
    ...executionProtocol,
    "",
    "## 冻结安全边界（不可违背）",
    "- 不弱化显式鉴权（Cookie / `X-DCOS-API-Key` / 外部回调）。",
    "- 遵守写入默认拒绝（`RULE-WRITE-001`）：未经明确授权不改写运行态 JSON、不触发真实外部写入、不自动 `git push`。",
    "- 遵守完成权分离（`RULE-DONE-001`）：执行者只提交 `REVIEW_PENDING`，附 `git log -1 --format=\"%h %ci %s\"`。",
  ]

  return {
    text: sections.join("\n"),
    contextJson,
  }
}
