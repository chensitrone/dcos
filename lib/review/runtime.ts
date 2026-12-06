import "server-only"

import { execFile } from "node:child_process"
import path, { join } from "node:path"
import { promisify } from "node:util"

import projects from "@/data/projects.json"
import { courtBoardStore } from "@/lib/court-board-store"
import { collectCompleteFinalReviewDiffFromRoot, collectFinalReviewDiffFromRoot } from "@/lib/git-diff"
import { createReviewHandoffStore } from "@/lib/review/handoff-store"
import { createReviewQueueService, type ReviewQueueService } from "@/lib/review/queue"
import { getTaskExecutionLineage } from "@/lib/orchestration/orchestrator"
import { OrchestrationStore } from "@/lib/orchestration/store"
import {
  createReviewHandoffService,
  type ReviewHandoffService,
} from "@/lib/review/handoff-service"
import { createHermesReviewer } from "@/lib/review/hermes-reviewer"
import { buildReviewerSanitizedEnv, buildReviewerExtraArgs } from "@/lib/review/reviewer-credential"
import { buildDocumentAwareReviewPrompt } from "@/lib/review/document-prompt"
import {
  createReviewOrchestrator,
  type ReviewOrchestrator,
} from "@/lib/review/review-orchestrator"
import { createReviewRuntimePaths } from "@/lib/review/runtime-paths"
import { createReviewAuthorityService } from "@/lib/review-authority/apply"
import { ReviewVerdictStore } from "@/lib/review-authority/store"
import type { ReviewVerification } from "@/lib/review/types"
import { runFirstDocumentVerification } from "@/lib/review/document-verification"
import type { CourtBoardItem, Project } from "@/lib/types"

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 10_000
// Full Windows verification exceeds five minutes; keep a bounded machine-check budget.
const NPM_TIMEOUT_MS = 600_000
const MAX_OUTPUT_SUMMARY = 500

function npmInvocation(script: string): { command: string; args: string[] } {
  if (process.platform === "win32") {
    // Node 的 execFile 无法直接 spawn .cmd（EINVAL）；固定白名单脚本经 cmd.exe /c 调用，
    // 参数不含用户输入，Node 层仍保持 shell:false。
    return { command: "cmd.exe", args: ["/d", "/s", "/c", `npm run ${script}`] }
  }
  return { command: "npm", args: ["run", script] }
}

async function runGit(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", root, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    shell: false,
  })
  return String(stdout ?? "").trimEnd()
}

async function runGitAllowFailure(root: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  try {
    return { ok: true, output: await runGit(root, args) }
  } catch {
    return { ok: false, output: "" }
  }
}

function resolveProjectRoot(projectId: string): string | null {
  const project = (projects as Project[]).find((candidate) => candidate.id === projectId)
  if (!project) return null
  return path.resolve(project.projectLocalPath ?? project.path)
}

function resolveProjectId(root: string): string {
  const resolved = path.resolve(root)
  const project = (projects as Project[]).find((candidate) =>
    path.resolve(candidate.projectLocalPath ?? candidate.path) === resolved)
  return project?.id ?? "digital-court-os"
}

async function gitHead(root: string): Promise<string> {
  const value = (await runGit(root, ["rev-parse", "HEAD"])).split(/\r?\n/)[0] ?? ""
  if (!/^[0-9a-f]{40}$/i.test(value)) throw new Error("git HEAD 不是完整 40 位 hash。")
  return value
}

async function gitBranch(root: string): Promise<string> {
  const value = (await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"])).split(/\r?\n/)[0] ?? ""
  return value === "HEAD" ? "detached" : value
}

async function gitIsAncestor(root: string, base: string, head: string): Promise<boolean> {
  return (await runGitAllowFailure(root, ["merge-base", "--is-ancestor", base, head])).ok
}

async function gitCommits(
  root: string,
  base: string,
  head: string,
): Promise<Array<{ hash: string; committedAt: string; subject: string; parentCount: number }>> {
  const output = await runGit(root, ["log", "--format=%H%x00%cI%x00%P%x00%s", `${base}..${head}`])
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [hash = "", committedAt = "", parents = "", subject = ""] = line.split("\u0000")
      return {
        hash,
        committedAt,
        subject,
        parentCount: parents.split(/\s+/).filter(Boolean).length,
      }
    })
}

function porcelainPath(line: string): string {
  const raw = line.slice(3).trim()
  return (raw.includes(" -> ") ? raw.split(" -> ").pop() ?? raw : raw).replace(/\\/g, "/")
}

async function gitHasReviewedDirtyFiles(root: string, paths: string[]): Promise<boolean> {
  if (paths.length === 0) return false
  const output = await runGit(root, ["status", "--porcelain"])
  const dirty = new Set(output.split(/\r?\n/).filter(Boolean).map(porcelainPath))
  return paths.some((filePath) => dirty.has(filePath.replace(/\\/g, "/")))
}


const VERIFICATION_ENV_KEYS = new Set([
  'systemroot', 'windir', 'comspec', 'path', 'pathext', 'temp', 'tmp', 'userprofile',
  'localappdata', 'appdata', 'homedrive', 'homepath', 'home', 'number_of_processors',
  'processor_architecture', 'lang', 'lc_all',
])

/** Machine checks inherit OS essentials, never the server's credentials or capability/write flags. */
export function buildVerificationEnv(source: NodeJS.ProcessEnv = process.env, script = "test"): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: script === "build" ? "production" : "test",
    // Checks must not reload the server's .env credentials or rewrite its tsconfig.
    __NEXT_PROCESSED_ENV: "true",
    NEXT_TELEMETRY_DISABLED: "1",
    NEXT_PRIVATE_LOCAL_DEV: "",
    ...Object.fromEntries(Object.entries(source)
      .filter(([name, value]) => value !== undefined && VERIFICATION_ENV_KEYS.has(name.toLowerCase()))),
  }
  const python = source.DCOS_HERMES_STDIN_TEST_PYTHON?.trim()
  if (python) env.DCOS_HERMES_STDIN_TEST_PYTHON = python
  const inertPython = source.DCOS_INERT_TEST_PYTHON?.trim()
  const inertSha256 = source.DCOS_INERT_TEST_PYTHON_SHA256?.trim()
  if (script === "test" && inertPython && path.isAbsolute(inertPython)
    && inertSha256 && /^[a-f0-9]{64}$/i.test(inertSha256)) {
    env.DCOS_INERT_TEST_PYTHON = inertPython
    env.DCOS_INERT_TEST_PYTHON_SHA256 = inertSha256
  }
  return env
}

async function runVerification(root: string): Promise<ReviewVerification[]> {
  const scripts = ["validate:board", "typecheck", "lint", "test", "build"]
  const results: ReviewVerification[] = []
  for (const script of scripts) {
    const startedAt = new Date()
    const invocation = npmInvocation(script)
    try {
      const { stdout, stderr } = await execFileAsync(invocation.command, invocation.args, {
        cwd: root,
        env: buildVerificationEnv(process.env, script),
        timeout: NPM_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        shell: false,
      })
      results.push({
        commandId: script,
        label: script,
        exitCode: 0,
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        outputSummary: `${String(stdout ?? "").trim().slice(0, MAX_OUTPUT_SUMMARY)}${String(stderr ?? "").trim() ? `\nstderr: ${String(stderr).trim().slice(0, MAX_OUTPUT_SUMMARY)}` : ""}`,
      })
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error
        ? Number((error as { code?: unknown }).code ?? 1)
        : 1
      results.push({
        commandId: script,
        label: script,
        exitCode: Number.isInteger(code) && code !== 0 ? code : 1,
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        outputSummary: error instanceof Error ? error.message.slice(0, MAX_OUTPUT_SUMMARY) : "验证命令失败",
      })
    }
  }
  return results
}

const sharedHandoffStore = createReviewHandoffStore({
  paths: createReviewRuntimePaths(),
})

const sharedService: ReviewHandoffService = createReviewHandoffService({
  boardStore: courtBoardStore,
  handoffStore: sharedHandoffStore,
  resolveProjectRoot,
  collectEvidence: async ({ root, baseCommit, headCommit, profile }) =>
    (profile === "first-document" ? collectFinalReviewDiffFromRoot : collectCompleteFinalReviewDiffFromRoot)({
      projectId: resolveProjectId(root),
      root,
      range: { baseCommit, headCommit },
    }),
  runVerification,
  runDocumentVerification: runFirstDocumentVerification,
  git: {
    head: gitHead,
    branch: gitBranch,
    isAncestor: gitIsAncestor,
    commits: gitCommits,
    hasReviewedDirtyFiles: gitHasReviewedDirtyFiles,
  },
  now: () => new Date(),
})

/**
 * 服务端组合根：同一进程内共享同一组 Promise 队列（court-board + 运行态）。
 */
export function getReviewHandoffService(): ReviewHandoffService {
  return sharedService
}

const sharedReviewQueueService = createReviewQueueService({
  boardStore: courtBoardStore,
  handoffStore: sharedHandoffStore,
  now: () => new Date(),
})

export function getReviewQueueService(): ReviewQueueService {
  return sharedReviewQueueService
}

function buildReviewPrompt({ handoff, item }: { handoff: import("@/lib/review/types").ReviewHandoff; item: CourtBoardItem }): string {
  return buildDocumentAwareReviewPrompt(handoff.snapshot, item)
}

const sharedAuthority = createReviewAuthorityService({
  verdicts: new ReviewVerdictStore(join(process.cwd(), "data", "review_verdicts")),
})

// DCOS-REVIEW-FAILURE-DOMAIN-1:reviewer credential isolation(process-level)。
// reviewer 用 sanitized env(credential B,无 executor credential)+ --ignore-user-config。
const reviewerIsolation = buildReviewerSanitizedEnv({ keep: ["HERMES_REVIEW_COMMAND", "HERMES_REVIEW_TRANSPORT", "HERMES_REVIEW_PYTHON"] })
const reviewerArgs = buildReviewerExtraArgs()

const sharedOrchestrator: ReviewOrchestrator = createReviewOrchestrator({
  boardStore: courtBoardStore,
  handoffStore: sharedHandoffStore,
  reviewer: createHermesReviewer({
    env: reviewerIsolation.env,
    extraArgs: reviewerArgs,
  }),
  buildPrompt: buildReviewPrompt,
  runtimeName: "Hermes",
  model: process.env.DCOS_REVIEW_MODEL?.trim() || "DeepSeek V4 Flash",
  now: () => new Date(),
  // DCOS-INDEPENDENT-REVIEW-RUNTIME-1:durable verdict authority。
  // DCOS-REVIEW-FAILURE-DOMAIN-1:reviewer 已用 sanitized env(credential B,无 executor credential)。
  // reviewerRuntimeId 如实声明:reviewer=Hermes;credential 域与 executor 分离为 process-level;
  // host/failure-domain 仍同宿主 → PARTIAL(见审计)。
  authority: sharedAuthority,
  reviewerId: "censorate",
  reviewerRuntimeId: "hermes",
  resolveEvidenceDigest: (handoff) => handoff.snapshot.diffSha256,
  resolveExecutionIdentity: async (taskId) => {
    // 从 orchestration lineage 解析真实 executionId(verdict 绑定链);找不到时 snapshot 级 identity。
    try {
      const orch = await getTaskExecutionLineage(
        new OrchestrationStore(join(process.cwd(), "data", "orchestration")),
        taskId,
      )
      const executionId = orch?.currentExecutionId ?? taskId + "-snapshot"
      return { executionId, operationId: executionId }
    } catch {
      return { executionId: taskId + "-snapshot", operationId: taskId + "-snapshot" }
    }
  },
})

export function getReviewOrchestrator(): ReviewOrchestrator {
  return sharedOrchestrator
}
