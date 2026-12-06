// court_board.json 全量校验（零依赖）。拦截绕端点直改造成的枚举污染、
// 字段缺失与编码破坏——端点侧校验对直接改文件无效，本脚本是最后一道机器闸口。
// 接线：package.json "validate:board" + "prebuild"；.git/hooks/pre-commit。
// 退出码：发现 error 退 1（阻断），仅 warning 退 0（放行但打印）。
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const boardPath = path.join(root, "data", "court_board.json")

const LEGAL_STATUS = new Set(["open", "in_progress", "review_pending", "done", "needs_human", "blocked"])
const LEGAL_TYPE = new Set(["task", "result", "review", "question", "escalation"])
const LEGAL_PROJECT = new Set(["BeanLink", "DCOS", "BeanRecruit", "Career"])
const LEGAL_COMMENT_TYPE = new Set(["汇报", "建议", "提醒", "审核"])
const LEGAL_VERDICT = new Set(["通过", "打回", "升级"])
const REQUIRED_STRINGS = ["id", "threadId", "projectId", "title", "fromOfficialId", "toOfficialId", "createdAt", "updatedAt"]
// 端点 toIsoSeconds 产出的规范格式：秒级 + +08:00
const TS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/

// 双重编码启发式：连续出现 Ã/Â/å/æ/ç + 8 位补充字符的典型 mojibake 序列
const MOJIBAKE_PATTERN = /[ÃÂåæçéèê][-¿]/

const errors = []
const warnings = []

let items
try {
  items = JSON.parse(readFileSync(boardPath, "utf8"))
} catch (e) {
  console.error(`[validate:board] court_board.json 解析失败：${e.message}`)
  process.exit(1)
}

if (!Array.isArray(items)) {
  console.error("[validate:board] 顶层必须是数组")
  process.exit(1)
}

const seenIds = new Set()

items.forEach((item, i) => {
  const label = item?.id ?? `#${i}`

  for (const key of REQUIRED_STRINGS) {
    if (typeof item?.[key] !== "string" || !item[key].trim()) {
      errors.push(`${label}: 缺少必填字符串字段 ${key}`)
    }
  }
  if (item?.id) {
    if (seenIds.has(item.id)) errors.push(`${label}: id 重复`)
    seenIds.add(item.id)
  }
  if (!LEGAL_STATUS.has(item?.status)) {
    errors.push(`${label}: 非法 status「${item?.status}」（合法：${[...LEGAL_STATUS].join("/")}）`)
  }
  if (!LEGAL_TYPE.has(item?.type)) {
    errors.push(`${label}: 非法 type「${item?.type}」`)
  }
  if (item?.project !== undefined && !LEGAL_PROJECT.has(item.project)) {
    errors.push(`${label}: 非法 project「${item.project}」`)
  }
  if (
    item?.blockedBy !== undefined &&
    (!Array.isArray(item.blockedBy) || item.blockedBy.some((dep) => typeof dep !== "string" || !dep.trim()))
  ) {
    errors.push(`${label}: blockedBy 必须是非空字符串数组`)
  }
  if (item?.convoyId !== undefined && (typeof item.convoyId !== "string" || !item.convoyId.trim())) {
    errors.push(`${label}: convoyId 必须是非空字符串`)
  }

  for (const [field, text] of [["title", item?.title], ["body", item?.body]]) {
    if (typeof text === "string") {
      if (text.includes("�")) errors.push(`${label}: ${field} 含替换字符 U+FFFD`)
      if (MOJIBAKE_PATTERN.test(text)) errors.push(`${label}: ${field} 疑似双重编码乱码`)
    }
  }

  const comments = item?.comments
  if (comments !== undefined && !Array.isArray(comments)) {
    errors.push(`${label}: comments 必须是数组`)
    return
  }
  ;(comments ?? []).forEach((c, j) => {
    const cl = `${label}.comments[${j}]`
    if (!LEGAL_COMMENT_TYPE.has(c?.type)) errors.push(`${cl}: 非法评论 type「${c?.type}」`)
    if (typeof c?.role !== "string" || !c.role.trim()) errors.push(`${cl}: 缺少 role`)
    if (typeof c?.body !== "string" || !c.body.trim()) errors.push(`${cl}: 缺少 body`)
    if (c?.verdict !== undefined && !LEGAL_VERDICT.has(c.verdict)) {
      errors.push(`${cl}: 非法 verdict「${c.verdict}」（合法：通过/打回/升级）`)
    }
    if (typeof c?.ts === "string" && !TS_PATTERN.test(c.ts)) {
      // 历史遗留（如 2026-07-26 直改事件的微秒时间戳）保留为警告，不阻断
      warnings.push(`${cl}: ts 非规范格式「${c.ts}」（规范：秒级+08:00）`)
    }
    if (typeof c?.body === "string" && MOJIBAKE_PATTERN.test(c.body)) {
      errors.push(`${cl}: body 疑似双重编码乱码`)
    }
  })
})

for (const w of warnings) console.warn(`[validate:board][warn] ${w}`)
if (errors.length > 0) {
  for (const e of errors) console.error(`[validate:board][error] ${e}`)
  console.error(`[validate:board] 失败：${errors.length} error / ${warnings.length} warning（共 ${items.length} 条工单）`)
  process.exit(1)
}
console.log(`[validate:board] 通过：${items.length} 条工单，0 error / ${warnings.length} warning`)
