import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { decisionProposalContent } from "@/lib/court-board-decision-contract"
import { createCourtBoardStore } from "@/lib/court-board-store"
import { collectFinalReviewDiffFromRoot } from "@/lib/git-diff"
import {
  assertFirstDocumentBinding,
  bindFirstDocumentDecision,
  DOCUMENT_VERIFICATION_WARNING,
  FIRST_DOCUMENT_DECISION_ID,
  FIRST_DOCUMENT_PROPOSAL_DIGEST,
  runFirstDocumentVerification,
} from "@/lib/review/document-verification"
import { createReviewHandoffService } from "@/lib/review/handoff-service"
import { createReviewHandoffStore } from "@/lib/review/handoff-store"
import { createReviewRuntimePaths } from "@/lib/review/runtime-paths"
import type { ReviewTaskContext } from "@/lib/review/types"
import type { CourtBoardItem, FinalReviewDiffInput } from "@/lib/types"

const execFileAsync = promisify(execFile)
const TASK = "TASK-FIRST-DOCUMENT-TEST"
const STATUS = "# Current status\n\nExisting status must remain.\n"
const QUICKSTART = "# Read session\n\n[Status](status.md#current-status)\n\n```cmd\nnpm run typecheck\n```\n"

function proposal(): CourtBoardItem {
  // 2026-10-09 受控读取 Board 中实际首提案的 canonical 字段；批准仅为本测试夹具。
  const item: CourtBoardItem = {
    id: FIRST_DOCUMENT_DECISION_ID, threadId: `THREAD-${FIRST_DOCUMENT_DECISION_ID}`, projectId: "digital-court-os", project: "DCOS",
    type: "question", status: "done", fromOfficialId: "workshop", toOfficialId: "secretariat",
    title: "首个受管小任务提案：本地读取会话使用说明（仅文档）",
    body: `目标：为已恢复的 DCOS 读取会话编写简短使用说明，作为首个受管小任务的候选；本记录仅申请此文档任务，不释放真实 Agent 接入或历史 R4。
负责人：工部 / Codex。风险：低。
允许路径：docs/dcos-read-session-quickstart.md；docs/status.md 只追加本任务验证和交接。
内容：使用专用 .cmd 启动、先完整退出 Codex、黑窗保持运行、重开流程、读取成功标准和 HTTP200/预验PASS不能替代真实任务闭环。
依赖：决策须有结构化审核通过证据；创建真实 execution task 并进入 in_progress；实施前绑定真实 sessionId/taskId，baseCommit由服务当时HEAD确定。
验收：操作说明与当前入口及真实17项目/1决策证据一致；无密钥/虚构任务Id/虚构执行结果；只改允许文档；提交含精确[真实taskId]标签；受审路径干净；完成权保留给御史台/中书令。
交审：当前服务固定运行validate:board/typecheck/lint/test/build，其中全库test包含暂停方向。先明确该门禁的合法处理方式；不运行暂停测试、不改排除项、不伪造验证结果。正式审查通过议事厅“开始御史审查”按钮。
执行边界：真实Local MVP Adapter当前ready=false、旧cap已过期且R4解除条件缺失。此次批准只允许治理准备及文档范围；真实执行须另满足原有准入，不能借本提案绕过。
不涉及：历史工单改状态、回填旧review context、改写历史提交、真实发布、Scheduler、Wrapper/research恢复、凭据持久化、push。
确认记录：该内容已以confirm=false完成预览；用户随后明确批准将此提案写入议事厅。该批准仅创建待裁定提案，不创建执行任务、不调用真实Agent、不启动正式审查。`,
    createdAt: "2026-10-09T01:00:00.000Z", updatedAt: "2026-10-09T02:00:00.000Z", comments: [],
  }
  item.decisionApproval = {
    schemaVersion: 1, authority: "authenticated_operator", verdict: "approved", rationale: "Approve documents.",
    decidedAt: item.updatedAt, sourceUpdatedAt: item.createdAt, idempotencyKey: "operator-document-test",
    proposalDigest: createHash("sha256").update(decisionProposalContent(item), "utf8").digest("hex"),
  }
  return item
}

function task(): CourtBoardItem {
  return {
    id: TASK, threadId: "thread-task", projectId: "digital-court-os", project: "DCOS", type: "task", status: "in_progress",
    fromOfficialId: "works", toOfficialId: "works", title: "Write read-session instructions", body: "First document task body",
    linkedTaskId: FIRST_DOCUMENT_DECISION_ID, createdAt: "2026-10-09T03:00:00.000Z", updatedAt: "2026-10-09T03:00:00.000Z", comments: [],
  }
}

describe("first document review verification", { timeout: 30_000 }, () => {
  let root: string
  let repository: string
  let base: string

  async function git(...args: string[]) {
    const result = await execFileAsync("git", ["-C", repository, ...args], { timeout: 10_000, windowsHide: true, shell: false })
    return String(result.stdout).trimEnd()
  }

  async function commit() {
    await git("add", "--all")
    await git("-c", "user.name=Document verifier test", "-c", "user.email=document-test@example.invalid", "commit", "-m", `docs: document fixture [${TASK}]`)
    return git("rev-parse", "HEAD")
  }

  async function documentCommit(content = QUICKSTART, status = `${STATUS}\nTask ${TASK}: checked documents.\n`) {
    await writeFile(path.join(repository, "docs", "dcos-read-session-quickstart.md"), content)
    await writeFile(path.join(repository, "docs", "status.md"), status)
    return commit()
  }

  async function evidence(head: string) {
    return collectFinalReviewDiffFromRoot({ projectId: "digital-court-os", root: repository, range: { baseCommit: base, headCommit: head } })
  }

  async function verify(head: string, diff?: FinalReviewDiffInput) {
    return runFirstDocumentVerification({ root: repository, baseCommit: base, headCommit: head, taskId: TASK, evidence: diff ?? await evidence(head) })
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "dcos-document-review-"))
    repository = path.join(root, "repository")
    await mkdir(path.join(repository, "docs"), { recursive: true })
    await mkdir(path.join(repository, "scripts"))
    await writeFile(path.join(repository, "docs", "status.md"), STATUS)
    await writeFile(path.join(repository, "scripts", "known.mjs"), "// Existing known command\n")
    await writeFile(path.join(repository, "package.json"), JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } }))
    await git("init")
    base = await commit()
    await writeFile(path.join(root, "court_board.json"), JSON.stringify([proposal(), task()]))
  }, 15_000)

  afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }, 15_000)

  function harness() {
    const boardStore = createCourtBoardStore({ filePath: path.join(root, "court_board.json"), backupDir: path.join(root, "backups") })
    const handoffStore = createReviewHandoffStore({ paths: createReviewRuntimePaths({ DCOS_RUNTIME_DIR: path.join(root, "runtime") }) })
    const runVerification = vi.fn(async () => [{ commandId: "test", label: "Root code gates", exitCode: 0,
      startedAt: "2026-10-09T04:00:00.000Z", finishedAt: "2026-10-09T04:01:00.000Z", outputSummary: "fixture only" }])
    const runDocumentVerification = vi.fn(runFirstDocumentVerification)
    const service = createReviewHandoffService({
      boardStore, handoffStore, resolveProjectRoot: (projectId) => projectId === "digital-court-os" ? repository : null,
      collectEvidence: ({ baseCommit, headCommit }) => collectFinalReviewDiffFromRoot({ projectId: "digital-court-os", root: repository, range: { baseCommit, headCommit } }),
      runVerification, runDocumentVerification,
      git: {
        head: () => git("rev-parse", "HEAD"), branch: () => git("rev-parse", "--abbrev-ref", "HEAD"), isAncestor: async () => true,
        commits: async (_root, from, head) => (await git("log", "--format=%H%x00%cI%x00%s", `${from}..${head}`)).split(/\r?\n/).filter(Boolean).map((line) => {
          const [hash, committedAt, subject] = line.split("\0")
          return { hash, committedAt, subject, parentCount: 1 }
        }),
        hasReviewedDirtyFiles: async (_root, paths) => (await git("status", "--porcelain", "--", ...paths)).length > 0,
      }, now: () => new Date("2026-10-09T04:00:00.000Z"),
    })
    const bind = () => service.bindContext({ sessionId: "session-doc", taskId: TASK, projectId: "digital-court-os", cwd: repository })
    return { service, bind, boardStore, handoffStore, runVerification, runDocumentVerification }
  }

  it("requires exact current operator approval, never legacy approval or a caller profile", () => {
    const item = task(), decision = proposal()
    expect(decision.decisionApproval?.proposalDigest).toBe(FIRST_DOCUMENT_PROPOSAL_DIGEST)
    expect(bindFirstDocumentDecision(item, [decision, item], "digital-court-os")).toMatchObject({ decisionId: FIRST_DOCUMENT_DECISION_ID })
    for (const bad of [
      { ...decision, decisionApproval: undefined, comments: [{ ts: decision.updatedAt, role: "operator", type: "审核" as const, verdict: "通过" as const, body: "legacy" }] },
      { ...decision, body: "edited approved proposal" },
      { ...decision, decisionApproval: { ...decision.decisionApproval!, verdict: "rejected" as const } },
      { ...decision, status: "needs_human" as const },
    ]) expect(() => bindFirstDocumentDecision(item, [bad, item], "digital-court-os")).toThrow("批准证据")
    expect(() => bindFirstDocumentDecision(item, [decision, item], "other-project")).toThrow("项目")
    expect(bindFirstDocumentDecision({ ...item, linkedTaskId: "OTHER-DECISION" }, [decision, item], "digital-court-os")).toBeUndefined()
  })

  it("rejects a same-id different proposal even with a new internally valid operator approval", () => {
    const item = task(), changed = { ...proposal(), body: "Approve a different implementation scope." }
    changed.decisionApproval = { ...changed.decisionApproval!, proposalDigest: createHash("sha256").update(decisionProposalContent(changed), "utf8").digest("hex") }
    expect(() => bindFirstDocumentDecision(item, [changed, item], "digital-court-os")).toThrow("固定提案")
  })

  it("binds identity while permitting normal execution comments and timestamps", () => {
    const item = task(), decision = proposal()
    const binding = bindFirstDocumentDecision(item, [decision, item], item.projectId)!
    const context: ReviewTaskContext = { schemaVersion: 1, sessionId: "s", taskId: TASK, projectId: item.projectId, repositoryRoot: repository,
      baseCommit: base, boundAt: decision.updatedAt, active: true, ...binding }
    const reported = { ...item, updatedAt: "2026-10-09T04:00:00.000Z", comments: [{ ts: item.updatedAt, role: "works", type: "汇报" as const, body: "Progress" }] }
    expect(() => assertFirstDocumentBinding(context, [decision, reported])).not.toThrow()
    for (const changed of [{ ...reported, body: "changed" }, { ...reported, toOfficialId: "other" }, { ...reported, linkedTaskId: "other" }]) {
      expect(() => assertFirstDocumentBinding(context, [decision, changed])).toThrow("绑定已变化")
    }
  })

  it("persists optional binding fields and continues to parse old contexts", async () => {
    const { bind, handoffStore } = harness()
    const context = await bind()
    await expect(handoffStore.getContext("session-doc")).resolves.toEqual(context)
    const { decisionId: _id, proposalDigest: _proposal, taskIdentityDigest: _task, ...legacy } = context
    void _id; void _proposal; void _task
    await expect(handoffStore.putContext({ ...legacy, sessionId: "legacy-session" })).resolves.toEqual({ ...legacy, sessionId: "legacy-session" })
    await expect(handoffStore.putContext({ ...context, proposalDigest: "short" })).rejects.toThrow("SHA256")
    await expect(handoffStore.putContext({ ...context, taskIdentityDigest: undefined })).rejects.toThrow("同时")
  })

  it("checks real docs and records explicit document scope without running code gates", async () => {
    const { service, bind, runVerification, runDocumentVerification } = harness()
    const context = await bind()
    const head = await documentCommit()
    const prepared = await service.prepareSnapshot({ sessionId: "session-doc", taskId: TASK, headCommit: head })
    expect(context.baseCommit).toBe(base)
    expect(prepared.handoff.snapshot.verification).toEqual([expect.objectContaining({ commandId: "dcos:first-document-diff-links-examples", exitCode: 0 })])
    expect(prepared.handoff.snapshot.warnings).toContain(DOCUMENT_VERIFICATION_WARNING)
    expect(runVerification).not.toHaveBeenCalled()
    expect(runDocumentVerification).toHaveBeenCalledOnce()
    const rebound = await bind()
    expect(rebound.baseCommit).toBe(base)
    expect(rebound).toEqual(context)
    const submitted = await service.submitHandoff({ sessionId: "session-doc", taskId: TASK, snapshotId: prepared.handoff.snapshot.snapshotId })
    expect(submitted.item.status).toBe("review_pending")
    expect(submitted.item.comments?.at(-1)?.body).toContain("非全库测试")
    expect(runVerification).not.toHaveBeenCalled()
  })

  it("rechecks repeated and concurrent prepares while preserving the first immutable snapshot", async () => {
    const { service, bind, runDocumentVerification } = harness()
    await bind()
    const head = await documentCommit()
    const input = { sessionId: "session-doc", taskId: TASK, headCommit: head }
    const concurrent = await Promise.all([service.prepareSnapshot(input), service.prepareSnapshot(input)])
    expect(concurrent.filter((result) => !result.reused)).toHaveLength(1)
    expect(concurrent[0].handoff).toEqual(concurrent[1].handoff)
    const repeated = await service.prepareSnapshot(input)
    expect(repeated.reused).toBe(true)
    expect(repeated.handoff).toEqual(concurrent[0].handoff)
    expect(runDocumentVerification).toHaveBeenCalledTimes(3)
    const currentChecks = await Promise.all(runDocumentVerification.mock.results.map((result) => result.value))
    expect(new Set(currentChecks.map((checks) => checks[0].startedAt)).size).toBeGreaterThan(1)
  })

  it("rejects submit when successful checks change command identity or label after prepare", async () => {
    const { service, bind, boardStore, handoffStore, runDocumentVerification } = harness()
    await bind()
    const head = await documentCommit()
    const prepared = await service.prepareSnapshot({ sessionId: "session-doc", taskId: TASK, headCommit: head })
    const submitInput = { sessionId: "session-doc", taskId: TASK, snapshotId: prepared.handoff.snapshot.snapshotId }
    for (const change of [{ commandId: "different-command-scope" }, { label: "different-successful-label" }]) {
      runDocumentVerification.mockImplementationOnce(async (input) => (await runFirstDocumentVerification(input)).map((check) => ({ ...check, ...change })))
      await expect(service.submitHandoff(submitInput)).rejects.toMatchObject({ code: "review-evidence-mismatch" })
      const currentTask = (await boardStore.read()).find((item) => item.id === TASK)!
      expect(currentTask.status).toBe("in_progress")
      expect(currentTask.comments).toEqual([])
      expect(await handoffStore.getHandoff(submitInput.snapshotId)).toEqual(prepared.handoff)
    }
  })

  it("submits after a fresh successful recheck while keeping frozen times and output", async () => {
    const { service, bind, handoffStore, runDocumentVerification } = harness()
    await bind()
    const head = await documentCommit()
    const prepared = await service.prepareSnapshot({ sessionId: "session-doc", taskId: TASK, headCommit: head })
    runDocumentVerification.mockImplementationOnce(async (input) => (await runFirstDocumentVerification(input)).map((check) => ({ ...check, outputSummary: "Fresh successful output differs from frozen output." })))
    const submitted = await service.submitHandoff({ sessionId: "session-doc", taskId: TASK, snapshotId: prepared.handoff.snapshot.snapshotId })
    const checks = await Promise.all(runDocumentVerification.mock.results.map((result) => result.value))
    expect(checks[0][0].startedAt).not.toBe(checks[1][0].startedAt)
    expect(checks[0][0].outputSummary).not.toBe(checks[1][0].outputSummary)
    expect(submitted.item.status).toBe("review_pending")
    expect((await handoffStore.getHandoff(prepared.handoff.snapshot.snapshotId))?.snapshot).toEqual(prepared.handoff.snapshot)
  })

  it("does not reuse a same-head snapshot when identity or current verification changes", async () => {
    const { service, bind, boardStore, handoffStore, runDocumentVerification } = harness()
    await bind()
    const head = await documentCommit()
    const input = { sessionId: "session-doc", taskId: TASK, headCommit: head }
    const prepared = await service.prepareSnapshot(input)
    await boardStore.update((items) => ({ next: items.map((item) => item.id === TASK ? { ...item, title: "Changed after freeze" } : item), result: undefined }))
    await expect(service.prepareSnapshot(input)).rejects.toThrow("绑定已变化")
    await boardStore.update((items) => ({ next: items.map((item) => item.id === TASK ? task() : item), result: undefined }))
    runDocumentVerification.mockImplementationOnce(async (verificationInput) => (await runFirstDocumentVerification(verificationInput)).map((check) => ({ ...check, exitCode: 1 })))
    await expect(service.prepareSnapshot(input)).rejects.toMatchObject({ code: "review-verification-failed" })
    runDocumentVerification.mockImplementationOnce(async (verificationInput) => (await runFirstDocumentVerification(verificationInput)).map((check) => ({ ...check, commandId: "different-command-scope" })))
    await expect(service.prepareSnapshot(input)).rejects.toMatchObject({ code: "review-evidence-mismatch" })
    expect(await handoffStore.getHandoff(prepared.handoff.snapshot.snapshotId)).toEqual(prepared.handoff)
  })

  it("rejects unapproved and already dirty document work before context binding", async () => {
    const { bind, boardStore } = harness()
    await writeFile(path.join(repository, "docs", "dcos-read-session-quickstart.md"), QUICKSTART)
    await expect(bind()).rejects.toMatchObject({ code: "review-context-invalid" })
    await rm(path.join(repository, "docs", "dcos-read-session-quickstart.md"))
    await boardStore.update((items) => ({ next: items.map((item) => item.id === FIRST_DOCUMENT_DECISION_ID ? { ...item, decisionApproval: undefined } : item), result: undefined }))
    await expect(bind()).rejects.toMatchObject({ code: "review-context-invalid" })
  })

  it("does not upgrade an old active context after implementation", async () => {
    const { bind, handoffStore } = harness()
    await handoffStore.putContext({ schemaVersion: 1, sessionId: "session-doc", taskId: TASK, projectId: "digital-court-os", repositoryRoot: repository,
      baseCommit: base, boundAt: "2026-10-09T03:00:00.000Z", active: true })
    await expect(bind()).rejects.toThrow("事后降级")
  })

  it("keeps legacy contexts on the original code verification path", async () => {
    const { service, handoffStore, runVerification, runDocumentVerification } = harness()
    await handoffStore.putContext({ schemaVersion: 1, sessionId: "session-doc", taskId: TASK, projectId: "digital-court-os", repositoryRoot: repository,
      baseCommit: base, boundAt: "2026-10-09T03:00:00.000Z", active: true })
    const head = await documentCommit()
    await service.prepareSnapshot({ sessionId: "session-doc", taskId: TASK, headCommit: head })
    expect(runVerification).toHaveBeenCalledOnce()
    expect(runDocumentVerification).not.toHaveBeenCalled()
  })

  it("revalidates task identity before prepare and before the submit transaction", async () => {
    const { service, bind, boardStore } = harness()
    await bind()
    const head = await documentCommit()
    await boardStore.update((items) => ({ next: items.map((item) => item.id === TASK ? { ...item, body: "changed task" } : item), result: undefined }))
    await expect(service.prepareSnapshot({ sessionId: "session-doc", taskId: TASK, headCommit: head })).rejects.toThrow("绑定已变化")
    await boardStore.update((items) => ({ next: items.map((item) => item.id === TASK ? task() : item), result: undefined }))
    const prepared = await service.prepareSnapshot({ sessionId: "session-doc", taskId: TASK, headCommit: head })
    await boardStore.update((items) => ({ next: items.map((item) => item.id === FIRST_DOCUMENT_DECISION_ID ? { ...item, body: "changed approval" } : item), result: undefined }))
    await expect(service.submitHandoff({ sessionId: "session-doc", taskId: TASK, snapshotId: prepared.handoff.snapshot.snapshotId })).rejects.toThrow("批准证据")
    expect((await boardStore.read()).find((item) => item.id === TASK)?.status).toBe("in_progress")
  })

  it("refuses a ready snapshot when the task changes during document verification", async () => {
    const { service, bind, boardStore, handoffStore, runDocumentVerification } = harness()
    await bind()
    const head = await documentCommit()
    runDocumentVerification.mockImplementationOnce(async (input) => {
      const results = await runFirstDocumentVerification(input)
      await boardStore.update((items) => ({ next: items.map((item) => item.id === TASK ? { ...item, title: "Changed during check" } : item), result: undefined }))
      return results
    })
    await expect(service.prepareSnapshot({ sessionId: "session-doc", taskId: TASK, headCommit: head })).rejects.toThrow("绑定已变化")
    expect(await handoffStore.listHandoffs()).toEqual([])
  })

  it("rejects omitted unsafe changes even when the generic collector filters the path", async () => {
    await mkdir(path.join(repository, "dist"))
    await writeFile(path.join(repository, "dist", "hidden.js"), "hidden code")
    const head = await documentCommit()
    const diff = await evidence(head)
    expect(diff.changedFiles.map((file) => file.path)).not.toContain("dist/hidden.js")
    expect(await verify(head, diff)).toEqual([expect.objectContaining({ exitCode: 1, outputSummary: expect.stringContaining("超出批准") })])
  })

  it("rejects truncation, unsafe or missing files and partial diff snapshots", async () => {
    const head = await documentCommit()
    const diff = await evidence(head)
    for (const modified of [
      { ...diff, truncated: true }, { ...diff, warnings: ["collector failed"] }, { ...diff, changedFiles: diff.changedFiles.slice(1) },
      { ...diff, changedFiles: diff.changedFiles.map((file) => ({ ...file, safeToExpand: false })) }, { ...diff, unifiedDiff: diff.unifiedDiff!.slice(0, 20) },
    ]) expect((await verify(head, modified))[0].exitCode).toBe(1)
  })

  it("rejects status replacement and records missing the actual task id", async () => {
    const replaced = await documentCommit(QUICKSTART.replace("#current-status", ""), `# Replaced status\n${TASK}`)
    expect((await verify(replaced))[0].outputSummary).toContain("仅允许追加")
    const noTask = await documentCommit(QUICKSTART, `${STATUS}\nAnonymous document update.\n`)
    expect((await verify(noTask))[0].outputSummary).toContain("真实工单")
  })

  it("rejects missing links, anchors, npm commands and unsupported shell examples", async () => {
    for (const invalid of [
      "[Missing](missing.md)", "[Missing anchor](status.md#missing)", "```cmd\nnpm run missing\n```",
      "```cmd\nnode scripts/missing.mjs\n```", "```powershell\nRemove-Item -Recurse .\n```",
      "```cmd\nnpm run typecheck && echo bypass\n```",
    ]) {
      const head = await documentCommit(`# Read session\n\n${invalid}\n`)
      expect((await verify(head))[0].exitCode).toBe(1)
    }
  })

  it("rejects executable document mode and symlink object mode", async () => {
    await documentCommit()
    await git("update-index", "--chmod=+x", "docs/dcos-read-session-quickstart.md")
    await git("-c", "user.name=Document verifier test", "-c", "user.email=document-test@example.invalid", "commit", "-m", `docs: executable mode [${TASK}]`)
    const executable = await git("rev-parse", "HEAD")
    expect((await verify(executable))[0].outputSummary).toContain("普通 A/M")
    const blob = await git("hash-object", "-w", "docs/dcos-read-session-quickstart.md")
    await git("update-index", "--cacheinfo", `120000,${blob},docs/dcos-read-session-quickstart.md`)
    await git("-c", "user.name=Document verifier test", "-c", "user.email=document-test@example.invalid", "commit", "-m", `docs: symlink mode [${TASK}]`)
    const symbolic = await git("rev-parse", "HEAD")
    expect((await verify(symbolic))[0].outputSummary).toContain("普通 A/M")
  })

  it("checks a real cmd-to-mjs reference without executing either file", async () => {
    if (process.platform !== "win32") return
    const launcher = path.join(root, "Read session.cmd")
    await writeFile(launcher, '@echo off\nnode "%~dp0read-session.mjs" --launch\n')
    await writeFile(path.join(root, "read-session.mjs"), 'throw new Error("must never execute")\n')
    const head = await documentCommit(`# Read session\n\n\`${launcher}\`\n\n\`\`\`powershell\n& "${launcher}"\n\`\`\`\n`)
    expect((await verify(head))[0].exitCode).toBe(0)
    await rm(path.join(root, "read-session.mjs"))
    expect((await verify(head))[0].exitCode).toBe(1)
    expect(await readFile(launcher, "utf8")).toContain("--launch")
  })
})
