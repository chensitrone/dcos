import "server-only"

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

import { decisionApprovalMatches, decisionProposalContent } from "@/lib/court-board-decision-contract"
import type { ReviewTaskContext, ReviewVerification } from "@/lib/review/types"
import type { CourtBoardItem, FinalReviewDiffInput } from "@/lib/types"

export const FIRST_DOCUMENT_DECISION_ID = "DECISION-DCOS-FIRST-DOC-TASK-20261009-V1"
/** 已核对的首文档提案 canonical 内容；改变批准范围须显式修改服务器政策并复核。 */
export const FIRST_DOCUMENT_PROPOSAL_DIGEST = "f5ffd5128f49bc71a98ba6c8128d7f6572657d82d22b3fbf038a69aa92b5a2d5"
export const FIRST_DOCUMENT_PATHS = ["docs/dcos-read-session-quickstart.md", "docs/status.md"] as const
export const DOCUMENT_VERIFICATION_WARNING = "首个文档任务仅检查批准范围、真实 Git 差异、引用与示例契约；未运行 validate:board/typecheck/lint/test/build，不表示代码门禁通过。"

type DocumentBinding = Required<Pick<ReviewTaskContext, "decisionId" | "proposalDigest" | "taskIdentityDigest">>
export type DocumentVerificationInput = {
  root: string
  baseCommit: string
  headCommit: string
  taskId: string
  evidence: FinalReviewDiffInput
}
const execFileAsync = promisify(execFile)
const FULL_HASH = /^[0-9a-f]{40}$/i
const MAX_DOCUMENT_BYTES = 512 * 1024

function fail(message: string): never { throw new Error(message) }
function digest(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex") }

/** 不含正常状态、更新时间、评论；工单正文、角色、项目或来源变化会失效。 */
function taskIdentityDigest(task: CourtBoardItem): string {
  return digest(JSON.stringify([
    task.id, task.threadId, task.projectId, task.project ?? null, task.type,
    task.title, task.body, task.fromOfficialId, task.toOfficialId, task.linkedTaskId ?? null,
  ]))
}

export function bindFirstDocumentDecision(
  task: CourtBoardItem, items: CourtBoardItem[], projectId: string,
): DocumentBinding | undefined {
  if (task.linkedTaskId !== FIRST_DOCUMENT_DECISION_ID) return undefined
  const decisions = items.filter((item) => item.id === FIRST_DOCUMENT_DECISION_ID)
  if (task.type !== "task" || task.projectId !== projectId || projectId !== "digital-court-os" ||
    decisions.length !== 1 || decisions[0].projectId !== projectId ||
    items.filter((item) => item.id === task.id).length !== 1) {
    fail("首个文档任务与批准来源、注册项目或工单身份不一致。")
  }
  const decision = decisions[0]
  const proposalDigest = digest(decisionProposalContent(decision))
  if (proposalDigest !== FIRST_DOCUMENT_PROPOSAL_DIGEST) {
    fail("首个文档任务的批准证据与固定提案内容不一致。")
  }
  if (!decisionApprovalMatches(decision, proposalDigest) || decision.decisionApproval?.verdict !== "approved") {
    fail("首个文档任务必须在绑定前取得当前提案的有效操作员批准证据。")
  }
  return { decisionId: decision.id, proposalDigest, taskIdentityDigest: taskIdentityDigest(task) }
}

export function assertFirstDocumentBinding(context: ReviewTaskContext, items: CourtBoardItem[]): void {
  const task = items.find((item) => item.id === context.taskId)
  if (!task) fail("首个文档工单已不存在。")
  const current = bindFirstDocumentDecision(task, items, context.projectId)
  if (!current || context.decisionId !== current.decisionId || context.proposalDigest !== current.proposalDigest ||
    context.taskIdentityDigest !== current.taskIdentityDigest) {
    fail("首个文档任务的事前批准、正文或身份绑定已变化，拒绝交审。")
  }
}

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", root, ...args], {
    timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, shell: false,
  })
  return String(stdout ?? "")
}

function safeRepositoryPath(value: string): string {
  const normalized = path.posix.normalize(value.replace(/\\/g, "/"))
  if (!normalized || normalized === "." || normalized.startsWith("../") ||
    normalized.startsWith("/") || normalized.includes("\0") || /^[a-z]:/i.test(normalized)) {
    fail("文档引用路径越出仓库范围。")
  }
  return normalized
}

async function repositoryReference(root: string, head: string, filePath: string): Promise<void> {
  const relative = safeRepositoryPath(filePath)
  const entries = (await git(root, ["ls-tree", "-z", head, "--", relative])).split("\0").filter(Boolean)
  if (entries.length !== 1 || !/^100(?:644|755) blob [0-9a-f]{40}\t/.test(entries[0]) ||
    entries[0].slice(entries[0].indexOf("\t") + 1) !== relative) {
    fail(`文档引用不是当前提交内的普通文件：${relative}`)
  }
}

async function checkLauncher(filePath: string): Promise<void> {
  if (/(?:secret|token|credential|api[-_]?key|\.env)/i.test(filePath)) fail("启动入口引用含敏感文件名。")
  const stats = await lstat(filePath)
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > 8 * 1024) fail("启动入口不是可核对的小型普通 cmd 文件。")
  // 仅核对专用 cmd 对同目录 mjs 的引用，不执行脚本，也不读取凭据或 mjs 正文。
  const content = await readFile(filePath, "utf8")
  const matches = [...content.matchAll(/^\s*node\s+"%~dp0([^"\r\n/\\]+\.mjs)"(?:\s|$)/gim)]
  if (matches.length !== 1) fail("专用 cmd 没有唯一的同目录 node mjs 入口。")
  const scriptPath = path.join(path.dirname(filePath), matches[0][1])
  const scriptStats = await lstat(scriptPath)
  if (!scriptStats.isFile() || scriptStats.isSymbolicLink()) fail("专用 cmd 引用的 mjs 入口不存在或不是普通文件。")
}

async function checkReferences(input: DocumentVerificationInput, filePath: string, content: string): Promise<void> {
  async function localReference(target: string) {
    const [linked, rawAnchor] = target.split("#")
    const linkedPath = linked ? safeRepositoryPath(path.posix.join(path.posix.dirname(filePath), decodeURIComponent(linked))) : filePath
    await repositoryReference(input.root, input.headCommit, linkedPath)
    if (rawAnchor) {
      const anchor = decodeURIComponent(rawAnchor)
      const document = await git(input.root, ["show", `${input.headCommit}:${linkedPath}`])
      const headings = [...document.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) =>
        match[1].trim().toLowerCase().replace(/[^\w\u3400-\u9fff\s-]/g, "").replace(/\s/g, "-"))
      const ids = [...document.matchAll(/\bid=["']([^"']+)["']/g)].map((match) => match[1])
      if (!headings.includes(anchor) && !ids.includes(anchor)) fail(`文档本地链接锚点不存在：${target}`)
    }
  }
  for (const match of content.matchAll(/\[[^\]\r\n]*\]\((<[^>\r\n]+>|[^\s)]+)(?:\s+"[^"\r\n]*")?\)/g)) {
    const target = match[1].replace(/^<|>$/g, "")
    if (/^https?:\/\//i.test(target)) {
      try { new URL(target) } catch { fail("文档外部链接格式无效。") }
      continue // 网络可达性不在本地文档检查范围。
    }
    if (/^[a-z]:[\\/]/i.test(target)) {
      if (!/\.cmd$/i.test(target)) fail("文档绝对路径链接只允许核对专用 cmd 启动入口。")
      await checkLauncher(target)
      continue
    }
    await localReference(target)
  }

  const packageJson = JSON.parse(await git(input.root, ["show", `${input.headCommit}:package.json`])) as { scripts?: Record<string, unknown> }
  for (const match of content.matchAll(/\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g)) {
    if (typeof packageJson.scripts?.[match[1]] !== "string") fail(`文档示例 npm 脚本不存在：${match[1]}`)
  }
  for (const match of content.matchAll(/\bnode\s+["']?((?:scripts|plugins)\/[a-zA-Z0-9_./-]+\.(?:mjs|cjs|js))/g)) {
    await repositoryReference(input.root, input.headCommit, match[1])
  }
  for (const match of content.matchAll(/`([a-z]:[\\/][^`\r\n]+\.cmd)`/gi)) await checkLauncher(match[1])
  for (const fence of content.matchAll(/```(?:cmd|bat|powershell|ps1|sh|bash|shell|console)\s*\r?\n([\s\S]*?)```/gi)) {
    for (const rawLine of fence[1].split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || /^(?:#|::|REM\s)/i.test(line)) continue
      if (/[;&|]/.test(line.replace(/^&\s*/, ""))) fail("文档命令示例不能包含链式命令。")
      if (/^npm\s+run\s+[a-zA-Z0-9:_-]+\s*$/.test(line) ||
        /^node\s+["']?(?:scripts|plugins)\/[a-zA-Z0-9_./-]+\.(?:mjs|cjs|js)["']?\s*$/.test(line)) continue
      const launcher = /^(?:&\s*)?"?([a-z]:[\\/][^"\r\n]+\.cmd)"?\s*$/i.exec(line)
      if (!launcher) fail("文档命令示例没有可核对的固定 npm/node/cmd 契约。")
      await checkLauncher(launcher[1])
    }
  }
}

/** 只读真实提交；不存在可由调用方传入的命令或测试排除项。 */
export async function runFirstDocumentVerification(input: DocumentVerificationInput): Promise<ReviewVerification[]> {
  const startedAt = new Date().toISOString()
  try {
    if (!FULL_HASH.test(input.baseCommit) || !FULL_HASH.test(input.headCommit)) fail("文档检查需要完整 commit hash。")
    const evidence = input.evidence
    if (evidence.truncated || evidence.warnings.length || !evidence.unifiedDiff ||
      evidence.baseCommit !== input.baseCommit || evidence.headCommit !== input.headCommit) {
      fail("文档检查只接受完整、无采集警告且绑定提交范围的差异。")
    }
    // 不采用通用 collector 过滤后的清单；raw Git 包含子模块、symlink、删除和所有越界路径。
    const parts = (await git(input.root, ["diff", "--no-ext-diff", "--no-textconv", "--raw", "-z", "--no-renames", input.baseCommit, input.headCommit])).split("\0")
    const actual: Array<{ path: string; status: string }> = []
    for (let index = 0; index < parts.length && parts[index]; index += 2) {
      const metadata = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(parts[index])
      const filePath = parts[index + 1]
      if (!metadata || !filePath || !FIRST_DOCUMENT_PATHS.some((allowed) => allowed === filePath) ||
        !["A", "M"].includes(metadata[3]) || metadata[2] !== "100644" ||
        (metadata[3] === "M" ? metadata[1] !== "100644" : metadata[1] !== "000000")) {
        fail("实际 Git 差异超出批准的普通 A/M 文档范围。")
      }
      actual.push({ path: filePath, status: metadata[3] })
    }
    if (!actual.length || actual.length !== evidence.changedFiles.length || actual.some((file) =>
      !evidence.changedFiles.some((candidate) => candidate.path === file.path && candidate.status === file.status && candidate.safeToExpand && !candidate.reason))) {
      fail("实际 Git 文件清单与可展开的文档证据不一致。")
    }
    const fullDiff: string[] = []
    for (const file of actual) {
      const document = await git(input.root, ["show", `${input.headCommit}:${file.path}`])
      if (Buffer.byteLength(document, "utf8") > MAX_DOCUMENT_BYTES || /[\0\uFFFD]/.test(document)) fail("文档过大、含二进制或损坏字符。")
      let contentToCheck = document
      if (file.path === "docs/status.md") {
        if (file.status !== "M") fail("状态入口必须保留既有内容并追加。")
        const original = await git(input.root, ["show", `${input.baseCommit}:${file.path}`])
        if (!document.startsWith(original)) fail("首个文档任务仅允许追加状态记录。")
        contentToCheck = document.slice(original.length)
        if (!contentToCheck.includes(input.taskId)) fail("状态追加记录必须包含真实工单编号。")
      }
      await checkReferences(input, file.path, contentToCheck)
      const diff = (await git(input.root, ["diff", "--no-ext-diff", "--no-textconv", "--unified=80", input.baseCommit, input.headCommit, "--", file.path])).trimEnd()
      if (!diff || /^(?:GIT binary patch|Binary files )/m.test(diff)) fail("文档差异必须有完整文本正文。")
      fullDiff.push(`### ${file.status} ${file.path}\n${diff}`)
    }
    if (fullDiff.join("\n\n") !== evidence.unifiedDiff ||
      (await git(input.root, ["diff", "--no-ext-diff", "--no-textconv", "--stat", input.baseCommit, input.headCommit])).trimEnd() !== evidence.diffStat) {
      fail("文档快照 diff/stat 与完整 Git 差异不一致。")
    }
    return [{ commandId: "dcos:first-document-diff-links-examples", label: "首个文档任务：Git 差异、引用与示例契约（非全库测试）", exitCode: 0,
      startedAt, finishedAt: new Date().toISOString(), outputSummary: `PASS：${actual.map((file) => file.path).join("、")}；核对本地引用、npm 脚本和 cmd→mjs；未执行示例或网络可达性验证。` }]
  } catch (error) {
    return [{ commandId: "dcos:first-document-diff-links-examples", label: "首个文档任务：Git 差异、引用与示例契约（非全库测试）", exitCode: 1,
      startedAt, finishedAt: new Date().toISOString(), outputSummary: error instanceof Error ? error.message.slice(0, 500) : "文档检查失败。" }]
  }
}
