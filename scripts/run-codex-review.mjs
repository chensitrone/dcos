#!/usr/bin/env node

import { execFile as execFileCallback, spawn as spawnProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"

const execFileAsync = promisify(execFileCallback)

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_DIFF_CHARS = 60_000
const BACKUP_KEEP = 10
const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/

/**
 * Mirrors lib/review/rejection-taxonomy.ts REJECTION_REASON_OPTIONS.
 * Kept in sync and verified by Vitest unit tests.
 */
export const REJECTION_TAXONOMY = [
  {
    code: "scope_drift",
    label: "范围漂移",
    hint: "改动超出工单范围、引入无关重构或多余依赖",
  },
  {
    code: "missing_verification",
    label: "缺少实跑证据",
    hint: "未附真实 typecheck / lint / test / build 或验证未通过",
  },
  {
    code: "invariant_violation",
    label: "触犯冻结不变量",
    hint: "绕过鉴权、越权写入运行态文件、自审结案或泄露敏感信息",
  },
  {
    code: "regression",
    label: "回归或功能缺陷",
    hint: "破坏既有页面、状态机、路由或未满足功能验收",
  },
  {
    code: "other",
    label: "其他原因",
    hint: "自定义处置说明",
  },
]

const VALID_REASON_CODE_MAP = new Map(REJECTION_TAXONOMY.map((item) => [item.code, item.label]))
const VALID_SEVERITIES = new Set(["critical", "high", "medium", "low"])
const PREFIX_PATTERN = /^\[封驳:([a-z_]+)\s+([^\]]+)\]\s*([\s\S]*)$/

export class CodexReviewRunnerError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = "CodexReviewRunnerError"
    this.code = code
  }
}

export function toIsoSecondsBeijing(date = new Date()) {
  const beijingTime = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  return `${beijingTime.toISOString().slice(0, 19)}+08:00`
}

export function formatRejectionReason(code, detail, maxLength = 2000) {
  const trimmed = String(detail ?? "").trim()
  if (!trimmed) return ""
  if (code === "other" || PREFIX_PATTERN.test(trimmed)) {
    return trimmed.slice(0, maxLength)
  }
  const label = VALID_REASON_CODE_MAP.get(code) ?? code
  return `[封驳:${code} ${label}] ${trimmed}`.slice(0, maxLength)
}

export function usageText() {
  return [
    "用法:",
    "  node scripts/run-codex-review.mjs --task <taskId> [选项]",
    "",
    "选项:",
    "  --task <taskId>         必填，待审查的看板工单 ID",
    "  --base <gitRef>         可选，diff 对比基线（默认 master，不存在时回退 HEAD）",
    "  --board <path>          可选，court_board.json 路径（默认 data/court_board.json）",
    "  --reviewer <actorId>    可选，御史台审查者标识（默认 codex-yushitai，不得等于 claimedBy）",
    "  --timeout-ms <ms>       可选，codex exec 超时毫秒数（默认 120000）",
    "  --codex-bin <path>      可选，codex 可执行文件路径（默认 DCOS_CODEX_BIN 或 codex）",
    "  --dry-run               可选，仅执行只读审查与结构校验，不写回看板",
    "  --help, -h              显示帮助",
    "",
    "安全边界:",
    "  - 仅以 --sandbox read-only 只读模式调用 codex exec，不修改工作区文件。",
    "  - 严格校验 JSON 结构与 rejection-taxonomy 编码；非法结果绝不写入看板。",
    "  - 审查通过后置为 needs_human 等待人工最终确认，绝不自动标为 done。",
  ].join("\n")
}

export function parseReviewCliArgs(argv) {
  const options = {
    taskId: "",
    base: "master",
    boardPath: "",
    reviewerId: "codex-yushitai",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    codexBin: process.env.DCOS_CODEX_BIN || "codex",
    dryRun: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      options.help = true
      return options
    }
    if (arg === "--dry-run") {
      options.dryRun = true
      continue
    }
    const next = argv[i + 1]
    if (!next || next.startsWith("--")) {
      throw new CodexReviewRunnerError("INVALID_ARGUMENT", `参数 ${arg} 缺少值。`)
    }
    i += 1
    if (arg === "--task") options.taskId = next.trim()
    else if (arg === "--base") options.base = next.trim()
    else if (arg === "--board") options.boardPath = next.trim()
    else if (arg === "--reviewer") options.reviewerId = next.trim()
    else if (arg === "--codex-bin") options.codexBin = next.trim()
    else if (arg === "--timeout-ms") {
      const parsed = Number.parseInt(next, 10)
      if (!Number.isFinite(parsed) || parsed < 100) {
        throw new CodexReviewRunnerError("INVALID_ARGUMENT", "--timeout-ms 必须是 >= 100 的整数。")
      }
      options.timeoutMs = parsed
    } else {
      throw new CodexReviewRunnerError("INVALID_ARGUMENT", `未知参数：${arg}`)
    }
  }

  if (!options.taskId) {
    throw new CodexReviewRunnerError("INVALID_ARGUMENT", "缺少必填参数 --task <taskId>。")
  }
  if (!options.reviewerId || FORBIDDEN_CHARS.test(options.reviewerId)) {
    throw new CodexReviewRunnerError("INVALID_ARGUMENT", "reviewerId 非法。")
  }
  return options
}

function unwrapSingleJsonFence(raw) {
  const trimmed = raw.trim()
  const fenceMatch = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)
  return fenceMatch ? fenceMatch[1].trim() : trimmed
}

export function validateCodexReviewPayload(rawOutput) {
  if (typeof rawOutput !== "string" || !rawOutput.trim()) {
    throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", "Codex 审查输出为空，拒绝回写看板。")
  }

  const candidate = unwrapSingleJsonFence(rawOutput)
  let parsed
  try {
    parsed = JSON.parse(candidate)
  } catch (cause) {
    throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", "Codex 审查输出不是合法 JSON，拒绝回写看板。", { cause })
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", "Codex 审查 JSON 顶层必须是对象。")
  }

  const { verdict, reasonCodes, findings } = parsed
  if (verdict !== "PASS" && verdict !== "REJECT") {
    throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", `非法 verdict「${String(verdict)}」，必须为 PASS 或 REJECT。`)
  }

  if (!Array.isArray(reasonCodes)) {
    throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", "reasonCodes 必须是字符串数组。")
  }
  const normalizedCodes = []
  for (const code of reasonCodes) {
    if (typeof code !== "string" || !VALID_REASON_CODE_MAP.has(code)) {
      throw new CodexReviewRunnerError(
        "INVALID_REVIEW_JSON",
        `非法驳回分类编码「${String(code)}」；合法值：${[...VALID_REASON_CODE_MAP.keys()].join(", ")}。`,
      )
    }
    if (!normalizedCodes.includes(code)) normalizedCodes.push(code)
  }

  if (verdict === "REJECT" && normalizedCodes.length === 0) {
    throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", "verdict 为 REJECT 时，reasonCodes 不能为空。")
  }
  if (verdict === "PASS" && normalizedCodes.length > 0) {
    throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", "verdict 为 PASS 时，reasonCodes 必须为空数组。")
  }

  if (!Array.isArray(findings)) {
    throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", "findings 必须是数组。")
  }
  const normalizedFindings = findings.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", `findings[${idx}] 必须是对象。`)
    }
    if (typeof entry.file !== "string" || !entry.file.trim() || FORBIDDEN_CHARS.test(entry.file)) {
      throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", `findings[${idx}].file 必须是非空字符串。`)
    }
    if (typeof entry.issue !== "string" || !entry.issue.trim() || FORBIDDEN_CHARS.test(entry.issue)) {
      throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", `findings[${idx}].issue 必须是非空字符串。`)
    }
    if (typeof entry.severity !== "string" || !VALID_SEVERITIES.has(entry.severity)) {
      throw new CodexReviewRunnerError(
        "INVALID_REVIEW_JSON",
        `findings[${idx}].severity 非法（仅允许 critical/high/medium/low）。`,
      )
    }
    let line = null
    if (entry.line !== null && entry.line !== undefined) {
      if (typeof entry.line !== "number" || !Number.isInteger(entry.line) || entry.line < 1) {
        throw new CodexReviewRunnerError("INVALID_REVIEW_JSON", `findings[${idx}].line 必须是正整数或 null。`)
      }
      line = entry.line
    }
    return {
      file: entry.file.trim(),
      line,
      severity: entry.severity,
      issue: entry.issue.trim(),
    }
  })

  return {
    verdict,
    reasonCodes: normalizedCodes,
    findings: normalizedFindings,
  }
}

export function buildCodexReviewPrompt({ task, baseRef, diffText, statusText }) {
  const taxonomyLines = REJECTION_TAXONOMY.map(
    (entry) => `- ${entry.code}（${entry.label}）：${entry.hint}`,
  ).join("\n")

  const clippedDiff =
    diffText.length > MAX_DIFF_CHARS
      ? `${diffText.slice(0, MAX_DIFF_CHARS)}\n\n[... git diff 已截断，仅展示前 ${MAX_DIFF_CHARS} 字符 ...]`
      : diffText

  return [
    "你是 DCOS 御史台只读审查官（yushitai）。严禁修改任何工作区文件。",
    "请严格对照下方任务验收标准与 git diff 进行独立审查，并且**仅输出一个合法的 JSON 对象**（不要输出额外解释文字）。",
    "",
    "## 任务信息与验收标准",
    `- taskId: ${task.id}`,
    `- title: ${task.title}`,
    `- projectId: ${task.projectId}`,
    `- status: ${task.status}`,
    `- claimedBy: ${task.claimedBy ?? "(未记录)"}`,
    `- nextAction: ${task.nextAction ?? "(无)"}`,
    "- 验收标准 / 任务说明:",
    task.body || "(空)",
    "",
    "## 驳回分类编码（lib/review/rejection-taxonomy.ts）",
    taxonomyLines,
    "",
    "## 必须输出的唯一 JSON 格式",
    "{",
    '  "verdict": "PASS" | "REJECT",',
    '  "reasonCodes": ["scope_drift" | "missing_verification" | "invariant_violation" | "regression" | "other"],',
    '  "findings": [',
    '    { "file": "relative/path.ts", "line": 42, "severity": "critical" | "high" | "medium" | "low", "issue": "具体问题描述" }',
    "  ]",
    "}",
    "规则：",
    "1. verdict 为 PASS 时，reasonCodes 必须为 []。",
    "2. verdict 为 REJECT 时，reasonCodes 至少包含 1 个合法编码，且 findings 列出具体文件与问题。",
    "3. 严禁输出 JSON 之外的多余正文。",
    "",
    `## 工作区状态（base=${baseRef}）`,
    statusText || "(clean)",
    "",
    "## git diff",
    clippedDiff || "(no diff)",
    "",
  ].join("\n")
}

async function defaultCollectGitDiff(cwd, baseRef, execFileImpl = execFileAsync) {
  let effectiveBase = baseRef
  try {
    await execFileImpl("git", ["rev-parse", "--verify", baseRef], { cwd, maxBuffer: 1024 * 1024 })
  } catch {
    effectiveBase = "HEAD"
  }

  let statusText = ""
  try {
    const res = await execFileImpl("git", ["status", "--short"], { cwd, maxBuffer: 2 * 1024 * 1024 })
    statusText = String(res.stdout ?? "").trim()
  } catch {
    statusText = ""
  }

  let diffText = ""
  try {
    const res = await execFileImpl("git", ["diff", effectiveBase], { cwd, maxBuffer: 16 * 1024 * 1024 })
    diffText = String(res.stdout ?? "")
  } catch (cause) {
    throw new CodexReviewRunnerError("GIT_DIFF_FAILED", `执行 git diff ${effectiveBase} 失败。`, { cause })
  }

  return { effectiveBase, statusText, diffText }
}

function defaultInvokeCodex({ codexBin, cwd, prompt, timeoutMs, spawnImpl = spawnProcess }) {
  return new Promise((resolve, reject) => {
    const args = ["exec", "--sandbox", "read-only", "--ephemeral", "--ignore-user-config", "--color", "never", "-"]
    let child
    try {
      child = spawnImpl(codexBin, args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (cause) {
      if (cause && cause.code === "ENOENT") {
        reject(new CodexReviewRunnerError("CODEX_NOT_FOUND", `未找到本地 codex 命令（${codexBin}），看板未修改。`, { cause }))
        return
      }
      reject(new CodexReviewRunnerError("CODEX_EXEC_FAILED", `启动 codex exec 失败：${cause instanceof Error ? cause.message : String(cause)}`, { cause }))
      return
    }

    let stdout = ""
    let stderr = ""
    let settled = false
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGTERM")
      } catch {
        // ignore kill error
      }
      if (!settled) {
        settled = true
        reject(new CodexReviewRunnerError("CODEX_TIMEOUT", `codex exec 审查超时（>${timeoutMs}ms），已中止且未修改看板。`))
      }
    }, timeoutMs)

    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk)
    })

    child.on("error", (cause) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      if (cause && cause.code === "ENOENT") {
        reject(new CodexReviewRunnerError("CODEX_NOT_FOUND", `未找到本地 codex 命令（${codexBin}），看板未修改。`, { cause }))
        return
      }
      reject(new CodexReviewRunnerError("CODEX_EXEC_FAILED", `调用 codex exec 出错：${cause.message}`, { cause }))
    })

    child.on("close", (code) => {
      clearTimeout(timer)
      if (settled || timedOut) return
      settled = true
      if (code !== 0) {
        const excerpt = stderr.trim().slice(-400)
        reject(
          new CodexReviewRunnerError(
            "CODEX_EXEC_FAILED",
            `codex exec 非零退出（code=${code}）${excerpt ? `：${excerpt}` : ""}，未修改看板。`,
          ),
        )
        return
      }
      resolve({ stdout, stderr })
    })

    child.stdin?.end(prompt, "utf8")
  })
}

async function readBoard(boardPath) {
  let raw
  try {
    raw = await fs.readFile(boardPath, "utf8")
  } catch (cause) {
    throw new CodexReviewRunnerError("BOARD_READ_FAILED", `无法读取看板文件：${boardPath}`, { cause })
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new CodexReviewRunnerError("BOARD_READ_FAILED", `看板文件 JSON 损坏：${boardPath}`, { cause })
  }
  if (!Array.isArray(parsed)) {
    throw new CodexReviewRunnerError("BOARD_READ_FAILED", "court_board.json 顶层必须是数组。")
  }
  return parsed
}

async function rotateBackup(boardPath) {
  const backupDir = path.join(path.dirname(boardPath), "backups")
  try {
    await fs.access(boardPath)
    await fs.mkdir(backupDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    await fs.copyFile(boardPath, path.join(backupDir, `court_board-${stamp}-${randomUUID()}.json`))
    const entries = (await fs.readdir(backupDir))
      .filter((name) => name.startsWith("court_board-") && name.endsWith(".json"))
      .sort()
    for (const stale of entries.slice(0, Math.max(0, entries.length - BACKUP_KEEP))) {
      await fs.unlink(path.join(backupDir, stale))
    }
  } catch {
    // Best-effort backup rotation.
  }
}

async function writeBoardAtomic(boardPath, items) {
  await fs.mkdir(path.dirname(boardPath), { recursive: true })
  await rotateBackup(boardPath)
  const tempPath = path.join(path.dirname(boardPath), `.${path.basename(boardPath)}.${randomUUID()}.tmp`)
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(items, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
    await fs.rename(tempPath, boardPath)
  } finally {
    await fs.unlink(tempPath).catch(() => undefined)
  }
}

function buildReviewCommentBody(reviewerId, payload) {
  const lines = []
  if (payload.verdict === "PASS") {
    lines.push("【御史台只读审查：PASS（待人工最终确认）】")
    lines.push(`审查人：${reviewerId}`)
    lines.push("结案闸门：本结论仅完成 Codex 只读审查，任务已置为 needs_human 等待人工最终确认，未自动标为 DONE。")
  } else {
    lines.push("【御史台只读审查：REJECT】")
    lines.push(`审查人：${reviewerId}`)
    const primaryCode = payload.reasonCodes[0]
    const detail =
      payload.findings.length > 0
        ? payload.findings.map((f) => `${f.file}${f.line ? `:${f.line}` : ""} ${f.issue}`).join("；")
        : "存在未通过验收的问题"
    lines.push(formatRejectionReason(primaryCode, detail))
    lines.push(`驳回编码：${payload.reasonCodes.join(", ")}`)
  }

  if (payload.findings.length > 0) {
    lines.push("")
    lines.push("问题清单：")
    for (const finding of payload.findings) {
      const location = finding.line ? `${finding.file}:${finding.line}` : finding.file
      lines.push(`- [${finding.severity}] ${location} — ${finding.issue}`)
    }
  }

  return lines.join("\n")
}

export function resolveCodexBin(explicitBin) {
  const configured = (explicitBin || process.env.DCOS_CODEX_BIN || "codex").trim()
  if (configured !== "codex" || process.platform !== "win32") {
    return configured
  }

  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean)
  const pathExts = [".exe", ".cmd", ".bat", ""]
  for (const dir of pathDirs) {
    for (const ext of pathExts) {
      if (existsSync(path.join(dir, `codex${ext}`))) {
        return "codex"
      }
    }
  }

  const windowsFallback = path.join(os.homedir(), ".codex", ".sandbox-bin", "codex.exe")
  if (existsSync(windowsFallback)) {
    return windowsFallback
  }
  return "codex"
}

const SAFE_BASE_REF_PATTERN = /^[A-Za-z0-9._/~^-]{1,80}$/
const LEGAL_BOARD_TRANSITIONS = {
  open: ["in_progress", "blocked", "needs_human"],
  in_progress: ["review_pending", "blocked", "needs_human"],
  review_pending: ["done", "open", "in_progress", "needs_human"],
  blocked: ["open", "in_progress"],
  needs_human: ["done", "open"],
  done: ["open"],
}

function assertSafeBaseRef(baseRef) {
  if (typeof baseRef !== "string" || !SAFE_BASE_REF_PATTERN.test(baseRef) || baseRef.startsWith("-")) {
    throw new CodexReviewRunnerError("INVALID_ARGUMENT", `非法 baseRef 格式：${String(baseRef)}`)
  }
  return baseRef
}

function assertLegalReviewTransition(currentStatus, nextStatus) {
  if (currentStatus === nextStatus) return
  const allowed = LEGAL_BOARD_TRANSITIONS[currentStatus] ?? []
  if (!allowed.includes(nextStatus)) {
    throw new CodexReviewRunnerError(
      "STATE_CONFLICT",
      `非法状态迁移：${currentStatus} → ${nextStatus}（允许：${allowed.join("/") || "无"}）。`,
    )
  }
}

export async function runCodexReview(options, deps = {}) {
  const repoRoot = path.resolve(
    deps.cwd ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  )
  const boardPath = path.resolve(
    options.boardPath || deps.boardPath || path.join(repoRoot, "data", "court_board.json"),
  )
  const reviewerId = (options.reviewerId || "codex-yushitai").trim()
  const baseRef = assertSafeBaseRef((options.base || "master").trim())
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const codexBin = resolveCodexBin(options.codexBin)
  const now = deps.now ?? (() => new Date())

  const items = await readBoard(boardPath)
  const index = items.findIndex((item) => item.id === options.taskId)
  if (index < 0) {
    throw new CodexReviewRunnerError("TASK_NOT_FOUND", `未找到工单「${options.taskId}」。`)
  }

  const task = items[index]
  if (task.status === "done" && !options.dryRun) {
    throw new CodexReviewRunnerError("STATE_CONFLICT", `工单「${task.id}」已结案（done），跳过审查。`)
  }
  if (task.status === "blocked") {
    throw new CodexReviewRunnerError("STATE_CONFLICT", `工单「${task.id}」处于 blocked 状态，不可审查。`)
  }
  if (task.claimedBy && String(task.claimedBy).trim().toLowerCase() === reviewerId.toLowerCase()) {
    throw new CodexReviewRunnerError(
      "SELF_REVIEW_FORBIDDEN",
      `禁止自审：reviewerId（${reviewerId}）与 claimedBy（${task.claimedBy}）相同。`,
    )
  }

  const collectDiff = deps.collectGitDiff ?? ((cwd, base) => defaultCollectGitDiff(cwd, base, deps.execFile))
  const { effectiveBase, statusText, diffText } = await collectDiff(repoRoot, baseRef)
  const prompt = buildCodexReviewPrompt({ task, baseRef: effectiveBase, diffText, statusText })

  const invokeCodex =
    deps.invokeCodex ??
    ((params) => defaultInvokeCodex({ ...params, spawnImpl: deps.spawn ?? spawnProcess }))
  const codexResult = await invokeCodex({ codexBin, cwd: repoRoot, prompt, timeoutMs })
  const payload = validateCodexReviewPayload(codexResult.stdout)

  const ts = toIsoSecondsBeijing(now())
  const comment = {
    ts,
    role: "御史台",
    type: "审核",
    body: buildReviewCommentBody(reviewerId, payload),
    verdict: payload.verdict === "PASS" ? "通过" : "打回",
  }

  const computeNextStatus = (baseStatus) =>
    payload.verdict === "PASS"
      ? "needs_human"
      : baseStatus === "needs_human"
        ? "open"
        : "in_progress"

  const review = {
    verdict: payload.verdict,
    reasonCodes: payload.reasonCodes,
    findings: payload.findings,
    reviewerId,
    reviewedAt: ts,
    requiresHumanConfirmation: true,
  }

  const buildUpdatedTask = (sourceTask, nextStatus) => ({
    ...sourceTask,
    status: nextStatus,
    updatedAt: ts,
    nextAction:
      payload.verdict === "PASS"
        ? "御史台只读审查通过，等待人工最终确认结案（DONE）。"
        : `御史台审查打回（${payload.reasonCodes.join(", ")}），请工部整改后重新提审。`,
    lastReview: review,
    comments: [...(sourceTask.comments ?? []), comment],
  })

  let finalTask = buildUpdatedTask(task, computeNextStatus(task.status))

  if (!options.dryRun) {
    // Re-read immediately before atomic write, validate against concurrent state drift,
    // and merge into latestTask (never overwrite with stale pre-Codex snapshot).
    const latestItems = await readBoard(boardPath)
    const latestIndex = latestItems.findIndex((item) => item.id === options.taskId)
    if (latestIndex < 0) {
      throw new CodexReviewRunnerError("TASK_NOT_FOUND", `回写时未找到工单「${options.taskId}」。`)
    }
    const latestTask = latestItems[latestIndex]
    if (latestTask.status === "done") {
      throw new CodexReviewRunnerError("STATE_CONFLICT", `审查期间工单「${latestTask.id}」已结案（done），拒绝覆盖。`)
    }
    if (latestTask.status === "blocked") {
      throw new CodexReviewRunnerError("STATE_CONFLICT", `审查期间工单「${latestTask.id}」已变为 blocked，拒绝覆盖。`)
    }
    if (latestTask.claimedBy && String(latestTask.claimedBy).trim().toLowerCase() === reviewerId.toLowerCase()) {
      throw new CodexReviewRunnerError(
        "SELF_REVIEW_FORBIDDEN",
        `禁止自审：回写前检测到 reviewerId（${reviewerId}）与最新 claimedBy（${latestTask.claimedBy}）相同。`,
      )
    }
    if (latestTask.status !== task.status) {
      throw new CodexReviewRunnerError(
        "RESOURCE_DRIFT_CONFLICT",
        `审查期间工单「${latestTask.id}」状态发生漂移（${task.status} → ${latestTask.status}），拒绝覆盖写回。`,
      )
    }

    const nextStatus = computeNextStatus(latestTask.status)
    assertLegalReviewTransition(latestTask.status, nextStatus)
    finalTask = buildUpdatedTask(latestTask, nextStatus)

    const nextItems = latestItems.map((item, idx) => (idx === latestIndex ? finalTask : item))
    await writeBoardAtomic(boardPath, nextItems)
  }

  return {
    taskId: finalTask.id,
    status: finalTask.status,
    dryRun: Boolean(options.dryRun),
    requiresHumanConfirmation: true,
    review,
  }
}

async function main() {
  const options = parseReviewCliArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(`${usageText()}\n`)
    return
  }

  const result = await runCodexReview(options)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const code = error instanceof CodexReviewRunnerError ? error.code : "UNEXPECTED_ERROR"
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[run-codex-review][${code}] ${message}\n`)
    process.exit(1)
  })
}
