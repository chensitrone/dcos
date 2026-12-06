import "server-only"

import { spawn as nodeSpawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { win32 } from "node:path"
import { StringDecoder } from "node:string_decoder"

import { COMPLETE_FINAL_REVIEW_PROMPT_LIMITS } from "@/lib/review/input-limits"
import type { PreflightDiagnostics, PreflightStage } from "@/lib/review/types"

const MAX_PROMPT_CHARACTERS = 24_000
const MAX_STDIN_PROMPT_CHARACTERS = COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters
const MAX_STDIN_PROMPT_BYTES = COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.utf8Bytes
const MAX_OUTPUT_CHARACTERS = 200_000
const MAX_BUFFER_BYTES = 8 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 300_000
const PREFLIGHT_TIMEOUT_MS = 30_000
const CLEANUP_TIMEOUT_MS = 2_000
const MAX_COUNT = Number.MAX_SAFE_INTEGER

type FailureCode = "VALIDATION_FAILED" | "SPAWN_FAILED" | "TIMEOUT" | "STDIN_FAILED" | "OUTPUT_LIMIT"
  | "EARLY_CLOSE" | "ABORTED" | "EXIT_FAILED" | "CHECK_FAILED" | "DIAGNOSTIC_SAVE_FAILED"
  | "UNEXPECTED" | "CLEANUP_UNCONFIRMED"

const FAILURE_MESSAGES: Record<FailureCode, string> = {
  VALIDATION_FAILED: "Hermes 审查参数无效。",
  SPAWN_FAILED: "Hermes 子进程启动失败。",
  TIMEOUT: "Hermes 子进程超时。",
  STDIN_FAILED: "Hermes stdin 写入失败。",
  OUTPUT_LIMIT: "Hermes 输出超过缓冲上限。",
  EARLY_CLOSE: "Hermes 在完整 stdin 写入完成前提前结束。",
  ABORTED: "Hermes 审查已取消。",
  EXIT_FAILED: "Hermes 子进程退出检查失败。",
  CHECK_FAILED: "Hermes 预检失败，拒绝启动御史审查（fail-closed）。",
  DIAGNOSTIC_SAVE_FAILED: "Hermes 预检诊断保存失败。",
  UNEXPECTED: "Hermes 子进程发生异常。",
  CLEANUP_UNCONFIRMED: "Hermes 子进程收尾未确认。",
}

const SAFE_SIGNALS = new Set([
  "SIGABRT", "SIGALRM", "SIGBREAK", "SIGBUS", "SIGCHLD", "SIGCONT", "SIGFPE", "SIGHUP",
  "SIGILL", "SIGINT", "SIGIO", "SIGIOT", "SIGKILL", "SIGPIPE", "SIGPOLL", "SIGPROF",
  "SIGPWR", "SIGQUIT", "SIGSEGV", "SIGSTKFLT", "SIGSTOP", "SIGSYS", "SIGTERM", "SIGTRAP",
  "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGUNUSED", "SIGURG", "SIGUSR1", "SIGUSR2", "SIGVTALRM",
  "SIGWINCH", "SIGXCPU", "SIGXFSZ",
])

// Keep the installed top-level oneshot entry point. The large prompt never
// crosses Windows argv; it is inserted into Python's in-memory argv only.
const PYTHON_STDIN_BRIDGE = `import sys
args = sys.argv[2:]
if args and args[0] == "--oneshot":
    try:
        payload = sys.stdin.buffer.read(${MAX_STDIN_PROMPT_BYTES + 1})
        if len(payload) > ${MAX_STDIN_PROMPT_BYTES}:
            raise ValueError("prompt exceeds UTF-8 byte limit")
        prompt = payload.decode("utf-8", errors="strict")
        if not prompt.strip() or len(prompt) > ${MAX_STDIN_PROMPT_CHARACTERS}:
            raise ValueError("empty or oversized prompt")
    except (OSError, UnicodeError, ValueError) as error:
        print("DCOS stdin prompt rejected: " + str(error), file=sys.stderr)
        sys.exit(2)
    args = [args[0], prompt, *args[1:]]
sys.argv = [sys.argv[1], *args]
from hermes_cli.main import main
main()
`

export class HermesReviewerError extends Error {
  readonly failureCode: FailureCode
  readonly diagnostics?: PreflightDiagnostics
  readonly cleanupUnconfirmed: boolean

  constructor(message: string, failureCode: FailureCode = "VALIDATION_FAILED", diagnostics?: PreflightDiagnostics, cleanupUnconfirmed = false) {
    super(message)
    this.name = "HermesReviewerError"
    this.failureCode = failureCode
    this.diagnostics = diagnostics ? copyDiagnostics(diagnostics) : undefined
    this.cleanupUnconfirmed = cleanupUnconfirmed
  }
}

export type HermesReviewerGuardCode = "review-cleanup-unconfirmed" | "review-already-running"

const GUARD_MESSAGES: Record<HermesReviewerGuardCode, string> = {
  "review-cleanup-unconfirmed": "该工单存在未确认清理的审查进程，已停止启动新审查。",
  "review-already-running": "该工单已有运行中的审查，已停止重复启动。",
}

/** Explicitly trusted application guards; no caller-provided text is retained. */
export class HermesReviewerGuardError extends Error {
  readonly code: HermesReviewerGuardCode
  readonly status = 409

  constructor(code: HermesReviewerGuardCode) {
    if (!Object.prototype.hasOwnProperty.call(GUARD_MESSAGES, code)) {
      throw new HermesReviewerError(FAILURE_MESSAGES.VALIDATION_FAILED)
    }
    super(GUARD_MESSAGES[code])
    this.name = "HermesReviewerGuardError"
    this.code = code
  }
}

export type HermesRunContext = {
  attemptId: string
  onDiagnostic: (diagnostics: PreflightDiagnostics) => Promise<void>
  beforeSpawn?: () => Promise<void>
}

export type HermesReviewer = {
  run(prompt: string, context?: HermesRunContext): Promise<string>
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { shell: boolean; windowsHide: boolean; env?: Record<string, string | undefined> },
) => unknown

type MinimalChild = {
  pid?: number
  stdin?: {
    on(event: "error" | "close" | "finish", listener: (...args: never[]) => void): unknown
    end(chunk: Buffer, callback: (error?: Error | null) => void): unknown
  } | null
  stdout: { on(event: "data", listener: (chunk: Buffer) => void): unknown }
  stderr: { on(event: "data", listener: (chunk: Buffer) => void): unknown }
  on(event: "spawn" | "error" | "exit" | "close", listener: (...args: never[]) => void): unknown
  kill?: () => boolean
}

type RunResult = { exitCode: number | null; signalPresent: boolean; stdout: string; stderr: string }
type HermesTransport = { command: string; prefix: string[]; pythonStdin: boolean }
const stageStartedMonotonic = new WeakMap<PreflightStage, number>()

function copyDiagnostics(diagnostics: PreflightDiagnostics): PreflightDiagnostics {
  return { ...diagnostics, stages: diagnostics.stages.map((stage) => ({ ...stage })) }
}

function newStage(phase: PreflightStage["phase"]): PreflightStage {
  const stage: PreflightStage = {
    phase, state: "running", startedAt: new Date().toISOString(), finishedAt: null, elapsedMs: null,
    pid: null, spawnObserved: false, terminationRequested: false, killRequestResult: "not_requested",
    exitObserved: false, closeObserved: false, exitCode: null, signal: null, cleanupState: "not_spawned",
    failureCode: null, stdoutBytes: 0, stderrBytes: 0, stdoutCapturedBytes: 0, stderrCapturedBytes: 0,
    stdoutOmittedBytes: 0, stderrOmittedBytes: 0, stdoutLimited: false, stderrLimited: false,
    utf8TailMask: 0, checksMask: 0, countsSaturated: false,
  }
  stageStartedMonotonic.set(stage, performance.now())
  return stage
}

function finishStage(stage: PreflightStage, failureCode: FailureCode | null) {
  stage.finishedAt = new Date().toISOString()
  const elapsed = performance.now() - stageStartedMonotonic.get(stage)!
  stage.elapsedMs = Math.min(MAX_COUNT, Math.max(0, Math.floor(elapsed)))
  stage.failureCode = failureCode
  stage.state = stage.cleanupState === "exit_only" || stage.cleanupState === "unconfirmed"
    ? "cleanup_unconfirmed" : failureCode ? "failed" : "passed"
}

function safeExitCode(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 0x7fffffff ? value : null
}

// A partial final code point is counted as captured bytes, but never fabricated
// into a replacement character in the captured text.
function hasUtf8Tail(tail: Buffer): boolean {
  if (!tail.length) return false
  let index = tail.length - 1
  while (index >= 0 && (tail[index] & 0xc0) === 0x80) index--
  if (index < 0) return false
  const first = tail[index]
  const needed = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 1
  return tail.length - index < needed
}

function validateCommand(command: string | undefined): string {
  if (!command?.trim()) throw new HermesReviewerError("HERMES_REVIEW_COMMAND 未配置，拒绝启动御史审查。")
  if (/[\r\n\0]/.test(command)) throw new HermesReviewerError("HERMES_REVIEW_COMMAND 不能包含换行或 NUL。")
  if (command.includes("{prompt}")) {
    throw new HermesReviewerError("HERMES_REVIEW_COMMAND 不允许包含 {prompt} 占位符，固定参数由服务端追加。")
  }
  if (/\s/.test(command.trim())) {
    throw new HermesReviewerError("HERMES_REVIEW_COMMAND 只能是单个可执行路径，不能携带命令行参数。")
  }
  return command.trim()
}

function resolveTransport(env: Record<string, string | undefined>): HermesTransport {
  const command = validateCommand(env.HERMES_REVIEW_COMMAND)
  const mode = env.HERMES_REVIEW_TRANSPORT
  if (mode === undefined || mode === "argv") return { command, prefix: [], pythonStdin: false }
  if (mode !== "python-stdin") throw new HermesReviewerError("未知 HERMES_REVIEW_TRANSPORT，拒绝启动御史审查。")
  const python = env.HERMES_REVIEW_PYTHON
  if (!python || python !== python.trim() || /[\r\n\0]/.test(python)
    || !win32.isAbsolute(python) || win32.basename(python).toLowerCase() !== "python.exe"
    || !win32.isAbsolute(command) || win32.basename(command).toLowerCase() !== "hermes.exe"
    || win32.normalize(win32.dirname(python)).toLowerCase() !== win32.normalize(win32.dirname(command)).toLowerCase()) {
    throw new HermesReviewerError("HERMES_REVIEW_PYTHON 必须显式指定与 hermes.exe 同一安装目录的绝对 python.exe 路径。")
  }
  return { command: python, prefix: ["-c", PYTHON_STDIN_BRIDGE, command], pythonStdin: true }
}

function runSubprocess(
  spawnFn: SpawnFn,
  command: string,
  args: string[],
  timeoutMs: number,
  env?: Record<string, string | undefined>,
  stdinPayload?: Buffer,
  stage: PreflightStage = newStage("help"),
  lifecycleSignal?: AbortSignal,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    let failureCode: FailureCode | null = null
    let stdinFinished = stdinPayload === undefined
    let signalPresent = false
    let stdoutTail = Buffer.alloc(0)
    let stderrTail = Buffer.alloc(0)
    const stdoutDecoder = new StringDecoder("utf8")
    const stderrDecoder = new StringDecoder("utf8")
    let child: MinimalChild | undefined
    let timer: ReturnType<typeof setTimeout> | undefined = undefined
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined

    const settle = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(cleanupTimer)
      lifecycleSignal?.removeEventListener("abort", onAbort)
      if (hasUtf8Tail(stdoutTail)) stage.utf8TailMask |= 1
      else stdout += stdoutDecoder.end()
      if (hasUtf8Tail(stderrTail)) stage.utf8TailMask |= 2
      else stderr += stderrDecoder.end()
      finishStage(stage, failureCode)
      if (failureCode) reject(new HermesReviewerError(FAILURE_MESSAGES[failureCode], failureCode, undefined,
        stage.cleanupState === "exit_only" || stage.cleanupState === "unconfirmed"))
      else resolve({ exitCode: stage.exitCode, signalPresent, stdout, stderr })
    }

    const awaitCleanup = () => {
      if (cleanupTimer || settled) return
      clearTimeout(timer)
      cleanupTimer = setTimeout(() => {
        if (settled) return
        stage.cleanupState = stage.exitObserved ? "exit_only" : "unconfirmed"
        failureCode ??= "CLEANUP_UNCONFIRMED"
        settle()
      }, CLEANUP_TIMEOUT_MS)
    }

    const fail = (code: FailureCode) => {
      if (settled) return
      failureCode ??= code
      clearTimeout(timer)
      if (!child) {
        stage.cleanupState = "not_spawned"
        settle()
        return
      }
      if (!stage.exitObserved && !stage.closeObserved && !stage.terminationRequested) {
        stage.terminationRequested = true
        try {
          stage.killRequestResult = typeof child.kill !== "function" ? "unavailable"
            : child.kill() === true ? "accepted" : "refused"
        } catch {
          stage.killRequestResult = "threw"
        }
      }
      if (stage.closeObserved) settle()
      else awaitCleanup()
    }

    const onAbort = () => fail("ABORTED")
    if (lifecycleSignal?.aborted) {
      fail("ABORTED")
      return
    }
    lifecycleSignal?.addEventListener("abort", onAbort, { once: true })
    try {
      child = spawnFn(command, args, { shell: false, windowsHide: true, ...(env ? { env } : {}) }) as MinimalChild
      stage.cleanupState = "pending"
    } catch {
      fail("SPAWN_FAILED")
      return
    }
    timer = setTimeout(() => fail("TIMEOUT"), timeoutMs)

    const capture = (stream: "stdout" | "stderr", chunk: Buffer) => {
      if (settled) return
      if (!Buffer.isBuffer(chunk)) return fail("UNEXPECTED")
      const add = (left: number, right: number) => {
        if (right > MAX_COUNT - left) { stage.countsSaturated = true; return MAX_COUNT }
        return left + right
      }
      const bytesKey = stream === "stdout" ? "stdoutBytes" : "stderrBytes"
      const capturedKey = stream === "stdout" ? "stdoutCapturedBytes" : "stderrCapturedBytes"
      const omittedKey = stream === "stdout" ? "stdoutOmittedBytes" : "stderrOmittedBytes"
      const limitedKey = stream === "stdout" ? "stdoutLimited" : "stderrLimited"
      const kept = Math.min(chunk.length, MAX_BUFFER_BYTES - stage[capturedKey])
      stage[bytesKey] = add(stage[bytesKey], chunk.length)
      stage[capturedKey] = add(stage[capturedKey], kept)
      stage[omittedKey] = add(stage[omittedKey], chunk.length - kept)
      stage[limitedKey] ||= kept < chunk.length
      if (kept) {
        const part = chunk.subarray(0, kept)
        const previousTail = stream === "stdout" ? stdoutTail : stderrTail
        const tail = part.length >= 4 ? Buffer.from(part.subarray(part.length - 4))
          : Buffer.concat([previousTail, part]).subarray(-4)
        if (stream === "stdout") { stdout += stdoutDecoder.write(part); stdoutTail = tail }
        else { stderr += stderrDecoder.write(part); stderrTail = tail }
      }
      if (kept < chunk.length) fail("OUTPUT_LIMIT")
    }

    try {
      child.stdout.on("data", (chunk: Buffer) => capture("stdout", chunk))
      child.stderr.on("data", (chunk: Buffer) => capture("stderr", chunk))
      child.on("spawn", () => {
        if (settled) return
        stage.spawnObserved = true
        const pid = child?.pid
        stage.pid = typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff ? pid : null
      })
      child.on("error", () => fail("SPAWN_FAILED"))
      child.on("exit", (code, signal) => {
        if (settled) return
        stage.exitObserved = true
        stage.exitCode = safeExitCode(code)
        signalPresent ||= signal !== undefined && signal !== null
        stage.signal = typeof signal === "string" && SAFE_SIGNALS.has(signal) ? signal : null
        awaitCleanup()
      })
      child.on("close", (code, signal) => {
        if (settled) return
        stage.closeObserved = true
        stage.cleanupState = "closed"
        stage.exitCode = safeExitCode(code)
        signalPresent ||= signal !== undefined && signal !== null
        stage.signal = typeof signal === "string" && SAFE_SIGNALS.has(signal) ? signal : stage.signal
        if (!stdinFinished) failureCode ??= "EARLY_CLOSE"
        settle()
      })
    } catch {
      fail("UNEXPECTED")
      return
    }

    if (stdinPayload !== undefined) {
      const stdin = child.stdin
      if (!stdin || typeof stdin.end !== "function" || typeof stdin.on !== "function") {
        fail("STDIN_FAILED")
        return
      }
      try {
        stdin.on("error", () => fail("STDIN_FAILED"))
        stdin.on("close", () => { if (!stdinFinished) fail("STDIN_FAILED") })
        stdin.on("finish", () => { if (!settled) stdinFinished = true })
        stdin.end(stdinPayload, (error) => { if (error) fail("STDIN_FAILED") })
      } catch {
        fail("STDIN_FAILED")
      }
    }
  })
}

function runHermesSubprocess(
  spawnFn: SpawnFn,
  transport: HermesTransport,
  args: string[],
  timeoutMs: number,
  env: Record<string, string | undefined>,
  stage?: PreflightStage,
  lifecycleSignal?: AbortSignal,
): Promise<RunResult> {
  const usesPrompt = transport.pythonStdin && args[0] === "--oneshot"
  return runSubprocess(spawnFn, transport.command,
    [...transport.prefix, ...(usesPrompt ? [args[0], ...args.slice(2)] : args)], timeoutMs, env,
    transport.pythonStdin ? Buffer.from(usesPrompt ? args[1] : "", "utf8") : undefined, stage, lifecycleSignal)
}

type PreflightOutcome = {
  diagnostics: PreflightDiagnostics
  failureCode: FailureCode | null
  guardCode?: HermesReviewerGuardCode
}

async function saveDiagnostic(context: HermesRunContext | undefined, diagnostics: PreflightDiagnostics) {
  try {
    await context?.onDiagnostic(copyDiagnostics(diagnostics))
  } catch (error) {
    if (error instanceof HermesReviewerGuardError) throw new HermesReviewerGuardError(error.code)
    throw new HermesReviewerError(FAILURE_MESSAGES.DIAGNOSTIC_SAVE_FAILED, "DIAGNOSTIC_SAVE_FAILED", diagnostics)
  }
}

async function runPreflight(
  spawnFn: SpawnFn,
  transport: HermesTransport,
  env: Record<string, string | undefined>,
  diagnostics: PreflightDiagnostics,
  context?: HermesRunContext,
  lifecycleSignal?: AbortSignal,
): Promise<PreflightOutcome> {
  const phases: Array<{ phase: PreflightStage["phase"]; args: string[] }> = [
    { phase: "help", args: ["--help"] },
    { phase: "tools_list", args: ["tools", "list"] },
    { phase: "invalid_toolset", args: ["--oneshot", "DCOS preflight", "--toolsets", "__dcos_invalid__"] },
  ]
  for (const { phase, args } of phases) {
    const stage = newStage(phase)
    diagnostics.stages.push(stage)
    let failureCode: FailureCode | null = null
    let guardCode: HermesReviewerGuardCode | undefined
    try {
      await saveDiagnostic(context, diagnostics)
    } catch (error) {
      if (error instanceof HermesReviewerGuardError) {
        guardCode = error.code
        failureCode = "CHECK_FAILED"
      } else failureCode = "DIAGNOSTIC_SAVE_FAILED"
      finishStage(stage, failureCode)
    }
    if (!failureCode) {
      try {
        const result = await runHermesSubprocess(spawnFn, transport, args, PREFLIGHT_TIMEOUT_MS, env, stage, lifecycleSignal)
        const exitMatches = result.exitCode !== null && !result.signalPresent
          && (phase === "invalid_toolset" ? result.exitCode !== 0 : result.exitCode === 0)
        if (exitMatches) stage.checksMask |= 1
        if (phase === "help") {
          if (result.stdout.includes("--oneshot")) stage.checksMask |= 2
          if (result.stdout.includes("--toolsets")) stage.checksMask |= 4
        }
        if (phase === "tools_list" && result.stdout.includes("clarify")) stage.checksMask |= 8
        const expectedMask = phase === "help" ? 7 : phase === "tools_list" ? 9 : 1
        if (stage.checksMask !== expectedMask) failureCode = "CHECK_FAILED"
        finishStage(stage, failureCode)
      } catch (error) {
        failureCode = error instanceof HermesReviewerError ? error.failureCode : "UNEXPECTED"
        if (!stage.finishedAt) finishStage(stage, failureCode)
      }
    }
    try {
      await saveDiagnostic(context, diagnostics)
    } catch (error) {
      if (error instanceof HermesReviewerGuardError) {
        guardCode ??= error.code
        if (!failureCode) {
          failureCode = "CHECK_FAILED"
          finishStage(stage, failureCode)
        }
        return { diagnostics: copyDiagnostics(diagnostics), failureCode, guardCode }
      }
      // A transport failure keeps its first cause; a previously passed phase
      // cannot authorize the next process when its terminal save failed.
      if (!failureCode) {
        failureCode = "DIAGNOSTIC_SAVE_FAILED"
        finishStage(stage, failureCode)
      }
      return { diagnostics: copyDiagnostics(diagnostics), failureCode: "DIAGNOSTIC_SAVE_FAILED" }
    }
    if (failureCode) return { diagnostics: copyDiagnostics(diagnostics), failureCode, ...(guardCode ? { guardCode } : {}) }
  }
  return { diagnostics: copyDiagnostics(diagnostics), failureCode: null }
}

export function createHermesReviewer(options: {
  spawn?: SpawnFn
  env?: Record<string, string | undefined>
  timeoutMs?: number
  /** DCOS-REVIEW-FAILURE-DOMAIN-1:reviewer 独立参数(如 --ignore-user-config --provider B --model B)。 */
  extraArgs?: string[]
  /** Owner lifecycle only; deliberately independent of an HTTP request. */
  lifecycleSignal?: AbortSignal
} = {}): HermesReviewer {
  const spawnFn = options.spawn ?? ((nodeSpawn as unknown) as SpawnFn)
  const env = { ...(options.env ?? process.env) }
  const extraArgs = [...(options.extraArgs ?? [])]
  const lifecycleSignal = options.lifecycleSignal
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let preflightPromise: Promise<PreflightOutcome> | null = null
  let preflightFinished = false
  let originalRunId: string | null = null
  let originalAttemptId: string | null = null

  return {
    async run(prompt, context) {
      if (context && (typeof context.attemptId !== "string"
        || !/^[A-Za-z0-9._-]{1,64}$/.test(context.attemptId) || typeof context.onDiagnostic !== "function")) {
        throw new HermesReviewerError(FAILURE_MESSAGES.VALIDATION_FAILED)
      }
      const transport = resolveTransport(env)
      const limit = transport.pythonStdin ? MAX_STDIN_PROMPT_CHARACTERS : MAX_PROMPT_CHARACTERS
      if (typeof prompt !== "string" || !prompt.trim()) throw new HermesReviewerError("终审 Prompt 不能为空。")
      if (/[\uD800-\uDFFF]/u.test(prompt)) throw new HermesReviewerError("终审 Prompt 包含非法 UTF-16 surrogate，拒绝有损 UTF-8 转换。")
      if (prompt.length > limit) {
        throw new HermesReviewerError(`终审 Prompt 超过 ${limit} 字符上限。`)
      }
      if (Buffer.byteLength(prompt, "utf8") > MAX_STDIN_PROMPT_BYTES) throw new HermesReviewerError("终审 Prompt 超过 512KiB UTF-8 字节上限。")
      const runId = randomUUID()
      const source = preflightPromise ? preflightFinished ? "cached" : "joined" : "executed"
      if (!preflightPromise) {
        originalRunId = runId
        originalAttemptId = context?.attemptId ?? null
        const diagnostics: PreflightDiagnostics = {
          schemaVersion: 1, runId, source: "executed", sourceRunId: null, sourceAttemptId: null, stages: [],
        }
        // Retain both success and failure for the owner's entire lifetime.
        preflightPromise = runPreflight(spawnFn, transport, env, diagnostics, context, lifecycleSignal)
          .then((outcome) => { preflightFinished = true; return outcome })
      }
      const outcome = await preflightPromise
      const diagnostics: PreflightDiagnostics = source === "executed" ? copyDiagnostics(outcome.diagnostics) : {
        ...copyDiagnostics(outcome.diagnostics), runId, source,
        sourceRunId: originalRunId, sourceAttemptId: originalAttemptId,
      }
      if (source !== "executed") await saveDiagnostic(context, diagnostics)
      if (outcome.guardCode) throw new HermesReviewerGuardError(outcome.guardCode)
      if (outcome.failureCode) {
        throw new HermesReviewerError(FAILURE_MESSAGES[outcome.failureCode], outcome.failureCode, diagnostics,
          diagnostics.stages.some((stage) => stage.cleanupState === "exit_only" || stage.cleanupState === "unconfirmed"))
      }

      // DCOS-REVIEW-FAILURE-DOMAIN-1:reviewer 独立 credential/参数注入。
      // extraArgs(如 --ignore-user-config --provider B --model B)由调用方在 sanitized env 中提供,
      // 不拼进 command(validateCommand 禁止参数);env 已是隔离后的 reviewer env。
      // Recheck the durable owner guard after all preflight persistence. Its
      // application error belongs to the orchestrator, not the process runner.
      await context?.beforeSpawn?.()
      let result: RunResult
      try {
        result = await runHermesSubprocess(
          spawnFn, transport, ["--oneshot", prompt, "--toolsets", "clarify", ...extraArgs],
          timeoutMs, env, undefined, lifecycleSignal,
        )
      } catch (error) {
        const code = error instanceof HermesReviewerError ? error.failureCode : "UNEXPECTED"
        throw new HermesReviewerError(FAILURE_MESSAGES[code], code, diagnostics,
          error instanceof HermesReviewerError && error.cleanupUnconfirmed)
      }
      if (result.exitCode !== 0 || result.signalPresent) {
        throw new HermesReviewerError(FAILURE_MESSAGES.EXIT_FAILED, "EXIT_FAILED", diagnostics)
      }
      if (!result.stdout.trim()) throw new HermesReviewerError("Hermes 审查输出为空。", "CHECK_FAILED", diagnostics)
      if (result.stdout.length > MAX_OUTPUT_CHARACTERS) {
        throw new HermesReviewerError("Hermes 原始输出超过 200000 字符上限。", "OUTPUT_LIMIT", diagnostics)
      }
      return result.stdout
    },
  }
}
