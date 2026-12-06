#!/usr/bin/env node

/**
 * Manual-only nightly review for the shared Obsidian memory vault.
 *
 * Writes are deliberately limited to NEW files in memory/inbox. This script
 * never reads for deduplication, never changes approved memories, and reports
 * its result through the existing DCOS comment API instead of touching board
 * data directly.
 */
import { promises as fs } from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

const DEFAULT_VAULT = "C:\\Users\\chens\\Documents\\wiki-obsidian"
const TIME_ZONE = "Asia/Shanghai"
const APPROVED_FILES = new Set(["规划", "偏好", "决策"])
// 数据出境白名单：仅以下项目的 git log 和 reports 文件名允许发送至 DeepSeek。
// 新增条目须中书令批准（涉及数据出境，命中 RULE-GATE-001 第④条）。
const GITLOG_PROJECT_ALLOWLIST = [
  "digital-court-os",
  "hermes-agent-typing-guard",
]
const COMMENT_BODY_MAX_LENGTH = 500
const COMMENT_BODY_SUMMARY_LENGTH = 80
const COMMENT_BODY_REDACTION_RULES = [
  { category: "密钥", pattern: /密钥|sk-[A-Za-z0-9]{16,}/i },
  { category: "token", pattern: /token/i },
  { category: "api_key", pattern: /api[_-]?key/i },
  { category: "password", pattern: /password/i },
  { category: "身份证", pattern: /身份证/ },
  { category: "手机号", pattern: /手机号|(?<!\d)\d{11}(?!\d)/ },
]

async function loadProjectEnv() {
  const envPath = path.join(process.cwd(), ".env.local")
  let source
  try {
    source = await fs.readFile(envPath, "utf8")
  } catch (error) {
    if (error && error.code === "ENOENT") return
    throw error
  }
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^(DEEPSEEK_API_KEY|DEEPSEEK_BASE_URL|DEEPSEEK_MODEL|DCOS_API_KEY|DCOS_COMMENT_API_URL)=(.*)$/)
    if (!match || process.env[match[1]]) continue
    const value = match[2].trim().replace(/^(['"])(.*)\1$/, "$2")
    if (value) process.env[match[1]] = value
  }
}

function usage() {
  console.log(`用法:
  DEEPSEEK_API_KEY=... DCOS_API_KEY=... node scripts/nightly-memory-review.mjs --task-id <议事厅任务ID>

可选参数:
  --date YYYY-MM-DD       默认：上海时区的当天
  --vault <绝对路径>       默认：${DEFAULT_VAULT}
  --workspace <绝对路径>   默认：digital-court-os 的上级目录
  --board-url <URL>        默认：http://localhost:3000/api/court-board/comment

运行前，DCOS 服务必须已启动，并以 DCOS_ALLOW_JSON_WRITE=true 配置为
允许写入 court_board 的模式。脚本绝不会写入 memory/approved/。`)
}

function parseArgs(argv) {
  const options = {
    date: new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date()),
    vault: process.env.OBSIDIAN_VAULT_PATH || DEFAULT_VAULT,
    workspace: path.resolve(process.cwd(), ".."),
    boardUrl: process.env.DCOS_COMMENT_API_URL || "http://localhost:3000/api/court-board/comment",
    taskId: process.env.DCOS_MEMORY_REVIEW_TASK_ID,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === "--help" || argument === "-h") return { help: true }
    if (!argument.startsWith("--")) throw new Error(`未知参数：${argument}`)
    const key = argument.slice(2)
    const value = argv[index + 1]
    if (!value || value.startsWith("--")) throw new Error(`参数 --${key} 缺少值`)
    index += 1
    if (key === "date") options.date = value
    else if (key === "vault") options.vault = value
    else if (key === "workspace") options.workspace = value
    else if (key === "board-url") options.boardUrl = value
    else if (key === "task-id") options.taskId = value
    else throw new Error(`未知参数：--${key}`)
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.date)) throw new Error("--date 必须为 YYYY-MM-DD")
  if (!options.taskId) throw new Error("必须提供 --task-id，以便通过既有 comment API 追加汇报")
  return options
}

function changedOn(date, value) {
  return typeof value === "string" && value.startsWith(date)
}

function redactCommentBody(body) {
  const source = typeof body === "string" ? body : ""
  const matchedRule = COMMENT_BODY_REDACTION_RULES.find(({ pattern }) => pattern.test(source))
  if (matchedRule) return `[REDACTED:${matchedRule.category}]`
  return source.length > COMMENT_BODY_MAX_LENGTH ? `${source.slice(0, COMMENT_BODY_MAX_LENGTH)}[TRUNCATED]` : source
}

function commentForDeepSeek(type, body) {
  const redactedBody = redactCommentBody(body)
  if (String(process.env.OBSMEM_SEND_COMMENT_BODY).toLowerCase() === "true") {
    return { type, body: redactedBody }
  }
  return { type, summary: redactedBody.slice(0, COMMENT_BODY_SUMMARY_LENGTH) }
}

async function collectBoardEntries(boardPath, date) {
  let items
  try {
    items = JSON.parse(await fs.readFile(boardPath, "utf8"))
  } catch (error) {
    throw new Error(`无法读取 court_board.json：${error instanceof Error ? error.message : String(error)}`)
  }

  return items.flatMap((item) => {
    const matchingComments = (item.comments || []).filter((comment) => changedOn(date, comment.ts))
    if (!changedOn(date, item.createdAt) && !changedOn(date, item.updatedAt) && matchingComments.length === 0) return []
    return [{
      id: item.id,
      title: item.title,
      status: item.status,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      comments: matchingComments.map(({ type, body }) => commentForDeepSeek(type, body)),
    }]
  })
}

function gitLog(projectPath, date) {
  try {
    const output = execFileSync(
      "git",
      ["-C", projectPath, "log", `--since=${date} 00:00:00 +08:00`, `--until=${date} 23:59:59 +08:00`, "--format=%h%x09%aI%x09%s", "--stat"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim()
    return output || null
  } catch {
    return null
  }
}

async function collectReports(reportsPath, date) {
  const collected = []
  async function walk(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const filePath = path.join(directory, entry.name)
      if (entry.isDirectory()) await walk(filePath)
      else {
        const stat = await fs.stat(filePath)
        const modified = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(stat.mtime)
        if (modified === date) collected.push(path.relative(reportsPath, filePath))
      }
    }
  }
  try {
    await walk(reportsPath)
  } catch (error) {
    if (error && error.code !== "ENOENT") throw error
  }
  return collected
}

async function collectDailyRecords(workspace, date) {
  const boardPath = path.join(workspace, "digital-court-os", "data", "court_board.json")
  const boardEntries = await collectBoardEntries(boardPath, date)
  const projects = []
  for (const project of GITLOG_PROJECT_ALLOWLIST) {
    const projectPath = path.join(workspace, project)
    try {
      await fs.access(path.join(projectPath, ".git"))
    } catch {
      throw new Error(`git log 白名单项目不可用：${project}`)
    }
    const [log, reports] = await Promise.all([
      Promise.resolve(gitLog(projectPath, date)),
      collectReports(path.join(projectPath, "reports"), date),
    ])
    if (log || reports.length > 0) projects.push({ project, gitLog: log, newReports: reports })
  }
  return { boardEntries, projects }
}

function trimEvidence(records) {
  const serialized = JSON.stringify(records, null, 2)
  return serialized.length <= 24000 ? serialized : `${serialized.slice(0, 24000)}\n[证据已按长度截断]`
}

function extractJsonArray(content) {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const source = (fenced ? fenced[1] : content).trim()
  const start = source.indexOf("[")
  const end = source.lastIndexOf("]")
  if (start === -1 || end === -1 || end < start) throw new Error("DeepSeek 返回内容不包含候选记忆数组")
  const parsed = JSON.parse(source.slice(start, end + 1))
  if (!Array.isArray(parsed)) throw new Error("DeepSeek 返回的候选记忆不是数组")
  return parsed
}

async function generateCandidates(records, date) {
  if (!process.env.DEEPSEEK_API_KEY) throw new Error("缺少 DEEPSEEK_API_KEY；未调用 DeepSeek，也未写入任何候选记忆")
  const prompt = `你是跨项目长期记忆的候选整理器。仅依据下列 ${date} 的原始记录，提炼值得交由人类审批的候选记忆。\n\n严格要求：\n1. 只输出 JSON 数组，不要 Markdown。\n2. 每项字段为 title、category、source、reproductions、content。\n3. category 只能是“规划”“偏好”“决策”。\n4. source 必须明确引用任务、会话或 commit；reproductions 是保守整数，资料不足时填 1。\n5. content 用简洁中文写清可复用事实、边界或规则；不臆测，不把任务状态当作 vault 状态。\n6. 矛盾或重复也必须分别保留，绝不合并或去重。\n\n原始记录：\n${trimEvidence(records)}`
  const endpoint = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/chat/completions"
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
    body: JSON.stringify({
      model: process.env.DEEPSEEK_MODEL || "deepseek-chat",
      temperature: 0.2,
      messages: [
        { role: "system", content: "输出必须是 JSON 数组。" },
        { role: "user", content: prompt },
      ],
    }),
  })
  if (!response.ok) throw new Error(`DeepSeek 请求失败：HTTP ${response.status}`)
  const payload = await response.json()
  const content = payload?.choices?.[0]?.message?.content
  if (typeof content !== "string") throw new Error("DeepSeek 响应缺少 choices[0].message.content")
  return extractJsonArray(content)
}

function normalizeCandidate(candidate) {
  if (!candidate || typeof candidate !== "object") throw new Error("DeepSeek 返回了无效候选项")
  const { title, category, source, reproductions, content } = candidate
  if (typeof title !== "string" || !title.trim()) throw new Error("候选项缺少 title")
  if (!APPROVED_FILES.has(category)) throw new Error(`候选项 category 无效：${String(category)}`)
  if (typeof source !== "string" || !source.trim()) throw new Error("候选项缺少 source")
  if (typeof content !== "string" || !content.trim()) throw new Error("候选项缺少 content")
  return { title: title.trim(), category, source: source.trim(), reproductions: Number.isInteger(reproductions) && reproductions > 0 ? reproductions : 1, content: content.trim() }
}

function safeFileStem(value) {
  const stem = value.replace(/[\\/:*?"<>|\r\n]/g, "-").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "")
  return (stem || "候选记忆").slice(0, 70)
}

function yamlValue(value) {
  return JSON.stringify(value)
}

async function writeInboxCandidates(vault, date, candidates) {
  const inbox = path.join(vault, "memory", "inbox")
  const approved = path.join(vault, "memory", "approved")
  await fs.access(inbox)
  await fs.access(approved)
  const written = []
  for (const rawCandidate of candidates) {
    const candidate = normalizeCandidate(rawCandidate)
    const body = `---\n来源: ${yamlValue(candidate.source)}\n复现次数: ${candidate.reproductions}\n建议归入: ${yamlValue(`${candidate.category}.md`)}\n类型: ${yamlValue(candidate.category)}\n生成日期: ${date}\n---\n\n# ${candidate.title}\n\n${candidate.content}\n`
    const stem = `${date}-${safeFileStem(candidate.title)}`
    for (let sequence = 1; ; sequence += 1) {
      const suffix = sequence === 1 ? "" : `-${sequence}`
      const filePath = path.join(inbox, `${stem}${suffix}.md`)
      try {
        await fs.writeFile(filePath, body, { encoding: "utf8", flag: "wx" })
        written.push(filePath)
        break
      } catch (error) {
        if (error && error.code === "EEXIST") continue
        throw error
      }
    }
  }
  return written
}

async function postReport(options, count) {
  if (!process.env.DCOS_API_KEY) throw new Error("缺少 DCOS_API_KEY；候选记忆已写入 inbox，但未发送 DCOS 汇报评论")
  const response = await fetch(options.boardUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-DCOS-API-Key": process.env.DCOS_API_KEY },
    body: JSON.stringify({
      taskId: options.taskId,
      role: "工部 / Codex",
      type: "汇报",
      body: `凌晨复盘完成,新增候选记忆 ${count} 条,待中书令裁决`,
      dryRun: false,
    }),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw new Error(`DCOS 汇报评论失败：HTTP ${response.status}`)
  if (payload?.dryRun !== false || payload?.wroteCourtBoard === false) throw new Error("DCOS 评论端点处于 dry-run，court_board.json 未写入汇报")
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) return usage()
  await loadProjectEnv()
  const records = await collectDailyRecords(path.resolve(options.workspace), options.date)
  const candidates = await generateCandidates(records, options.date)
  const written = await writeInboxCandidates(path.resolve(options.vault), options.date, candidates)
  await postReport(options, written.length)
  console.log(`凌晨复盘完成：${written.length} 条候选记忆已写入 memory/inbox，并已通过 comment API 汇报。`)
  for (const filePath of written) console.log(filePath)
}

main().catch((error) => {
  console.error(`凌晨复盘未完成：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
