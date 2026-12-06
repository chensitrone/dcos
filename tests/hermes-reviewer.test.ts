import { EventEmitter } from "node:events"
import { spawn as nodeSpawn } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createHermesReviewer, HermesReviewerError, HermesReviewerGuardError } from "@/lib/review/hermes-reviewer"
import { COMPLETE_FINAL_REVIEW_PROMPT_LIMITS } from "@/lib/final-review-prompt"
import { createReviewHandoffStore, parsePreflightDiagnostics } from "@/lib/review/handoff-store"
import { createReviewRuntimePaths } from "@/lib/review/runtime-paths"
import type { PreflightDiagnostics, PreflightStage, ReviewHandoff } from "@/lib/review/types"

const VALID_OUTPUT = JSON.stringify({
  schemaVersion: 1,
  snapshotId: "SNAP-1",
  verdict: "approved",
  summary: "证据充分。",
  evidence: [{ file: "lib/value.ts", claim: "测试通过。" }],
  risks: [],
  requiredFixes: [],
  suggestions: [],
})

type FakeBehavior = {
  exitCode?: number | null
  signal?: string | null
  pid?: number
  spawnObserved?: boolean
  emitExit?: boolean
  emitClose?: boolean
  stdout?: string
  stderr?: string
  error?: Error
  errorClose?: { exitCode: number | null; signal?: string | null }
  hang?: boolean
  stdoutChunks?: Buffer[]
  stderrChunks?: Buffer[]
  killResult?: boolean | "throw" | "missing"
  killExit?: boolean
  killClose?: boolean
  stdin?: "missing" | "error" | "close" | "throw" | "callback-error" | "unfinished"
}

function fakeChild(behavior: FakeBehavior) {
  const stdout = new EventEmitter() as EventEmitter & { pipe?: unknown }
  const stderr = new EventEmitter() as EventEmitter & { pipe?: unknown }
  const stdin = new EventEmitter() as EventEmitter & {
    payload?: Buffer
    end(chunk: Buffer, callback: (error?: Error | null) => void): void
  }
  stdin.end = (chunk, callback) => {
    stdin.payload = chunk
    if (behavior.stdin === "throw") throw new Error("write failed")
    queueMicrotask(() => {
      if (behavior.stdin === "error") return void stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }))
      if (behavior.stdin === "close") return void stdin.emit("close")
      if (behavior.stdin === "callback-error") return callback(new Error("write failed"))
      if (behavior.stdin === "unfinished") return
      callback()
      stdin.emit("finish")
    })
  }
  const child = new EventEmitter() as EventEmitter & {
    stdout: typeof stdout
    stderr: typeof stderr
    stdin?: typeof stdin
    pid: number
    kill?: ReturnType<typeof vi.fn>
  }
  child.stdout = stdout
  child.stderr = stderr
  child.pid = behavior.pid ?? 42
  if (behavior.killResult !== "missing") {
    child.kill = vi.fn(() => {
      if (behavior.killResult === "throw") throw new Error("secret kill failure")
      const result = behavior.killResult ?? true
      if (result) queueMicrotask(() => {
        if (behavior.killExit !== false) child.emit("exit", null, "SIGTERM")
        if (behavior.killClose !== false) child.emit("close", null, "SIGTERM")
      })
      return result
    })
  }
  if (behavior.stdin !== "missing") child.stdin = stdin
  queueMicrotask(() => {
    if (behavior.spawnObserved !== false) child.emit("spawn")
    if (behavior.error) {
      child.emit("error", behavior.error)
      if (behavior.errorClose) queueMicrotask(() => child.emit("close", behavior.errorClose!.exitCode, behavior.errorClose!.signal ?? null))
      return
    }
    if (behavior.hang) return
    // stdin finish precedes process close in a successful real pipe transfer.
    queueMicrotask(() => {
      for (const chunk of behavior.stdoutChunks ?? []) stdout.emit("data", chunk)
      for (const chunk of behavior.stderrChunks ?? []) stderr.emit("data", chunk)
      if (behavior.stdout) stdout.emit("data", Buffer.from(behavior.stdout))
      if (behavior.stderr) stderr.emit("data", Buffer.from(behavior.stderr ?? ""))
      const exitCode = behavior.exitCode === undefined ? 0 : behavior.exitCode
      if (behavior.emitExit !== false) child.emit("exit", exitCode, behavior.signal ?? null)
      if (behavior.emitClose !== false) child.emit("close", exitCode, behavior.signal ?? null)
    })
  })
  return child
}

function healthySequence(reviewOutput: string = VALID_OUTPUT): FakeBehavior[] {
  return [
    { exitCode: 0, stdout: "usage: hermes --oneshot --toolsets <name>" },
    { exitCode: 0, stdout: "clarify\nterminal\nfile" },
    { exitCode: 1, stderr: "invalid toolset" },
    { exitCode: 0, stdout: reviewOutput },
  ]
}

function createSpawn(behaviors: FakeBehavior[]) {
  let index = 0
  return vi.fn(() => fakeChild(behaviors[Math.min(index++, behaviors.length - 1)] ?? { exitCode: 0, stdout: "" }))
}

const STDIN_ENV = {
  HERMES_REVIEW_COMMAND: "C:/Hermes/venv/Scripts/hermes.exe",
  HERMES_REVIEW_TRANSPORT: "python-stdin",
  HERMES_REVIEW_PYTHON: "C:/Hermes/venv/Scripts/python.exe",
}

function diagnosticContext(attemptId = "ATTEMPT-1") {
  const reports: PreflightDiagnostics[] = []
  return { attemptId, reports, onDiagnostic: vi.fn(async (report: PreflightDiagnostics) => { reports.push(report) }) }
}

async function flushMicrotasks() {
  for (let index = 0; index < 20; index++) await Promise.resolve()
}

afterEach(() => { vi.useRealTimers() })

describe("hermes reviewer", () => {
  it("spawns the dedicated command with fixed oneshot/toolsets args", async () => {
    const spawn = createSpawn(healthySequence())
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes" },
    })
    const output = await reviewer.run("prompt")

    expect(output).toBe(VALID_OUTPUT)
    expect(spawn).toHaveBeenCalledWith(
      "hermes",
      ["--oneshot", "prompt", "--toolsets", "clarify"],
      expect.objectContaining({ shell: false, windowsHide: true }),
    )
    expect(spawn).toHaveBeenCalledTimes(4)
  })

  it("rejects a missing dedicated command before any spawn", async () => {
    const spawn = vi.fn()
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: {} })
    await expect(reviewer.run("prompt")).rejects.toThrow("HERMES_REVIEW_COMMAND")
    expect(spawn).not.toHaveBeenCalled()
  })

  it("rejects a command containing a newline", async () => {
    const spawn = vi.fn()
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes\nmalicious" },
    })
    await expect(reviewer.run("prompt")).rejects.toThrow("换行")
    expect(spawn).not.toHaveBeenCalled()
  })

  it("rejects a command containing the prompt placeholder", async () => {
    const spawn = vi.fn()
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes --prompt {prompt}" },
    })
    await expect(reviewer.run("prompt")).rejects.toThrow("{prompt}")
    expect(spawn).not.toHaveBeenCalled()
  })

  it("rejects a command that carries CLI arguments", async () => {
    const spawn = vi.fn()
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes --verbose" },
    })
    await expect(reviewer.run("prompt")).rejects.toThrow("参数")
    expect(spawn).not.toHaveBeenCalled()
  })

  it("rejects a prompt over 24000 characters before spawning", async () => {
    const spawn = vi.fn()
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes" },
    })
    await expect(reviewer.run("x".repeat(24_001))).rejects.toThrow("24000")
    expect(spawn).not.toHaveBeenCalled()
  })

  it("fails on non-zero exit without returning output", async () => {
    const spawn = createSpawn([
      { exitCode: 0, stdout: "--oneshot --toolsets" },
      { exitCode: 0, stdout: "clarify" },
      { exitCode: 1 },
      { exitCode: 7, stderr: "boom" },
    ])
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes" },
    })
    await expect(reviewer.run("prompt")).rejects.toThrow()
  })

  it("fails on empty stdout", async () => {
    const spawn = createSpawn([
      { exitCode: 0, stdout: "--oneshot --toolsets" },
      { exitCode: 0, stdout: "clarify" },
      { exitCode: 1 },
      { exitCode: 0, stdout: "" },
    ])
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes" },
    })
    await expect(reviewer.run("prompt")).rejects.toThrow("空")
  })

  it("fails on output over 200000 characters", async () => {
    const spawn = createSpawn([
      { exitCode: 0, stdout: "--oneshot --toolsets" },
      { exitCode: 0, stdout: "clarify" },
      { exitCode: 1 },
      { exitCode: 0, stdout: "x".repeat(200_001) },
    ])
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes" },
    })
    await expect(reviewer.run("prompt")).rejects.toThrow("200000")
  })

  it("fails closed when the invalid-toolset probe exits zero and never reviews", async () => {
    const spawn = createSpawn([
      { exitCode: 0, stdout: "--oneshot --toolsets" },
      { exitCode: 0, stdout: "clarify" },
      { exitCode: 0, stdout: "unexpectedly accepted" },
      { exitCode: 0, stdout: VALID_OUTPUT },
    ])
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes" },
    })
    await expect(reviewer.run("prompt")).rejects.toThrow("fail-closed")
    expect(spawn).toHaveBeenCalledTimes(3)
  })

  it("times out after the configured limit", async () => {
    const spawn = createSpawn([
      { exitCode: 0, stdout: "--oneshot --toolsets" },
      { exitCode: 0, stdout: "clarify" },
      { exitCode: 1 },
      { hang: true },
    ])
    const reviewer = createHermesReviewer({
      spawn: spawn as never,
      env: { HERMES_REVIEW_COMMAND: "hermes" },
      timeoutMs: 25,
    })
    await expect(reviewer.run("prompt")).rejects.toThrow("超时")
  })

  it("sends the complete bounded Unicode prompt through stdin while keeping all four original invocations", async () => {
    const spawn = createSpawn(healthySequence())
    const extraArgs = ["--ignore-user-config", "--provider", "offline-provider", "--model", "offline-model"]
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV, extraArgs })
    const prompt = "完整🔎审查\n".repeat(8_000)
    expect(prompt.length).toBeGreaterThan(24_000)
    await expect(reviewer.run(prompt)).resolves.toBe(VALID_OUTPUT)
    expect(spawn).toHaveBeenCalledTimes(4)
    const expectedArgs = [
      ["--help"], ["tools", "list"],
      ["--oneshot", "--toolsets", "__dcos_invalid__"],
      ["--oneshot", "--toolsets", "clarify", ...extraArgs],
    ]
    for (let index = 0; index < 4; index++) {
      const [command, args, options] = spawn.mock.calls[index] as unknown as [string, string[], Record<string, unknown>]
      expect(command).toBe(STDIN_ENV.HERMES_REVIEW_PYTHON)
      expect(args.slice(0, 1)).toEqual(["-c"])
      expect(args.slice(2)).toEqual([STDIN_ENV.HERMES_REVIEW_COMMAND, ...expectedArgs[index]])
      expect(args).not.toContain(prompt)
      expect(options).toEqual({ shell: false, windowsHide: true, env: STDIN_ENV })
      expect(args[1]).toContain('payload.decode("utf-8", errors="strict")')
      expect(args[1]).toContain(`sys.stdin.buffer.read(${COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.utf8Bytes + 1})`)
      expect(args[1]).toContain(`len(payload) > ${COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.utf8Bytes}`)
      expect(args[1]).toContain(`len(prompt) > ${COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters}`)
      expect(args[1]).toContain("from hermes_cli.main import main")
      const child = spawn.mock.results[index].value as ReturnType<typeof fakeChild>
      expect(child.stdin?.payload?.toString("utf8")).toBe(index === 2 ? "DCOS preflight" : index === 3 ? prompt : "")
    }
  })

  it("accepts the exact stdin character and UTF-8 byte limits without truncating them", async () => {
    const spawn = createSpawn(healthySequence())
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV })
    const prompt = "x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters)
    expect(prompt.length).toBe(304 * 1024)
    await reviewer.run(prompt)
    const child = spawn.mock.results[3].value as ReturnType<typeof fakeChild>
    expect(child.stdin?.payload?.equals(Buffer.from(prompt, "utf8"))).toBe(true)
    const byteLimitPrompt = "中".repeat(174_762) + "xx"
    expect(Buffer.byteLength(byteLimitPrompt, "utf8")).toBe(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.utf8Bytes)
    await reviewer.run(byteLimitPrompt)
    const byteLimitChild = spawn.mock.results[4].value as ReturnType<typeof fakeChild>
    expect(byteLimitChild.stdin?.payload?.equals(Buffer.from(byteLimitPrompt, "utf8"))).toBe(true)
  })

  it.each(["", "  \n\t", "\ud800", "\udfff", "x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters + 1)])(
    "rejects empty, malformed UTF-16, and oversized stdin prompts before any spawn (%#)", async (prompt) => {
      const spawn = vi.fn()
      const reviewer = createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV })
      await expect(reviewer.run(prompt)).rejects.toThrow()
      expect(spawn).not.toHaveBeenCalled()
    },
  )

  it("rejects a UTF-8 byte overflow within the character limit before any spawn", async () => {
    const spawn = vi.fn()
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV })
    const prompt = "中".repeat(174_763)
    expect(prompt.length).toBeLessThan(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters)
    expect(Buffer.byteLength(prompt, "utf8")).toBe(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.utf8Bytes + 1)
    await expect(reviewer.run(prompt)).rejects.toThrow("512KiB")
    expect(spawn).not.toHaveBeenCalled()
  })

  it.each([
    { HERMES_REVIEW_TRANSPORT: "chat" },
    { HERMES_REVIEW_PYTHON: undefined },
    { HERMES_REVIEW_PYTHON: "python.exe" },
    { HERMES_REVIEW_PYTHON: "C:/Other/venv/Scripts/python.exe" },
    { HERMES_REVIEW_PYTHON: "C:/Hermes/venv/Scripts/python.exe --flag" },
    { HERMES_REVIEW_COMMAND: "hermes" },
  ])("rejects unapproved transports or a different Python installation before spawning (%#)", async (overrides) => {
    const spawn = vi.fn()
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: { ...STDIN_ENV, ...overrides } })
    await expect(reviewer.run("prompt")).rejects.toThrow()
    expect(spawn).not.toHaveBeenCalled()
  })

  it("caches only the original preflight sequence and keeps each actual prompt complete", async () => {
    const spawn = createSpawn([...healthySequence(), { stdout: VALID_OUTPUT }])
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV })
    await reviewer.run("first")
    await reviewer.run("second")
    expect(spawn).toHaveBeenCalledTimes(5)
    expect((spawn.mock.results[3].value as ReturnType<typeof fakeChild>).stdin?.payload?.toString()).toBe("first")
    expect((spawn.mock.results[4].value as ReturnType<typeof fakeChild>).stdin?.payload?.toString()).toBe("second")
  })

  it("keeps the original illegal-toolset probe fail-closed in stdin mode", async () => {
    const behaviors = healthySequence()
    behaviors[2] = { exitCode: 0, stdout: "accepted" }
    const spawn = createSpawn(behaviors)
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV })
    await expect(reviewer.run("prompt")).rejects.toThrow("fail-closed")
    expect(spawn).toHaveBeenCalledTimes(3)
    await expect(reviewer.run("prompt again")).rejects.toThrow("fail-closed")
    expect(spawn).toHaveBeenCalledTimes(3)
  })

  it.each(["missing", "error", "close", "throw", "callback-error", "unfinished"] as const)(
    "kills and rejects %s stdin without retrying or accepting the child's apparent success", async (stdin) => {
      const behaviors = healthySequence()
      behaviors[3] = { stdin, stdout: VALID_OUTPUT }
      const spawn = createSpawn(behaviors)
      const reviewer = createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV })
      await expect(reviewer.run("prompt")).rejects.toThrow("stdin")
      expect(spawn).toHaveBeenCalledTimes(4)
      expect((spawn.mock.results[3].value as ReturnType<typeof fakeChild>).kill).toHaveBeenCalledTimes(stdin === "unfinished" ? 0 : 1)
    },
  )

  it("kills a stalled stdin-mode child on timeout without retrying", async () => {
    const behaviors = healthySequence()
    behaviors[3] = { hang: true }
    const spawn = createSpawn(behaviors)
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV, timeoutMs: 25 })
    await expect(reviewer.run("prompt")).rejects.toThrow("超时")
    expect(spawn).toHaveBeenCalledTimes(4)
    expect((spawn.mock.results[3].value as ReturnType<typeof fakeChild>).kill).toHaveBeenCalledTimes(1)
  })

  it("preserves stdout when a multi-byte UTF-8 code point is split across chunks", async () => {
    const output = Buffer.from(VALID_OUTPUT, "utf8")
    const split = output.indexOf(Buffer.from("证")) + 1
    const behaviors = healthySequence()
    behaviors[3] = { stdoutChunks: [output.subarray(0, split), output.subarray(split)] }
    const reviewer = createHermesReviewer({ spawn: createSpawn(behaviors) as never, env: STDIN_ENV })
    await expect(reviewer.run("prompt")).resolves.toBe(VALID_OUTPUT)
  })

  it.skipIf(!process.env.DCOS_HERMES_STDIN_TEST_PYTHON)("runs the fixed bridge in the same explicit Python with an inert, provenance-checked CLI module", async () => {
    const python = process.env.DCOS_HERMES_STDIN_TEST_PYTHON!
    const spawn = createSpawn(healthySequence())
    await createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV }).run("capture fixed bridge")
    const [, capturedArgs] = spawn.mock.calls[3] as unknown as [string, string[]]
    const fixture = await mkdtemp(join(tmpdir(), "dcos-hermes-inert-"))
    const packageRoot = join(fixture, "hermes_cli")
    await mkdir(packageRoot)
    const initFile = join(packageRoot, "__init__.py")
    await writeFile(initFile, "", "utf8")
    await writeFile(join(packageRoot, "main.py"), "import json, sys\ndef main():\n    print(json.dumps(sys.argv, ensure_ascii=False))\n    if '__dcos_invalid__' in sys.argv:\n        sys.exit(1)\n", "utf8")
    // Guard before the fixed bridge prevents accidentally importing real Hermes.
    const guard = `import importlib.util, os\nassert os.path.normcase(os.path.realpath(importlib.util.find_spec('hermes_cli').origin)) == os.path.normcase(os.path.realpath(${JSON.stringify(initFile)}))\n`
    const runInert = (args: string[], input: Buffer): Promise<{ code: number; stdout: string; stderr: string }> => new Promise((resolve, reject) => {
      const child = nodeSpawn(python, ["-c", guard + capturedArgs[1], STDIN_ENV.HERMES_REVIEW_COMMAND, ...args], {
        cwd: fixture, shell: false, windowsHide: true,
        env: { NODE_ENV: "test", SystemRoot: process.env.SystemRoot, PYTHONPATH: fixture, PYTHONIOENCODING: "utf-8" },
      })
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      const timer = setTimeout(() => { child.kill(); reject(new Error("inert Python timeout")) }, 5_000)
      child.stdout.on("data", (chunk: Buffer) => { stdout.push(chunk) })
      child.stderr.on("data", (chunk: Buffer) => { stderr.push(chunk) })
      child.on("error", (error) => { clearTimeout(timer); reject(error) })
      child.stdin.on("error", (error) => { child.kill(); clearTimeout(timer); reject(error) })
      child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }) })
      child.stdin.end(input)
    })
    try {
      const prompt = "完整🔎审查\n".repeat(8_000)
      const actual = await runInert(["--oneshot", "--toolsets", "clarify", "--provider", "offline"], Buffer.from(prompt))
      expect(actual.code).toBe(0)
      expect(JSON.parse(actual.stdout)).toEqual([STDIN_ENV.HERMES_REVIEW_COMMAND, "--oneshot", prompt, "--toolsets", "clarify", "--provider", "offline"])
      for (const boundedPrompt of ["x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters), "中".repeat(174_762) + "xx"]) {
        const boundary = await runInert(["--oneshot", "--toolsets", "clarify"], Buffer.from(boundedPrompt))
        expect(boundary.code).toBe(0)
        expect(JSON.parse(boundary.stdout)).toEqual([STDIN_ENV.HERMES_REVIEW_COMMAND, "--oneshot", boundedPrompt, "--toolsets", "clarify"])
      }
      for (const args of [["--help"], ["tools", "list"]]) {
        const result = await runInert(args, Buffer.alloc(0))
        expect(result.code).toBe(0)
        expect(JSON.parse(result.stdout)).toEqual([STDIN_ENV.HERMES_REVIEW_COMMAND, ...args])
      }
      const negative = await runInert(["--oneshot", "--toolsets", "__dcos_invalid__"], Buffer.from("DCOS preflight"))
      expect(negative.code).toBe(1)
      expect(JSON.parse(negative.stdout)).toEqual([STDIN_ENV.HERMES_REVIEW_COMMAND, "--oneshot", "DCOS preflight", "--toolsets", "__dcos_invalid__"])
      for (const input of [Buffer.alloc(0), Buffer.from([0xff]), Buffer.from("x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters + 1)), Buffer.alloc(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.utf8Bytes + 1, 0x61)]) {
        const rejected = await runInert(["--oneshot", "--toolsets", "clarify"], input)
        expect(rejected.code).toBe(2)
        expect(rejected.stdout).toBe("")
        expect(rejected.stderr).toContain("DCOS stdin prompt rejected")
      }
    } finally {
      if (dirname(resolve(fixture)) !== resolve(tmpdir()) || !basename(fixture).startsWith("dcos-hermes-inert-")) {
        throw new Error("refusing to remove an unowned inert fixture path")
      }
      await rm(fixture, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("offline Hermes preflight diagnostics", () => {
  const phases = ["help", "tools_list", "invalid_toolset"] as const
  const safeEnv = { HERMES_REVIEW_COMMAND: "hermes" }

  it("awaits every phase start and terminal save before spawning the next child", async () => {
    const spawn = createSpawn(healthySequence())
    const reports: PreflightDiagnostics[] = []
    const release: Array<() => void> = []
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    const completion = reviewer.run("prompt", {
      attemptId: "ATTEMPT-1",
      onDiagnostic: async (report) => {
        reports.push(report)
        await new Promise<void>((resolveSave) => { release.push(resolveSave) })
      },
    })
    for (let index = 0; index < 6; index++) {
      await flushMicrotasks()
      expect(reports).toHaveLength(index + 1)
      expect(spawn).toHaveBeenCalledTimes(Math.floor((index + 1) / 2))
      const stage = reports[index].stages.at(-1)!
      expect(stage.phase).toBe(phases[Math.floor(index / 2)])
      expect(stage.state).toBe(index % 2 === 0 ? "running" : "passed")
      release[index]()
    }
    await expect(completion).resolves.toBe(VALID_OUTPUT)
    expect(spawn).toHaveBeenCalledTimes(4)
    const final = reports.at(-1)!
    expect(final).toMatchObject({ schemaVersion: 1, source: "executed", sourceRunId: null, sourceAttemptId: null })
    expect(final.runId).toMatch(/^[0-9a-f-]{36}$/)
    expect(final.stages.map((stage) => stage.checksMask)).toEqual([7, 9, 1])
    for (const stage of final.stages) {
      expect(Object.keys(stage)).toHaveLength(26)
      expect(stage).toMatchObject({
        spawnObserved: true, pid: 42, terminationRequested: false, killRequestResult: "not_requested",
        exitObserved: true, closeObserved: true, signal: null, cleanupState: "closed", failureCode: null,
        stdoutOmittedBytes: 0, stderrOmittedBytes: 0, stdoutLimited: false, stderrLimited: false,
        utf8TailMask: 0, countsSaturated: false,
      })
      expect(stage.startedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
      expect(stage.finishedAt).toHaveLength(24)
      expect(stage.elapsedMs).toBeGreaterThanOrEqual(0)
    }
    const serialized = JSON.stringify(final)
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(8 * 1024)
    expect(serialized).toMatch(/^[\x20-\x7e]+$/)
  })

  it.each(phases)("stops after a %s check failure and caches that exact failure", async (phase) => {
    const index = phases.indexOf(phase)
    const behaviors = healthySequence()
    behaviors[index] = phase === "invalid_toolset" ? { exitCode: 0 } : { exitCode: 0, stdout: "missing required flags" }
    const spawn = createSpawn(behaviors)
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    const first = diagnosticContext("ATTEMPT-first")
    const firstError = await reviewer.run("first prompt", first).then(() => null, (error) => error as HermesReviewerError)
    expect(firstError).toMatchObject({ failureCode: "CHECK_FAILED" })
    expect(first.reports.at(-1)?.stages.at(-1)).toMatchObject({ phase, state: "failed", cleanupState: "closed" })
    expect(spawn).toHaveBeenCalledTimes(index + 1)
    const second = diagnosticContext("ATTEMPT-second")
    await expect(reviewer.run("second prompt", second)).rejects.toMatchObject({ failureCode: "CHECK_FAILED" })
    expect(spawn).toHaveBeenCalledTimes(index + 1)
    expect(second.reports).toHaveLength(1)
    expect(second.reports[0]).toMatchObject({
      source: "cached", sourceRunId: first.reports[0].runId, sourceAttemptId: "ATTEMPT-first",
      stages: first.reports.at(-1)!.stages,
    })
    expect(second.reports[0].runId).not.toBe(first.reports[0].runId)
  })

  it.each(phases)("records the %s process timeout, confirms close, and never advances", async (phase) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
    const index = phases.indexOf(phase)
    const behaviors = healthySequence()
    behaviors[index] = { hang: true }
    const spawn = createSpawn(behaviors)
    const context = diagnosticContext()
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    const completion = reviewer.run("prompt", context).then(() => null, (error) => error as HermesReviewerError)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(30_000)
    const error = await completion
    expect(error).toMatchObject({ failureCode: "TIMEOUT" })
    expect(context.reports.at(-1)?.stages.at(-1)).toMatchObject({
      phase, state: "failed", failureCode: "TIMEOUT", cleanupState: "closed",
      terminationRequested: true, killRequestResult: "accepted", exitObserved: true, closeObserved: true,
    })
    expect(spawn).toHaveBeenCalledTimes(index + 1)
    expect((spawn.mock.results[index].value as ReturnType<typeof fakeChild>).kill).toHaveBeenCalledTimes(1)
  })

  it.each(phases)("stops after the %s child's safe spawn failure", async (phase) => {
    const index = phases.indexOf(phase)
    const behaviors = healthySequence()
    behaviors[index] = { error: new Error("PRIVATE_SPAWN_ERROR"), spawnObserved: false }
    const spawn = createSpawn(behaviors)
    const context = diagnosticContext()
    const error = await createHermesReviewer({ spawn: spawn as never, env: safeEnv })
      .run("prompt", context).then(() => null, (value) => value as HermesReviewerError)
    expect(error).toMatchObject({ failureCode: "SPAWN_FAILED" })
    expect(context.reports.at(-1)!.stages[index]).toMatchObject({
      phase, failureCode: "SPAWN_FAILED", spawnObserved: false, cleanupState: "closed",
    })
    expect(error?.message).not.toContain("PRIVATE")
    expect(spawn).toHaveBeenCalledTimes(index + 1)
  })

  it("measures timeout and cleanup with a monotonic clock despite wall-clock rollback", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
    vi.setSystemTime(new Date("2026-10-12T12:00:00.000Z"))
    const spawn = createSpawn([{ hang: true, killExit: false, killClose: false }])
    const context = diagnosticContext()
    const completion = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
      .run("prompt", context).then(() => null, (error) => error as HermesReviewerError)
    await flushMicrotasks()
    vi.setSystemTime(new Date("2026-10-12T11:59:00.000Z"))
    await vi.advanceTimersByTimeAsync(32_000)
    expect(await completion).toMatchObject({ failureCode: "TIMEOUT" })
    const stage = context.reports.at(-1)!.stages[0]
    expect(stage.elapsedMs).toBe(32_000)
    expect(Date.parse(stage.finishedAt!)).toBeLessThan(Date.parse(stage.startedAt))
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it.each([
    [true, "accepted"], [false, "refused"], ["throw", "threw"], ["missing", "unavailable"],
  ] as const)("does not treat kill=%s as proof of process close", async (killResult, expected) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
    const spawn = createSpawn([{ hang: true, killResult, killExit: false, killClose: false }])
    const context = diagnosticContext()
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    let completed = false
    const completion = reviewer.run("prompt", context).then(() => null, (error) => {
      completed = true
      return error as HermesReviewerError
    })
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(completed).toBe(false)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(completed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const error = await completion
    expect(error).toMatchObject({ failureCode: "TIMEOUT" })
    const terminal = context.reports.at(-1)!.stages[0]
    expect(terminal).toMatchObject({
      state: "cleanup_unconfirmed", failureCode: "TIMEOUT", cleanupState: "unconfirmed",
      killRequestResult: expected, exitObserved: false, closeObserved: false, elapsedMs: 32_000,
    })
    const frozen = JSON.stringify(context.reports)
    const child = spawn.mock.results[0].value as ReturnType<typeof fakeChild>
    child.emit("exit", 0, null)
    child.emit("close", 0, null)
    child.stdout.emit("data", Buffer.from("late secret"))
    expect(JSON.stringify(context.reports)).toBe(frozen)
    const retry = diagnosticContext("ATTEMPT-retry")
    await expect(reviewer.run("retry", retry)).rejects.toMatchObject({ failureCode: "TIMEOUT" })
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(retry.reports[0].stages).toEqual(context.reports.at(-1)!.stages)
  })

  it("waits only for close after observing exit and never kills an exited child", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
    const spawn = createSpawn([{ stdout: "--oneshot --toolsets", emitClose: false }])
    const context = diagnosticContext()
    const completion = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
      .run("prompt", context).then(() => null, (error) => error as HermesReviewerError)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await completion).toMatchObject({ failureCode: "CLEANUP_UNCONFIRMED" })
    expect(context.reports.at(-1)!.stages[0]).toMatchObject({
      state: "cleanup_unconfirmed", cleanupState: "exit_only", exitObserved: true, closeObserved: false,
      terminationRequested: false, killRequestResult: "not_requested", elapsedMs: 2_000,
    })
    expect((spawn.mock.results[0].value as ReturnType<typeof fakeChild>).kill).not.toHaveBeenCalled()
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it("keeps the first error through competing stdin, abort, timeout, exit and close events", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
    const controller = new AbortController()
    const spawn = createSpawn([{ hang: true, killExit: false, killClose: false }])
    const context = diagnosticContext()
    const completion = createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV, lifecycleSignal: controller.signal })
      .run("secret prompt", context).then(() => null, (error) => error as HermesReviewerError)
    await flushMicrotasks()
    const child = spawn.mock.results[0].value as ReturnType<typeof fakeChild>
    child.stdin!.emit("error", new Error("secret EPIPE"))
    controller.abort()
    child.emit("error", new Error("secret spawn"))
    child.emit("exit", null, "SIGTERM")
    child.emit("close", null, "SIGTERM")
    await vi.advanceTimersByTimeAsync(32_000)
    expect(await completion).toMatchObject({ failureCode: "STDIN_FAILED" })
    expect(context.reports.at(-1)!.stages[0]).toMatchObject({
      failureCode: "STDIN_FAILED", cleanupState: "closed", killRequestResult: "accepted",
    })
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it("does not kill when owner cancellation follows exit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
    const controller = new AbortController()
    const spawn = createSpawn([{ stdout: "--oneshot --toolsets", emitClose: false }])
    const context = diagnosticContext()
    const completion = createHermesReviewer({ spawn: spawn as never, env: safeEnv, lifecycleSignal: controller.signal })
      .run("prompt", context).then(() => null, (error) => error as HermesReviewerError)
    await flushMicrotasks()
    controller.abort()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await completion).toMatchObject({ failureCode: "ABORTED" })
    expect((spawn.mock.results[0].value as ReturnType<typeof fakeChild>).kill).not.toHaveBeenCalled()
    expect(context.reports.at(-1)!.stages[0]).toMatchObject({ cleanupState: "exit_only", failureCode: "ABORTED" })
  })

  it("cancels before spawn and preserves an aborted owner preflight", async () => {
    const controller = new AbortController()
    controller.abort()
    const spawn = vi.fn()
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv, lifecycleSignal: controller.signal })
    const context = diagnosticContext()
    await expect(reviewer.run("prompt", context)).rejects.toMatchObject({ failureCode: "ABORTED" })
    expect(context.reports.at(-1)!.stages[0]).toMatchObject({ state: "failed", cleanupState: "not_spawned", spawnObserved: false })
    await expect(reviewer.run("retry", diagnosticContext("ATTEMPT-2"))).rejects.toMatchObject({ failureCode: "ABORTED" })
    expect(spawn).not.toHaveBeenCalled()
  })

  it("cancels an active owner and confirms its one requested termination", async () => {
    const controller = new AbortController()
    const spawn = createSpawn([{ hang: true }])
    const context = diagnosticContext()
    const completion = createHermesReviewer({ spawn: spawn as never, env: safeEnv, lifecycleSignal: controller.signal })
      .run("prompt", context).then(() => null, (error) => error as HermesReviewerError)
    await flushMicrotasks()
    controller.abort()
    expect(await completion).toMatchObject({ failureCode: "ABORTED" })
    expect(context.reports.at(-1)!.stages[0]).toMatchObject({
      state: "failed", failureCode: "ABORTED", cleanupState: "closed", killRequestResult: "accepted",
    })
    expect((spawn.mock.results[0].value as ReturnType<typeof fakeChild>).kill).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it.each([null, 0, -1] as const)("requires a nonzero exit without a signal for the negative probe (%s)", async (exitCode) => {
    const behaviors = healthySequence()
    behaviors[2] = { exitCode, signal: exitCode === -1 ? "SIGTERM" : null }
    const spawn = createSpawn(behaviors)
    const context = diagnosticContext()
    await expect(createHermesReviewer({ spawn: spawn as never, env: safeEnv }).run("prompt", context))
      .rejects.toMatchObject({ failureCode: "CHECK_FAILED" })
    expect(context.reports.at(-1)!.stages[2].exitCode).toBe(exitCode)
    expect(spawn).toHaveBeenCalledTimes(3)
  })

  it("never accepts a runner exception as the expected negative-probe rejection", async () => {
    const behaviors = healthySequence()
    behaviors[2] = { error: new Error("private error") }
    const spawn = createSpawn(behaviors)
    await expect(createHermesReviewer({ spawn: spawn as never, env: safeEnv }).run("prompt", diagnosticContext()))
      .rejects.toMatchObject({ failureCode: "SPAWN_FAILED" })
    expect(spawn).toHaveBeenCalledTimes(3)
  })

  it.each(["missing", "error", "close", "throw", "callback-error", "unfinished"] as const)(
    "records the preflight stdin %s failure before any later phase", async (stdin) => {
      const spawn = createSpawn([{ stdin, stdout: "--oneshot --toolsets" }])
      const context = diagnosticContext()
      const code = stdin === "unfinished" ? "EARLY_CLOSE" : "STDIN_FAILED"
      await expect(createHermesReviewer({ spawn: spawn as never, env: STDIN_ENV }).run("prompt", context))
        .rejects.toMatchObject({ failureCode: code })
      expect(context.reports.at(-1)!.stages[0]).toMatchObject({ state: "failed", failureCode: code, cleanupState: "closed" })
      expect(spawn).toHaveBeenCalledTimes(1)
    },
  )

  it("keeps the existing independent 8MiB stream bounds and masks an incomplete UTF-8 tail", async () => {
    const cap = 8 * 1024 * 1024
    const header = Buffer.from("--oneshot --toolsets")
    const stdout = Buffer.concat([header, Buffer.alloc(cap - header.length - 1, 0x61), Buffer.from([0xe4])])
    expect(stdout.length).toBe(cap)
    const spawn = createSpawn([{ stdoutChunks: [stdout, Buffer.from("private overflow")], stderrChunks: [Buffer.alloc(cap, 0x61)] }])
    const context = diagnosticContext()
    await expect(createHermesReviewer({ spawn: spawn as never, env: safeEnv }).run("prompt", context))
      .rejects.toMatchObject({ failureCode: "OUTPUT_LIMIT" })
    const stage = context.reports.at(-1)!.stages[0]
    expect(stage).toMatchObject({
      stdoutBytes: cap + 16, stdoutCapturedBytes: cap, stdoutOmittedBytes: 16, stdoutLimited: true,
      stderrBytes: cap, stderrCapturedBytes: cap, stderrOmittedBytes: 0, stderrLimited: false,
      utf8TailMask: 1, failureCode: "OUTPUT_LIMIT",
    })
    expect(stage.stdoutCapturedBytes + stage.stderrCapturedBytes).toBe(cap * 2)
    expect(Buffer.byteLength(JSON.stringify(context.reports.at(-1)))).toBeLessThanOrEqual(8192)
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it("keeps byte counts for split UTF-8 output without publishing the text", async () => {
    const utf8 = Buffer.from("--oneshot --toolsets\n私密🔎", "utf8")
    const split = utf8.indexOf(Buffer.from("私")) + 1
    const behaviors = healthySequence()
    behaviors[0] = { stdoutChunks: [utf8.subarray(0, split), utf8.subarray(split)] }
    const context = diagnosticContext()
    await createHermesReviewer({ spawn: createSpawn(behaviors) as never, env: safeEnv }).run("prompt", context)
    expect(context.reports.at(-1)!.stages[0]).toMatchObject({
      stdoutBytes: utf8.length, stdoutCapturedBytes: utf8.length, stdoutOmittedBytes: 0, utf8TailMask: 0,
    })
    expect(JSON.stringify(context.reports)).not.toContain("私密")
  })

  it("drops unapproved signal and PID strings and never publishes thrown secrets", async () => {
    const secrets = ["PRIVATE_PROMPT", "PRIVATE_ENV", "PRIVATE_ERROR", "PRIVATE_STDOUT", "PRIVATE_STDERR", "PRIVATE_SIGNAL"]
    const behaviors = healthySequence()
    behaviors[2] = {
      exitCode: 2, signal: secrets[5], pid: Number.MAX_SAFE_INTEGER,
      stdout: secrets[3], stderr: secrets[4],
    }
    const context = diagnosticContext()
    const reviewer = createHermesReviewer({ spawn: createSpawn(behaviors) as never, env: { ...safeEnv, TOKEN: secrets[1] } })
    const error = await reviewer.run(secrets[0], context).then(() => null, (value) => value as HermesReviewerError)
    expect(error).toMatchObject({ failureCode: "CHECK_FAILED" })
    expect(error?.diagnostics?.stages[2]).toMatchObject({ pid: null, signal: null })
    const throwContext = diagnosticContext("ATTEMPT-throw")
    const spawn = vi.fn(() => { throw new Error(secrets[2]) })
    const thrown = await createHermesReviewer({ spawn: spawn as never, env: safeEnv })
      .run(secrets[0], throwContext).then(() => null, (value) => value as HermesReviewerError)
    expect(thrown).toMatchObject({ failureCode: "SPAWN_FAILED" })
    expect(throwContext.reports.at(-1)!.stages[0]).toMatchObject({ cleanupState: "not_spawned", state: "failed" })
    const serialized = JSON.stringify({ reports: context.reports, throwReports: throwContext.reports,
      message: error?.message, throwMessage: thrown?.message, diagnostics: error?.diagnostics })
    for (const secret of secrets) expect(serialized).not.toContain(secret)
  })

  it("reports joined and cached calls with new IDs and unchanged original phase times", async () => {
    const spawn = createSpawn([...healthySequence(), { stdout: VALID_OUTPUT }, { stdout: VALID_OUTPUT }])
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    const owner = diagnosticContext("ATTEMPT-owner")
    const joined = diagnosticContext("ATTEMPT-joined")
    const first = reviewer.run("first", owner)
    const second = reviewer.run("second", joined)
    await expect(Promise.all([first, second])).resolves.toEqual([VALID_OUTPUT, VALID_OUTPUT])
    const cached = diagnosticContext("ATTEMPT-cached")
    await reviewer.run("third", cached)
    expect(spawn).toHaveBeenCalledTimes(6)
    expect(joined.reports).toHaveLength(1)
    expect(cached.reports).toHaveLength(1)
    const ownerFinal = owner.reports.at(-1)!
    for (const [context, source] of [[joined, "joined"], [cached, "cached"]] as const) {
      expect(context.reports[0]).toMatchObject({
        source, sourceRunId: ownerFinal.runId, sourceAttemptId: "ATTEMPT-owner", stages: ownerFinal.stages,
      })
      expect(context.reports[0].runId).not.toBe(ownerFinal.runId)
    }
    expect(joined.reports[0].runId).not.toBe(cached.reports[0].runId)
  })

  it("uses null sourceAttemptId when the original caller has no context", async () => {
    const reviewer = createHermesReviewer({ spawn: createSpawn([...healthySequence(), { stdout: VALID_OUTPUT }]) as never, env: safeEnv })
    await reviewer.run("first")
    const context = diagnosticContext()
    await reviewer.run("second", context)
    expect(context.reports[0]).toMatchObject({ source: "cached", sourceAttemptId: null })
    expect(context.reports[0].sourceRunId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it("keeps its construction-time configuration and original preflight source after option mutation", async () => {
    const spawn = createSpawn([...healthySequence(), { stdout: VALID_OUTPUT }])
    const originalController = new AbortController()
    const replacementController = new AbortController()
    replacementController.abort()
    const env = { HERMES_REVIEW_COMMAND: "hermes" }
    const extraArgs = ["--provider", "offline-provider"]
    const options = { spawn: spawn as never, env, extraArgs, lifecycleSignal: originalController.signal }
    const reviewer = createHermesReviewer(options)
    const owner = diagnosticContext("ATTEMPT-owner")
    await reviewer.run("first", owner)
    env.HERMES_REVIEW_COMMAND = "mutated command with parameters"
    extraArgs.push("--model", "mutated-model")
    options.lifecycleSignal = replacementController.signal
    const cached = diagnosticContext("ATTEMPT-cached")
    await expect(reviewer.run("second", cached)).resolves.toBe(VALID_OUTPUT)
    expect(spawn).toHaveBeenCalledTimes(5)
    expect(spawn.mock.calls[4]).toEqual([
      "hermes", ["--oneshot", "second", "--toolsets", "clarify", "--provider", "offline-provider"],
      { shell: false, windowsHide: true, env: { HERMES_REVIEW_COMMAND: "hermes" } },
    ])
    expect(cached.reports[0]).toMatchObject({
      source: "cached", sourceRunId: owner.reports[0].runId, sourceAttemptId: "ATTEMPT-owner",
      stages: owner.reports.at(-1)!.stages,
    })
  })

  it.each([
    { behavior: { hang: true, killExit: false, killClose: false }, waitMs: 2_025, failureCode: "TIMEOUT" },
    { behavior: { stdout: VALID_OUTPUT, emitClose: false }, waitMs: 2_000, failureCode: "CLEANUP_UNCONFIRMED" },
  ])("preserves formal cleanup uncertainty and its first cause ($failureCode)", async ({ behavior, waitMs, failureCode }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
    const behaviors = healthySequence()
    behaviors[3] = behavior
    const spawn = createSpawn(behaviors)
    const context = diagnosticContext()
    const completion = createHermesReviewer({ spawn: spawn as never, env: safeEnv, timeoutMs: 25 })
      .run("prompt", context).then(() => null, (error) => error as HermesReviewerError)
    await flushMicrotasks()
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(waitMs)
    const error = await completion
    expect(error).toMatchObject({ failureCode, cleanupUnconfirmed: true })
    expect(error?.diagnostics?.stages).toHaveLength(3)
    expect(error?.diagnostics?.stages.every((stage) => stage.state === "passed" && stage.cleanupState === "closed")).toBe(true)
    expect(spawn).toHaveBeenCalledTimes(4)
  })

  it("awaits the formal beforeSpawn guard after executed and cached saves without clearing preflight", async () => {
    const spawn = createSpawn(healthySequence())
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    const blocked = new Error("cleanup_blocked")
    const owner = diagnosticContext("ATTEMPT-owner")
    let refuse: ((reason: Error) => void) | undefined
    let entered: () => void = () => {}
    const guardEntered = new Promise<void>((resolve) => { entered = resolve })
    const beforeSpawn = vi.fn(() => new Promise<void>((_resolve, reject) => { refuse = reject; entered() }))
    const completion = reviewer.run("owner prompt", { ...owner, beforeSpawn })
      .then(() => null, (error) => error)
    await guardEntered
    expect(beforeSpawn).toHaveBeenCalledTimes(1)
    expect(owner.reports).toHaveLength(6)
    expect(owner.reports.at(-1)!.stages.every((stage) => stage.state === "passed")).toBe(true)
    expect(spawn).toHaveBeenCalledTimes(3)
    refuse!(blocked)
    expect(await completion).toBe(blocked)

    const cached = diagnosticContext("ATTEMPT-cached")
    const cachedGuard = vi.fn(async () => {
      expect(cached.reports).toHaveLength(1)
      expect(cached.reports[0].source).toBe("cached")
      throw blocked
    })
    const cachedError = await reviewer.run("cached prompt", { ...cached, beforeSpawn: cachedGuard })
      .then(() => null, (error) => error)
    expect(cachedError).toBe(blocked)
    expect(cachedGuard).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledTimes(3)

    await expect(reviewer.run("allowed prompt", diagnosticContext("ATTEMPT-allowed"))).resolves.toBe(VALID_OUTPUT)
    expect(spawn).toHaveBeenCalledTimes(4)
  })

  it.each([
    { phase: "help", code: "review-cleanup-unconfirmed" },
    { phase: "tools_list", code: "review-cleanup-unconfirmed" },
    { phase: "invalid_toolset", code: "review-cleanup-unconfirmed" },
    { phase: "help", code: "review-already-running" },
    { phase: "tools_list", code: "review-already-running" },
    { phase: "invalid_toolset", code: "review-already-running" },
  ] as const)("preserves the trusted $code guard before $phase without classifying it as a Store failure", async ({ phase, code }) => {
    const spawn = createSpawn(healthySequence())
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    const owner = diagnosticContext("ATTEMPT-owner")
    const error = await reviewer.run("PRIVATE_PROMPT", {
      attemptId: owner.attemptId,
      onDiagnostic: async (diagnostics) => {
        await owner.onDiagnostic(diagnostics)
        const stage = diagnostics.stages.at(-1)!
        if (stage.phase === phase && stage.state === "running") throw new HermesReviewerGuardError(code)
      },
    }).then(() => null, (value) => value as HermesReviewerGuardError)
    const message = code === "review-cleanup-unconfirmed"
      ? "该工单存在未确认清理的审查进程，已停止启动新审查。"
      : "该工单已有运行中的审查，已停止重复启动。"
    expect(error).toBeInstanceOf(HermesReviewerGuardError)
    expect(error).toMatchObject({ code, status: 409, message })
    expect(spawn).toHaveBeenCalledTimes(phases.indexOf(phase))
    expect(owner.reports.at(-1)!.stages.at(-1)).toMatchObject({
      phase, state: "failed", failureCode: "CHECK_FAILED", cleanupState: "not_spawned", spawnObserved: false,
    })
    const cached = diagnosticContext("ATTEMPT-cached")
    const cachedError = await reviewer.run("PRIVATE_RETRY", cached).then(() => null, (value) => value as HermesReviewerGuardError)
    expect(cachedError).toBeInstanceOf(HermesReviewerGuardError)
    expect(cachedError).toMatchObject({ code, status: 409, message })
    expect(cached.reports).toHaveLength(1)
    expect(cached.reports[0]).toMatchObject({
      source: "cached", sourceRunId: owner.reports[0].runId, sourceAttemptId: "ATTEMPT-owner",
      stages: owner.reports.at(-1)!.stages,
    })
    expect(spawn).toHaveBeenCalledTimes(phases.indexOf(phase))
    expect(JSON.stringify({ message: error?.message, reports: owner.reports })).not.toContain("PRIVATE")
  })

  it.each(["review-cleanup-unconfirmed", "review-already-running"])("does not trust a plain callback error carrying %s metadata", async (code) => {
    const spawn = vi.fn()
    const error = await createHermesReviewer({ spawn: spawn as never, env: safeEnv }).run("PRIVATE_PROMPT", {
      attemptId: "ATTEMPT-untrusted",
      onDiagnostic: async () => { throw Object.assign(new Error("PRIVATE_STORE_ERROR"), { code, status: 409 }) },
    }).then(() => null, (value) => value as HermesReviewerError)
    expect(error).toBeInstanceOf(HermesReviewerError)
    expect(error).toMatchObject({ failureCode: "DIAGNOSTIC_SAVE_FAILED" })
    expect(error?.message).not.toContain("PRIVATE")
    expect(spawn).not.toHaveBeenCalled()
  })

  it("reconstructs a trusted guard from its fixed code instead of retaining rewritten secret text", async () => {
    const spawn = vi.fn()
    const reports = diagnosticContext("ATTEMPT-guard-secret")
    const guard = new HermesReviewerGuardError("review-cleanup-unconfirmed")
    guard.message = "SECRET_GUARD_MESSAGE"
    guard.stack = "SECRET_GUARD_STACK"
    const error = await createHermesReviewer({ spawn: spawn as never, env: safeEnv }).run("PRIVATE_PROMPT", {
      attemptId: reports.attemptId,
      onDiagnostic: async (diagnostics) => {
        await reports.onDiagnostic(diagnostics)
        if (diagnostics.stages.at(-1)?.state === "running") throw guard
      },
    }).then(() => null, (value) => value as HermesReviewerGuardError)
    expect(error).toBeInstanceOf(HermesReviewerGuardError)
    expect(error).toMatchObject({
      code: "review-cleanup-unconfirmed", status: 409,
      message: "该工单存在未确认清理的审查进程，已停止启动新审查。",
    })
    expect(error).not.toBe(guard)
    expect(error?.stack).not.toContain("SECRET")
    expect(JSON.stringify({ message: error?.message, reports: reports.reports })).not.toMatch(/SECRET|PRIVATE/)
    expect(spawn).not.toHaveBeenCalled()
  })

  it("reports a real terminal save failure after a trusted start guard as DIAGNOSTIC_SAVE_FAILED", async () => {
    const spawn = vi.fn()
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    const onDiagnostic = vi.fn(async (diagnostics: PreflightDiagnostics) => {
      if (diagnostics.stages.at(-1)?.state === "running") throw new HermesReviewerGuardError("review-cleanup-unconfirmed")
      throw new Error("SECRET_TERMINAL_SAVE_FAILURE")
    })
    const error = await reviewer.run("PRIVATE_PROMPT", { attemptId: "ATTEMPT-guard-save", onDiagnostic })
      .then(() => null, (value) => value as HermesReviewerError)
    expect(error).toBeInstanceOf(HermesReviewerError)
    expect(error).not.toBeInstanceOf(HermesReviewerGuardError)
    expect(error).toMatchObject({ failureCode: "DIAGNOSTIC_SAVE_FAILED", message: "Hermes 预检诊断保存失败。" })
    expect(error?.diagnostics?.stages[0]).toMatchObject({
      state: "failed", cleanupState: "not_spawned", failureCode: "CHECK_FAILED",
    })
    expect(onDiagnostic).toHaveBeenCalledTimes(2)
    const cached = diagnosticContext("ATTEMPT-cached-save")
    await expect(reviewer.run("PRIVATE_RETRY", cached)).rejects.toMatchObject({ failureCode: "DIAGNOSTIC_SAVE_FAILED" })
    expect(JSON.stringify({ message: error?.message, diagnostics: error?.diagnostics, reports: cached.reports }))
      .not.toMatch(/SECRET|PRIVATE/)
    expect(spawn).not.toHaveBeenCalled()
  })

  it.each([0, 1] as const)("fails closed when the phase save #%s rejects", async (saveIndex) => {
    const spawn = createSpawn(healthySequence())
    let count = 0
    const context = {
      attemptId: "ATTEMPT-save", onDiagnostic: vi.fn(async () => {
        if (count++ === saveIndex) throw new Error("PRIVATE_SAVE_ERROR")
      }),
    }
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    const error = await reviewer.run("PRIVATE_PROMPT", context).then(() => null, (value) => value as HermesReviewerError)
    expect(error).toMatchObject({ failureCode: "DIAGNOSTIC_SAVE_FAILED" })
    expect(error?.message).not.toContain("PRIVATE")
    expect(error?.diagnostics?.stages[0]).toMatchObject({ state: "failed", failureCode: "DIAGNOSTIC_SAVE_FAILED" })
    expect(spawn).toHaveBeenCalledTimes(saveIndex)
    const retry = diagnosticContext("ATTEMPT-retry")
    await expect(reviewer.run("retry", retry)).rejects.toMatchObject({ failureCode: "DIAGNOSTIC_SAVE_FAILED" })
    expect(spawn).toHaveBeenCalledTimes(saveIndex)
  })

  it("isolates a joined caller's save failure from the owner's successful preflight", async () => {
    const spawn = createSpawn([...healthySequence(), { stdout: VALID_OUTPUT }])
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    const owner = reviewer.run("owner", diagnosticContext("ATTEMPT-owner"))
    const joined = reviewer.run("joined", {
      attemptId: "ATTEMPT-joined", onDiagnostic: async () => { throw new Error("PRIVATE_SAVE") },
    }).then(() => null, (error) => error as HermesReviewerError)
    await expect(owner).resolves.toBe(VALID_OUTPUT)
    expect(await joined).toMatchObject({ failureCode: "DIAGNOSTIC_SAVE_FAILED" })
    expect(spawn).toHaveBeenCalledTimes(4)
    await expect(reviewer.run("cached", diagnosticContext("ATTEMPT-cached"))).resolves.toBe(VALID_OUTPUT)
    expect(spawn).toHaveBeenCalledTimes(5)
  })

  it("does not allow callback mutation to contaminate the original or cached diagnostics", async () => {
    const spawn = createSpawn([...healthySequence(), { stdout: VALID_OUTPUT }])
    const reviewer = createHermesReviewer({ spawn: spawn as never, env: safeEnv })
    await reviewer.run("first", {
      attemptId: "ATTEMPT-owner", onDiagnostic: async (report) => {
        report.stages[0].phase = "invalid_toolset"
        Object.assign(report.stages[0], { secret: "PRIVATE_MUTATION" })
        report.sourceAttemptId = "PRIVATE_MUTATION"
      },
    })
    const context = diagnosticContext("ATTEMPT-cached")
    await reviewer.run("second", context)
    expect(context.reports[0].stages.map((stage) => stage.phase)).toEqual(phases)
    expect(JSON.stringify(context.reports)).not.toContain("PRIVATE_MUTATION")
    expect(context.reports[0].sourceAttemptId).toBe("ATTEMPT-owner")
  })

  it.each(["", "with spaces", "line\nfeed", "中", "x".repeat(65)])("rejects an unsafe attempt ID before spawn (%#)", async (attemptId) => {
    const spawn = vi.fn()
    await expect(createHermesReviewer({ spawn: spawn as never, env: safeEnv }).run("prompt", diagnosticContext(attemptId)))
      .rejects.toMatchObject({ failureCode: "VALIDATION_FAILED" })
    expect(spawn).not.toHaveBeenCalled()
  })
})

describe("normal adapter diagnostics remain compatible with the parser and fixture Store", () => {
  const cap = 8 * 1024 * 1024
  const header = "--oneshot --toolsets"
  const untouched = {
    pid: null, spawnObserved: false, terminationRequested: false, killRequestResult: "not_requested",
    exitObserved: false, closeObserved: false, exitCode: null, signal: null,
    stdoutBytes: 0, stderrBytes: 0, stdoutCapturedBytes: 0, stderrCapturedBytes: 0,
    stdoutOmittedBytes: 0, stderrOmittedBytes: 0, stdoutLimited: false, stderrLimited: false,
    utf8TailMask: 0, checksMask: 0, countsSaturated: false,
  } satisfies Partial<PreflightStage>

  type AdapterMatrixCase = {
    label: string
    behavior?: () => FakeBehavior
    spawnThrows?: boolean
    preAborted?: boolean
    rejectInitialSave?: boolean
    rejectInitialGuard?: "review-cleanup-unconfirmed" | "review-already-running"
    waitMs?: number
    failureCode?: Exclude<PreflightStage["failureCode"], null>
    spawnCalls: number
    expected: Partial<PreflightStage>
  }

  const cases: AdapterMatrixCase[] = [
    { label: "normal closed success", spawnCalls: 4, expected: { state: "passed", cleanupState: "closed", exitObserved: true, closeObserved: true, checksMask: 7 } },
    { label: "successful close without exit", behavior: () => ({ stdout: header, emitExit: false }), spawnCalls: 4, expected: { state: "passed", cleanupState: "closed", exitObserved: false, closeObserved: true, exitCode: 0, checksMask: 7 } },
    { label: "sync spawn throw", spawnThrows: true, failureCode: "SPAWN_FAILED", spawnCalls: 1, expected: { ...untouched, state: "failed", cleanupState: "not_spawned", failureCode: "SPAWN_FAILED" } },
    { label: "owner pre-abort", preAborted: true, failureCode: "ABORTED", spawnCalls: 0, expected: { ...untouched, state: "failed", cleanupState: "not_spawned", failureCode: "ABORTED" } },
    { label: "start save failure", rejectInitialSave: true, failureCode: "DIAGNOSTIC_SAVE_FAILED", spawnCalls: 0, expected: { ...untouched, state: "failed", cleanupState: "not_spawned", failureCode: "DIAGNOSTIC_SAVE_FAILED" } },
    { label: "trusted start guard", rejectInitialGuard: "review-cleanup-unconfirmed", spawnCalls: 0, expected: { ...untouched, state: "failed", cleanupState: "not_spawned", failureCode: "CHECK_FAILED" } },
    {
      label: "async spawn error followed by close without exit",
      behavior: () => ({ spawnObserved: false, error: new Error("private spawn detail"), killResult: false, errorClose: { exitCode: -4058 } }),
      failureCode: "SPAWN_FAILED", spawnCalls: 1,
      expected: { state: "failed", cleanupState: "closed", spawnObserved: false, pid: null, exitObserved: false, closeObserved: true, exitCode: -4058, signal: null, terminationRequested: true, killRequestResult: "refused" },
    },
    {
      label: "timeout with accepted kill and observed close", behavior: () => ({ hang: true }), waitMs: 30_000,
      failureCode: "TIMEOUT", spawnCalls: 1,
      expected: { state: "failed", cleanupState: "closed", terminationRequested: true, killRequestResult: "accepted", exitObserved: true, closeObserved: true, signal: "SIGTERM" },
    },
    {
      label: "accepted kill without exit or close", behavior: () => ({ hang: true, killExit: false, killClose: false }), waitMs: 32_000,
      failureCode: "TIMEOUT", spawnCalls: 1,
      expected: { state: "cleanup_unconfirmed", cleanupState: "unconfirmed", terminationRequested: true, killRequestResult: "accepted", exitObserved: false, closeObserved: false, exitCode: null, signal: null },
    },
    ...([false, "missing", "throw"] as const).map((killResult): AdapterMatrixCase => ({
      label: `timeout kill ${killResult}`, behavior: () => ({ hang: true, killResult }), waitMs: 32_000,
      failureCode: "TIMEOUT", spawnCalls: 1,
      expected: { state: "cleanup_unconfirmed", cleanupState: "unconfirmed", terminationRequested: true, killRequestResult: killResult === false ? "refused" : killResult === "missing" ? "unavailable" : "threw", exitObserved: false, closeObserved: false, exitCode: null, signal: null },
    })),
    {
      label: "accepted kill with exit but no close", behavior: () => ({ hang: true, killClose: false }), waitMs: 32_000,
      failureCode: "TIMEOUT", spawnCalls: 1,
      expected: { state: "cleanup_unconfirmed", cleanupState: "exit_only", terminationRequested: true, killRequestResult: "accepted", exitObserved: true, closeObserved: false, signal: "SIGTERM" },
    },
    {
      label: "natural exit without close or kill", behavior: () => ({ stdout: header, emitClose: false }), waitMs: 2_000,
      failureCode: "CLEANUP_UNCONFIRMED", spawnCalls: 1,
      expected: { state: "cleanup_unconfirmed", cleanupState: "exit_only", terminationRequested: false, killRequestResult: "not_requested", exitObserved: true, closeObserved: false, exitCode: 0, signal: null },
    },
    {
      label: "stdout overflow with partial UTF-8 tail", behavior: () => ({ stdoutChunks: [Buffer.concat([Buffer.from(header), Buffer.alloc(cap - Buffer.byteLength(header) - 1, 0x61), Buffer.from([0xe4])]), Buffer.from("x")] }),
      failureCode: "OUTPUT_LIMIT", spawnCalls: 1,
      expected: { state: "failed", cleanupState: "closed", stdoutBytes: cap + 1, stdoutCapturedBytes: cap, stdoutOmittedBytes: 1, stdoutLimited: true, utf8TailMask: 1, checksMask: 0 },
    },
    {
      label: "stderr overflow with partial UTF-8 tail", behavior: () => ({ stdout: header, stderrChunks: [Buffer.concat([Buffer.alloc(cap - 1, 0x61), Buffer.from([0xf0])]), Buffer.from("x")] }),
      failureCode: "OUTPUT_LIMIT", spawnCalls: 1,
      expected: { state: "failed", cleanupState: "closed", stderrBytes: cap + 1, stderrCapturedBytes: cap, stderrOmittedBytes: 1, stderrLimited: true, utf8TailMask: 2, checksMask: 0 },
    },
    {
      label: "exact independent 8MiB stream bounds", behavior: () => ({ stdoutChunks: [Buffer.concat([Buffer.from(header), Buffer.alloc(cap - Buffer.byteLength(header), 0x61)])], stderrChunks: [Buffer.alloc(cap, 0x61)] }),
      spawnCalls: 4,
      expected: { state: "passed", cleanupState: "closed", stdoutBytes: cap, stdoutCapturedBytes: cap, stdoutOmittedBytes: 0, stdoutLimited: false, stderrBytes: cap, stderrCapturedBytes: cap, stderrOmittedBytes: 0, stderrLimited: false, utf8TailMask: 0, checksMask: 7 },
    },
    {
      label: "natural UTF-8 tails without output clipping", behavior: () => ({ stdoutChunks: [Buffer.concat([Buffer.from(header), Buffer.from([0xe4])])], stderrChunks: [Buffer.from([0xf0])] }),
      spawnCalls: 4,
      expected: { state: "passed", cleanupState: "closed", stdoutLimited: false, stderrLimited: false, stdoutOmittedBytes: 0, stderrOmittedBytes: 0, utf8TailMask: 3, checksMask: 7 },
    },
    {
      label: "split complete UTF-8 remains unmasked", behavior: () => {
        const output = Buffer.from(header + "证🔎")
        const split = Buffer.byteLength(header) + 1
        return { stdoutChunks: [output.subarray(0, split), output.subarray(split)] }
      }, spawnCalls: 4,
      expected: { state: "passed", cleanupState: "closed", stdoutBytes: Buffer.byteLength(header + "证🔎"), stdoutLimited: false, utf8TailMask: 0, checksMask: 7 },
    },
    { label: "PID zero is projected as null", behavior: () => ({ stdout: header, pid: 0 }), spawnCalls: 4, expected: { state: "passed", cleanupState: "closed", spawnObserved: true, pid: null, checksMask: 7 } },
    { label: "PID beyond uint32 is projected as null", behavior: () => ({ stdout: header, pid: 0x100000000 }), spawnCalls: 4, expected: { state: "passed", cleanupState: "closed", spawnObserved: true, pid: null, checksMask: 7 } },
  ]

  function fixtureHandoff(): ReviewHandoff {
    const head = "a".repeat(40)
    return {
      schemaVersion: 1, status: "ready", attempts: [],
      snapshot: {
        schemaVersion: 1, snapshotId: `HERMES-MATRIX-${head}`, taskId: "HERMES-MATRIX-TASK",
        projectId: "offline-fixture", sessionId: "matrix-session", repositoryRoot: "C:/inert-fixture",
        branch: "fixture-branch", baseCommit: "b".repeat(40), headCommit: head,
        commits: [{ hash: head, committedAt: "2026-10-12T00:00:00.000Z", subject: "inert fixture" }],
        changedFiles: [{ path: "fixture.ts", status: "M", safeToExpand: true }], diffStat: "1 file changed",
        diffSha256: "c".repeat(64), verification: [], warnings: [], createdAt: "2026-10-12T00:00:00.000Z",
      },
    }
  }

  it.each(cases)("parses and persists factual adapter evidence: $label", async (scenario) => {
    const fixture = await mkdtemp(join(tmpdir(), "dcos-hermes-diagnostics-matrix-"))
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
      vi.setSystemTime(new Date("2026-10-12T00:00:00.000Z"))
      const paths = createReviewRuntimePaths({ DCOS_RUNTIME_DIR: fixture })
      const store = createReviewHandoffStore({ paths })
      const value = fixtureHandoff()
      await store.createHandoff(value)
      const attempt = await store.startAttempt(value.snapshot.snapshotId, "inert-fake-child", "no-model", new Date())
      const observed: PreflightDiagnostics[] = []
      const saved: PreflightDiagnostics[] = []
      let notifySpawn: () => void = () => {}
      const spawned = new Promise<void>((resolve) => { notifySpawn = resolve })
      const behaviors = healthySequence()
      if (scenario.behavior) behaviors[0] = scenario.behavior()
      let index = 0
      const children: Array<ReturnType<typeof fakeChild>> = []
      const spawn = vi.fn(() => {
        if (scenario.spawnThrows) throw new Error("private synchronous spawn detail")
        const child = fakeChild(behaviors[Math.min(index++, behaviors.length - 1)])
        children.push(child)
        notifySpawn()
        return child
      })
      const controller = new AbortController()
      if (scenario.preAborted) controller.abort()
      const completion = createHermesReviewer({ spawn: spawn as never, env: { HERMES_REVIEW_COMMAND: "hermes" }, lifecycleSignal: controller.signal }).run("inert fixture prompt", {
        attemptId: attempt.attemptId,
        onDiagnostic: async (diagnostics) => {
          observed.push(structuredClone(diagnostics))
          const parsed = parsePreflightDiagnostics(diagnostics)
          expect(parsed).toEqual(diagnostics)
          if (observed.length === 1 && scenario.rejectInitialGuard) throw new HermesReviewerGuardError(scenario.rejectInitialGuard)
          if (observed.length === 1 && scenario.rejectInitialSave) throw new Error("private initial save detail")
          await store.updateHandoff(value.snapshot.snapshotId, (current) => ({
            next: { ...current, attempts: current.attempts.map((item) => item.attemptId === attempt.attemptId ? { ...item, preflightDiagnostics: parsed } : item) },
            result: undefined,
          }))
          saved.push(parsed)
        },
      }).then((output) => ({ output, error: null }), (error: unknown) => ({ output: null, error }))
      if (scenario.waitMs !== undefined) {
        await spawned
        await vi.advanceTimersByTimeAsync(scenario.waitMs)
      }
      const result = await completion
      if (scenario.rejectInitialGuard) {
        expect(result.error).toBeInstanceOf(HermesReviewerGuardError)
        expect(result.error).toMatchObject({ code: scenario.rejectInitialGuard, status: 409 })
      } else if (scenario.failureCode) {
        expect(result.error).toBeInstanceOf(HermesReviewerError)
        expect(result.error).toMatchObject({ failureCode: scenario.failureCode })
      } else {
        expect(result.error).toBeNull()
        expect(result.output).toBe(VALID_OUTPUT)
      }
      expect(spawn).toHaveBeenCalledTimes(scenario.spawnCalls)
      expect(observed.at(-1)!.stages[0]).toMatchObject(scenario.expected)
      for (const report of observed) {
        expect(parsePreflightDiagnostics(report)).toEqual(report)
        expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThanOrEqual(8192)
        for (const stage of report.stages) {
          if (stage.cleanupState === "not_spawned") expect(stage).toMatchObject(untouched)
          expect(stage.countsSaturated).toBe(false)
          expect(stage.stdoutBytes).toBe(stage.stdoutCapturedBytes + stage.stdoutOmittedBytes)
          expect(stage.stderrBytes).toBe(stage.stderrCapturedBytes + stage.stderrOmittedBytes)
          expect(stage.stdoutCapturedBytes).toBeLessThanOrEqual(cap)
          expect(stage.stderrCapturedBytes).toBeLessThanOrEqual(cap)
          expect(stage.stdoutLimited).toBe(stage.stdoutOmittedBytes > 0)
          expect(stage.stderrLimited).toBe(stage.stderrOmittedBytes > 0)
        }
      }
      const recreated = createReviewHandoffStore({ paths })
      expect((await recreated.getHandoff(value.snapshot.snapshotId))?.attempts[0].preflightDiagnostics).toEqual(saved.at(-1))
      if (scenario.expected.closeObserved === false) {
        expect(saved.at(-1)!.stages[0].closeObserved).toBe(false)
        expect(saved.at(-1)!.stages[0].cleanupState).not.toBe("closed")
      }
      if (scenario.expected.terminationRequested === false && children[0]) expect(children[0].kill).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      if (dirname(resolve(fixture)) !== resolve(tmpdir()) || !basename(fixture).startsWith("dcos-hermes-diagnostics-matrix-")) {
        throw new Error("refusing to remove an unowned diagnostic fixture path")
      }
      await rm(fixture, { recursive: true, force: true })
    }
  })
})
