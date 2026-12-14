import { formatReworkMeterLine, type ReworkMeterReading } from "@/lib/review/rework-meter"

export type BridgeContextMode = "thin" | "full"

export const DEFAULT_RULES_FILES: readonly string[] = [
  "AGENTS.md",
  "docs/contracts/task-context.md",
]

export interface ThinContextIndex {
  schemaVersion: 1
  taskId: string
  projectId: string
  boardFile: string
  taskLocator: string
  rulesFiles: string[]
  memoryInboxDir: string
  allowedPaths?: string[]
  commentsCount?: number
  summaryExcerpt?: string
}

const MAX_EXCERPT_CHARS = 160

export function extractSummaryExcerpt(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const firstNonEmpty = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstNonEmpty) return undefined
  return firstNonEmpty.length <= MAX_EXCERPT_CHARS
    ? firstNonEmpty
    : `${firstNonEmpty.slice(0, MAX_EXCERPT_CHARS - 1)}…`
}

export function buildThinContextIndex(input: {
  taskId: string
  projectId: string
  boardFile?: string
  memoryInboxDir?: string
  rulesFiles?: readonly string[]
  allowedPaths?: readonly string[]
  commentsCount?: number
  body?: string | null
}): ThinContextIndex {
  const boardFile = input.boardFile?.trim() || "data/court_board.json"
  const memoryInboxDir = input.memoryInboxDir?.trim() || "memory/inbox"
  const rulesFiles =
    input.rulesFiles && input.rulesFiles.length > 0
      ? [...input.rulesFiles]
      : [...DEFAULT_RULES_FILES]
  const allowedPaths = input.allowedPaths
    ?.map((p) => p.trim())
    .filter((p) => p.length > 0)
  const summaryExcerpt = extractSummaryExcerpt(input.body)

  return {
    schemaVersion: 1,
    taskId: input.taskId,
    projectId: input.projectId,
    boardFile,
    taskLocator: `${boardFile}#id=${input.taskId}`,
    rulesFiles,
    memoryInboxDir,
    ...(allowedPaths && allowedPaths.length > 0 ? { allowedPaths } : {}),
    ...(typeof input.commentsCount === "number" ? { commentsCount: input.commentsCount } : {}),
    ...(summaryExcerpt ? { summaryExcerpt } : {}),
  }
}

export function formatThinContextIndexMarkdown(
  index: ThinContextIndex,
  meter?: ReworkMeterReading,
): string {
  const lines = [
    "## 文件化上下文索引（Thin Context — 按需读取）",
    `- 工单定位：\`${index.taskLocator}\`${typeof index.commentsCount === "number" ? `（历史评论 ${index.commentsCount} 条，按需读取）` : ""}`,
    `- 红线规则：${index.rulesFiles.map((f) => `\`${f}\``).join("、")}`,
    `- 记忆草稿目录：\`${index.memoryInboxDir}\`（仅允许写入 inbox，严禁直写 approved）`,
  ]
  if (index.allowedPaths && index.allowedPaths.length > 0) {
    lines.push(`- 允许改动路径（Scope）：${index.allowedPaths.map((p) => `\`${p}\``).join("、")}`)
  }
  if (meter) {
    lines.push(`- 预算与返工遥测：${formatReworkMeterLine(meter)}`)
  }
  return lines.join("\n")
}
