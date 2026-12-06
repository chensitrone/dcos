#!/usr/bin/env node

/**
 * Read-only by default: scans Obsidian `memory/approved/*.md` and emits a
 * compact L0 progressive-disclosure index to stdout.
 *
 * When `--write-inbox` is explicitly passed, writes a NEW proposal file into
 * `memory/inbox/` using `flag: "wx"` and never modifies `memory/approved/`.
 */
import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

const DEFAULT_APPROVED_DIR = "C:\\Users\\chens\\Documents\\wiki-obsidian\\memory\\approved"
const TIME_ZONE = "Asia/Shanghai"
const PLACEHOLDER_BOILERPLATE_RE = /^(?:仅中书令（人类）批准后可写入。Agent 只读。|[-*_]{3,})$/

function usage() {
  console.log(`用法:
  node scripts/generate-memory-index.mjs [选项]

选项:
  --approved-dir <绝对路径>   默认: ${DEFAULT_APPROVED_DIR}
  --inbox-dir <绝对路径>      默认: <approved-dir> 同级 inbox 目录
  --write-inbox               显式写入提案到 memory/inbox/（默认仅只读输出到终端）
  --help, -h                  显示帮助

安全边界: 本脚本绝不修改或写入 memory/approved/。`)
}

function parseArgs(argv) {
  const options = {
    approvedDir: process.env.OBSIDIAN_APPROVED_DIR || DEFAULT_APPROVED_DIR,
    inboxDir: process.env.OBSIDIAN_INBOX_DIR || "",
    writeInbox: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      options.help = true
      return options
    }
    if (arg === "--write-inbox") {
      options.writeInbox = true
      continue
    }
    const next = argv[i + 1]
    if (!next || next.startsWith("--")) {
      throw new Error(`参数 ${arg} 缺少值`)
    }
    i += 1
    if (arg === "--approved-dir") options.approvedDir = next
    else if (arg === "--inbox-dir") options.inboxDir = next
    else throw new Error(`未知参数: ${arg}`)
  }
  if (!options.inboxDir) {
    options.inboxDir = path.resolve(options.approvedDir, "..", "inbox")
  }
  return options
}

function stripFencedCodeBlocks(markdown) {
  const kept = []
  let inFence = false
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence) kept.push(line)
  }
  return kept.join("\n")
}

function truncateText(value, maxChars = 120) {
  const normalized = value.replace(/\s+/g, " ").trim()
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, maxChars - 1)}…`
}

function extractEntry(fileName, content) {
  const lines = stripFencedCodeBlocks(content).split(/\r?\n/)
  let title = fileName.replace(/\.md$/i, "").trim() || fileName
  let foundH1 = false
  const sections = []
  const bodyLines = []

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
      bodyLines.push(line)
    }
  }

  const isPlaceholder = sections.length === 0 && bodyLines.length === 0
  const l0Summary = isPlaceholder
    ? "空占位文件（暂无已批准条目，无需展开 L2）"
    : sections.length > 0
      ? truncateText(`章节：${sections.join(" / ")}`)
      : truncateText(bodyLines.join(" "))

  const contentSha256 = createHash("sha256").update(content, "utf8").digest("hex")
  return { fileName, title, sections, sectionCount: sections.length, isPlaceholder, l0Summary, contentSha256 }
}

function renderIndexMarkdown(entries, approvedDir) {
  const sorted = [...entries].toSorted((a, b) => a.fileName.localeCompare(b.fileName, "zh-CN"))
  const activeCount = sorted.filter((entry) => !entry.isPlaceholder).length
  const placeholderCount = sorted.length - activeCount
  const generatedAt = new Date().toISOString()

  return [
    "# 跨项目永久记忆库 L0 渐进索引（只读草案）",
    "",
    "> **权限边界**：`memory/approved/` 对 Agent 严格只读。本索引仅用于 L0/L1 快速路由，严禁由 Agent 直接写入 `memory/approved/`。",
    "",
    `- **生成时间**：${generatedAt}`,
    `- **扫描目录**：\`${approvedDir}\``,
    `- **文档统计**：共 ${sorted.length} 份（有效规则 ${activeCount} 份 · 空占位可跳过 ${placeholderCount} 份）`,
    "",
    "| 文件 | 标题 | 状态 | 章节数 | L0 摘要 | 内容指纹 |",
    "| :--- | :--- | :--- | ---: | :--- | :--- |",
    ...sorted.map((entry) => {
      const status = entry.isPlaceholder ? "空占位（跳过 L2）" : "有效（按需读 L2）"
      const escapedSummary = entry.l0Summary.replace(/\|/g, "\\|")
      return `| \`${entry.fileName}\` | ${entry.title} | ${status} | ${entry.sectionCount} | ${escapedSummary} | \`${entry.contentSha256.slice(0, 12)}\` |`
    }),
    "",
  ].join("\n")
}

async function writeInboxProposal(inboxDir, markdownBody) {
  await fs.mkdir(inboxDir, { recursive: true })
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date())
  const fullContent = [
    "---",
    '来源: "DCOS-UX-T8 (scripts/generate-memory-index.mjs)"',
    "复现次数: 1",
    '建议归入: "_index.md"',
    `生成日期: ${date}`,
    "---",
    "",
    markdownBody.trimEnd(),
    "",
  ].join("\n")

  for (let seq = 1; ; seq += 1) {
    const suffix = seq === 1 ? "" : `-${seq}`
    const targetPath = path.join(inboxDir, `${date}-memory-approved-l0-index${suffix}.md`)
    try {
      await fs.writeFile(targetPath, fullContent, { encoding: "utf8", flag: "wx" })
      return targetPath
    } catch (error) {
      if (error && error.code === "EEXIST") continue
      throw error
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }

  const approvedDir = path.resolve(options.approvedDir)
  const dirEntries = await fs.readdir(approvedDir, { withFileTypes: true })
  const mdFiles = dirEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "_index.md")
    .map((entry) => entry.name)
    .toSorted((a, b) => a.localeCompare(b, "zh-CN"))

  const parsedEntries = []
  for (const fileName of mdFiles) {
    const content = await fs.readFile(path.join(approvedDir, fileName), "utf8")
    parsedEntries.push(extractEntry(fileName, content))
  }

  const indexMarkdown = renderIndexMarkdown(parsedEntries, approvedDir)
  process.stdout.write(indexMarkdown)

  if (options.writeInbox) {
    const writtenPath = await writeInboxProposal(path.resolve(options.inboxDir), indexMarkdown)
    process.stderr.write(`[memory:index] 已将 L0 索引草案写入 inbox: ${writtenPath}\n`)
  }
}

main().catch((error) => {
  console.error(`[memory:index] 执行失败: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
