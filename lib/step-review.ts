import "server-only"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import path from "node:path"

const exec = promisify(execFile)
export type StepPreview = { commit: string; goal: string; files: string[]; diff: string; digest: string }
export type StepResult = { model: string; text: string; inputTokens: number; outputTokens: number; reviewedAt: string }
export class StepReviewError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}
const secret = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[A-Z0-9]{16}\b|https?:\/\/[^\s/@]+:[^\s/@]+@|(?:api[_-]?key|password|secret)\s*[:=]\s*["'][A-Za-z0-9+/_=-]{12,}["']/i
export function validateReviewInput(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new StepReviewError("请求必须是对象")
  const b = body as Record<string, unknown>
  if (Object.keys(b).some(k => !["action", "commit", "goal", "digest"].includes(k)) || !["preview", "review"].includes(String(b.action))) throw new StepReviewError("请求字段不正确")
  if (typeof b.commit !== "string" || !/^(HEAD|[a-f0-9]{7,40})$/i.test(b.commit)) throw new StepReviewError("请输入 HEAD 或提交哈希")
  if (typeof b.goal !== "string" || !b.goal.trim() || b.goal.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(b.goal)) throw new StepReviewError("请填写最多 2000 字的审阅目标")
  if (b.action === "review" && (typeof b.digest !== "string" || !/^[a-f0-9]{64}$/.test(b.digest))) throw new StepReviewError("请先预览再确认")
  return { action: b.action as "preview" | "review", commit: b.commit, goal: b.goal.trim(), digest: b.digest }
}
export async function buildStepPreview(commit: string, goal: string, cwd = process.cwd()): Promise<StepPreview> {
  const git = async (args: string[]) => (await exec("git", args, { cwd, timeout: 10000, maxBuffer: 200_000, windowsHide: true })).stdout
  try {
    const hash = (await git(["rev-parse", "--verify", `${commit}^{commit}`])).trim()
    const parents = (await git(["rev-list", "--parents", "-n", "1", hash])).trim().split(" ")
    if (parents.length !== 2) throw new StepReviewError("请选择一个普通提交（暂不支持根提交或合并提交）")
    const files = (await git(["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", hash])).split("\0").filter(Boolean)
    if (!files.length || files.length > 30 || files.some(f => !/^(app|components|lib|tests|docs|scripts)\/[\w./-]+\.(tsx?|jsx?|mjs|md|py)$/.test(f) || /(?:^|\/)(?:auth|credentials?|secrets?|\.env)(?:[./-]|$)/i.test(f))) throw new StepReviewError("仅支持最多 30 个源码/文档文件；配置、凭据及其他路径不可发送")
    const diff = await git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--unified=3", parents[1], hash, "--", ...files])
    if (!diff.trim() || diff.length > 24000 || /GIT binary patch|Binary files /.test(diff)) throw new StepReviewError("差异为空、含二进制或超过 24000 字符，请选择较小提交")
    if (secret.test(diff) || secret.test(goal)) throw new StepReviewError("内容疑似包含凭据，请先检查提交；未发送")
    const digest = createHash("sha256").update(JSON.stringify({ commit: hash, goal, files, diff })).digest("hex")
    return { commit: hash, goal, files, diff, digest }
  } catch (e) {
    if (e instanceof StepReviewError) throw e
    throw new StepReviewError("无法读取提交，或差异超过限制")
  }
}
export function stepFailureMessage(stdout: string, killed = false): string {
  try {
    const r = JSON.parse(stdout) as Record<string, unknown>
    if (r.error === "STEP_REVIEW_FAILED") {
      if (r.finish_reason === "length") return "Step 输出达到上限，意见不完整，本次未保存；请缩小审阅范围。"
      if (r.type === "APITimeoutError") return "Step 响应超时；未自动重试或切换渠道。"
      if (r.http_status === 429) return "Step 返回限流或额度限制（429）；请稍后检查套餐用量。"
      if (r.http_status === 401 || r.http_status === 403) return "Step 拒绝现有渠道认证；请检查 Step 配置，不必重新登录 DCOS。"
      if (r.stage === "profile") return "本机 Step 渠道配置与固定审阅配置不符；未发送请求。"
      if (r.stage === "response") return "Step 返回的模型或意见格式不符合要求；本次未保存。"
    }
  } catch { /* Do not expose arbitrary child output or SDK errors. */ }
  return killed ? "Step 子进程超时；未自动重试或切换渠道。" : "Step 请求失败；未自动重试或切换渠道。"
}
export async function callStep(preview: StepPreview): Promise<StepResult> {
  const python = process.env.DCOS_HERMES_PYTHON || path.join(homedir(), "AppData/Local/hermes/hermes-agent/venv/Scripts/python.exe")
  return new Promise((resolve, reject) => {
    const child = execFile(python, [path.join(process.cwd(), "scripts/step-text-review.py")], { windowsHide: true, timeout: 90000, maxBuffer: 40_000 }, (error, stdout) => {
      if (error) { reject(new StepReviewError(stepFailureMessage(stdout, error.killed), 502)); return }
      try {
        const r = JSON.parse(stdout) as StepResult
        if (r.model !== "step-3.7-flash" || typeof r.text !== "string" || !r.text.trim() || r.text.length > 18000 || !Number.isInteger(r.inputTokens) || !Number.isInteger(r.outputTokens)) throw new Error()
        resolve({ ...r, reviewedAt: new Date().toISOString() })
      } catch { reject(new StepReviewError("Step 未返回完整有效意见；未切换渠道", 502)) }
    })
    child.stdin?.on("error", () => {})
    child.stdin?.end(JSON.stringify({ goal: preview.goal, diff: preview.diff }))
  })
}

// One process lifetime: repeated confirmation shares the result or failure, never retries automatically.
const jobs = new Map<string, Promise<StepResult>>()
const REVIEW_POLICY = "step-text-review:4096:brief:v2"
let active = false
export async function runStepReview(preview: StepPreview, invoke: typeof callStep = callStep) {
  if (process.env.DCOS_ALLOW_STEP_REVIEW !== "true") throw new StepReviewError("Step 审阅尚未在当前服务会话启用", 503)
  const key = `${REVIEW_POLICY}:${preview.digest}`
  let job = jobs.get(key)
  if (!job) {
    if (active) throw new StepReviewError("已有 Step 审阅正在进行，请稍后再试", 429)
    if (jobs.size >= 100) throw new StepReviewError("当前服务会话审阅数量已达上限", 429)
    active = true
    job = Promise.resolve().then(() => invoke(preview)).finally(() => { active = false })
    jobs.set(key, job)
  }
  return job
}
