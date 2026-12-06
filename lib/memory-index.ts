import { createHash } from "node:crypto"

export interface MemoryDocInput {
  fileName: string
  content: string
}

export interface MemoryL0Entry {
  fileName: string
  title: string
  sections: string[]
  sectionCount: number
  isPlaceholder: boolean
  l0Summary: string
  byteLength: number
  contentSha256: string
}

export interface ContractRouteDefinition {
  id: "task-context" | "stage-errors" | "bounded-query"
  path: string
  l0Summary: string
  triggers: readonly string[]
}

export interface ContractRouteMatch {
  id: ContractRouteDefinition["id"]
  path: string
  l0Summary: string
  matchedTriggers: string[]
}

const CONTRACT_ROUTES: readonly ContractRouteDefinition[] = [
  {
    id: "task-context",
    path: "docs/contracts/task-context.md",
    l0Summary: "多项目派单与跨会话执行时显式注入无状态 DCOS_TASK_CONTEXT 四字段快照，禁用全局默认项目。",
    triggers: ["多项目派单", "并发", "跨会话", "dcos_task_context", "workspacepath", "projectid", "派单"],
  },
  {
    id: "stage-errors",
    path: "docs/contracts/stage-errors.md",
    l0Summary: "鉴权、上下文、写入闸门或交审失败按 auth -> context -> write-gate -> review 四段显式终止，零自动重试。",
    triggers: ["鉴权", "写入闸门", "rule-write-001", "交审", "外部桥接", "stageerror", "失败"],
  },
  {
    id: "bounded-query",
    path: "docs/contracts/bounded-query.md",
    l0Summary: "统计看板与日志查询严格区分单页 list 与有界分片 scan，并强制标注官方实盘与派生估算双口径。",
    triggers: ["统计", "看板", "日志", "有界", "双口径", "bounded-query", "list", "scan", "经营分析"],
  },
]

const PLACEHOLDER_BOILERPLATE_RE = /^(?:仅中书令（人类）批准后可写入。Agent 只读。|[-*_]{3,})$/

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/)
  const kept: string[] = []
  let inFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence) kept.push(line)
  }
  return kept.join("\n")
}

function fileStem(fileName: string): string {
  return fileName.replace(/\.md$/i, "").trim() || fileName
}

function truncateText(value: string, maxChars = 120): string {
  const normalized = value.replace(/\s+/g, " ").trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars - 1)}…`
}

export function extractMemoryL0Entry(doc: MemoryDocInput): MemoryL0Entry {
  const stripped = stripFencedCodeBlocks(doc.content)
  const lines = stripped.split(/\r?\n/)

  let title = fileStem(doc.fileName)
  let foundH1 = false
  const sections: string[] = []
  const meaningfulBodyLines: string[] = []

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (!foundH1 && /^#\s+(.+)$/.test(line)) {
      title = line.replace(/^#\s+/, "").trim()
      foundH1 = true
      continue
    }
    if (/^##\s+(.+)$/.test(line)) {
      sections.push(line.replace(/^##\s+/, "").trim())
      continue
    }
    if (!PLACEHOLDER_BOILERPLATE_RE.test(line)) {
      meaningfulBodyLines.push(line)
    }
  }

  const isPlaceholder = sections.length === 0 && meaningfulBodyLines.length === 0
  const l0Summary = isPlaceholder
    ? "空占位文件（暂无已批准条目，无需展开 L2）"
    : sections.length > 0
      ? truncateText(`章节：${sections.join(" / ")}`)
      : truncateText(meaningfulBodyLines.join(" "))

  const contentSha256 = createHash("sha256").update(doc.content, "utf8").digest("hex")
  const byteLength = Buffer.byteLength(doc.content, "utf8")

  return {
    fileName: doc.fileName,
    title,
    sections,
    sectionCount: sections.length,
    isPlaceholder,
    l0Summary,
    byteLength,
    contentSha256,
  }
}

export function renderApprovedMemoryL0Index(
  entries: readonly MemoryL0Entry[],
  options?: { generatedAt?: string; sourceDir?: string },
): string {
  const sorted = [...entries].toSorted((a, b) => a.fileName.localeCompare(b.fileName, "zh-CN"))
  const activeCount = sorted.filter((entry) => !entry.isPlaceholder).length
  const placeholderCount = sorted.length - activeCount
  const generatedAt = options?.generatedAt ?? new Date().toISOString()

  const lines = [
    "# 跨项目永久记忆库 L0 渐进索引（只读草案）",
    "",
    "> **权限边界**：`memory/approved/` 对 Agent 严格只读。本索引仅用于 L0/L1 快速路由，严禁由 Agent 直接写入 `memory/approved/`。",
    "",
    `- **生成时间**：${generatedAt}`,
    ...(options?.sourceDir ? [`- **扫描目录**：\`${options.sourceDir}\``] : []),
    `- **文档统计**：共 ${sorted.length} 份（有效规则 ${activeCount} 份 · 空占位可跳过 ${placeholderCount} 份）`,
    "",
    "| 文件 | 标题 | 状态 | 章节数 | L0 摘要 | 内容指纹 |",
    "| :--- | :--- | :--- | ---: | :--- | :--- |",
    ...sorted.map((entry) => {
      const status = entry.isPlaceholder ? "空占位（跳过 L2）" : "有效（按需读 L2）"
      const escapedSummary = entry.l0Summary.replace(/\|/g, "\\|")
      return `| \`${entry.fileName}\` | ${entry.title} | ${status} | ${entry.sectionCount} | ${escapedSummary} | \`${entry.contentSha256.slice(0, 12)}\` |`
    }),
  ]

  return `${lines.join("\n")}\n`
}

export function routeContractsByTrigger(query: {
  keywords?: readonly string[]
  text?: string
}): ContractRouteMatch[] {
  const haystack = [query.text ?? "", ...(query.keywords ?? [])]
    .join(" ")
    .toLowerCase()
    .trim()

  if (!haystack) return []

  const matches: ContractRouteMatch[] = []
  for (const route of CONTRACT_ROUTES) {
    const matchedTriggers = route.triggers.filter((trigger) => haystack.includes(trigger.toLowerCase()))
    if (matchedTriggers.length > 0) {
      matches.push({
        id: route.id,
        path: route.path,
        l0Summary: route.l0Summary,
        matchedTriggers,
      })
    }
  }
  return matches
}
