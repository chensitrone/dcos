import { spawn } from "node:child_process"
import { realpathSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"

export type DshInvocation = {
  command: string
  prefixArgs: string[]
  version?: string
}

export type DshProcessOutcome = {
  kind: "exited" | "timeout" | "output-limit" | "spawn-error"
  exitCode: number | null
  signal: NodeJS.Signals | null
  pid?: number
  stdout: string
  stderr: string
  startedAt: string
  finishedAt: string
  cleanupConfirmed: boolean
  errorMessage?: string
}

export type DshProcessLifecycleEvent =
  | {
      type: "spawn-returned"
      timestamp: string
      pid?: number
    }
  | {
      type: "spawn-succeeded"
      timestamp: string
      pid?: number
    }
  | {
      type: "process-exit"
      timestamp: string
      pid?: number
      exitCode: number | null
      signal: NodeJS.Signals | null
      outcomeKind: "exited" | "timeout" | "output-limit"
    }

export type DshProcessLifecycleObserver = (event: DshProcessLifecycleEvent) => void

export type DshRunInput = {
  invocation: DshInvocation
  args: string[]
  cwd: string
  timeoutMs: number
  maxOutputBytes?: number
  killGraceMs?: number
  env?: NodeJS.ProcessEnv
  onLifecycleEvent?: DshProcessLifecycleObserver
}

export type DshProcessRunner = (input: DshRunInput) => Promise<DshProcessOutcome>

type ResolveDshInvocationOptions = {
  packageJsonPath?: string
  appData?: string
  nodeExecutable?: string
}

type DshPackageJson = {
  name?: unknown
  version?: unknown
  bin?: unknown
}

const DEFAULT_OUTPUT_LIMIT = 64 * 1024
const DEFAULT_KILL_GRACE_MS = 1_000

function isInside(root: string, candidate: string): boolean {
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root
  const normalizedCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate
  const pathFromRoot = relative(normalizedRoot, normalizedCandidate)
  return pathFromRoot === "" || (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot))
}

function readDshBin(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value
  if (
    typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).dsh === "string"
  ) {
    return (value as Record<string, string>).dsh
  }
  return null
}

export function resolveDshInvocation(
  options: ResolveDshInvocationOptions = {},
): DshInvocation {
  const appData = options.appData ?? process.env.APPDATA
  const packageJsonPath = options.packageJsonPath ?? (
    appData
      ? resolve(appData, "npm", "node_modules", "@deepseek-ai", "dsh", "package.json")
      : null
  )
  if (!packageJsonPath) {
    throw new Error("无法定位 dsh：APPDATA 未设置且未提供 packageJsonPath。")
  }

  const canonicalPackageJson = realpathSync.native(packageJsonPath)
  const packageRoot = realpathSync.native(dirname(canonicalPackageJson))
  const packageData = JSON.parse(readFileSync(canonicalPackageJson, "utf8")) as DshPackageJson
  const bin = readDshBin(packageData.bin)

  if (packageData.name !== "@deepseek-ai/dsh" || !bin) {
    throw new Error("dsh package.json 缺少受支持的官方 bin 契约。")
  }

  const entrypoint = realpathSync.native(resolve(packageRoot, bin))
  if (!isInside(packageRoot, entrypoint)) {
    throw new Error("dsh entrypoint 超出官方包目录。")
  }

  return {
    command: realpathSync.native(options.nodeExecutable ?? process.execPath),
    prefixArgs: [entrypoint],
    version: typeof packageData.version === "string" ? packageData.version : undefined,
  }
}

export function buildDshEnvironment(
  source: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv {
  const allowedKeys = [
    "ALL_PROXY",
    "APPDATA",
    "COMSPEC",
    "DEEPSEEK_API_KEY",
    "DSH_HOME",
    "HOME",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "LANG",
    "LC_ALL",
    "LOCALAPPDATA",
    "NODE_EXTRA_CA_CERTS",
    "NODE_ENV",
    "NO_PROXY",
    "PATH",
    "PATHEXT",
    "SSL_CERT_DIR",
    "SSL_CERT_FILE",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "WINDIR",
  ]
  const result = {
    NODE_ENV: source.NODE_ENV ?? process.env.NODE_ENV ?? "production",
  } as NodeJS.ProcessEnv
  const sourceEntries = new Map(
    Object.entries(source).map(([key, value]) => [key.toUpperCase(), { key, value }]),
  )

  for (const allowedKey of allowedKeys) {
    const entry = sourceEntries.get(allowedKey)
    if (entry?.value !== undefined) result[entry.key] = entry.value
  }
  return result
}

export const runDshProcess: DshProcessRunner = (input) => new Promise((resolveOutcome) => {
  const startedAt = new Date().toISOString()
  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_OUTPUT_LIMIT
  const killGraceMs = input.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let capturedBytes = 0
  let stopReason: "timeout" | "output-limit" | null = null
  let settled = false
  let closed = false
  let timeoutHandle: NodeJS.Timeout | undefined = undefined
  let forceKillHandle: NodeJS.Timeout | undefined
  let cleanupDeadlineHandle: NodeJS.Timeout | undefined

  const observe = (event: DshProcessLifecycleEvent) => {
    try {
      input.onLifecycleEvent?.(event)
    } catch {
      // Lifecycle diagnostics must never change the process outcome.
    }
  }

  const finish = (
    kind: DshProcessOutcome["kind"],
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    cleanupConfirmed: boolean,
    pid?: number,
    errorMessage?: string,
  ) => {
    if (settled) return
    settled = true
    if (timeoutHandle) clearTimeout(timeoutHandle)
    if (forceKillHandle) clearTimeout(forceKillHandle)
    if (cleanupDeadlineHandle) clearTimeout(cleanupDeadlineHandle)
    resolveOutcome({
      kind,
      exitCode,
      signal,
      pid,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
      startedAt,
      finishedAt: new Date().toISOString(),
      cleanupConfirmed,
      errorMessage,
    })
  }

  let child: ReturnType<typeof spawn>
  try {
    child = spawn(input.invocation.command, [...input.invocation.prefixArgs, ...input.args], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch (error) {
    finish("spawn-error", null, null, true, undefined, error instanceof Error ? error.message : String(error))
    return
  }
  observe({ type: "spawn-returned", timestamp: new Date().toISOString(), pid: child.pid })

  const requestStop = () => {
    if (closed) return
    child.kill()

    forceKillHandle = setTimeout(() => {
      if (closed || !Number.isInteger(child.pid)) return
      if (process.platform === "win32") {
        const killer = spawn(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          { shell: false, windowsHide: true, stdio: "ignore" },
        )
        killer.on("error", () => undefined)
      } else {
        child.kill("SIGKILL")
      }
    }, killGraceMs)

    cleanupDeadlineHandle = setTimeout(() => {
      finish(stopReason ?? "spawn-error", null, null, false, child.pid, "子进程清理未在限时内确认。")
    }, killGraceMs * 3)
  }

  const capture = (target: Buffer[], chunk: Buffer) => {
    if (capturedBytes >= maxOutputBytes) return
    const remaining = maxOutputBytes - capturedBytes
    const accepted = chunk.subarray(0, remaining)
    target.push(accepted)
    capturedBytes += accepted.length
    if (accepted.length < chunk.length && !stopReason) {
      stopReason = "output-limit"
      requestStop()
    }
  }

  child.stdout?.on("data", (chunk: Buffer) => capture(stdoutChunks, chunk))
  child.stderr?.on("data", (chunk: Buffer) => capture(stderrChunks, chunk))
  child.once("spawn", () => {
    observe({ type: "spawn-succeeded", timestamp: new Date().toISOString(), pid: child.pid })
  })
  child.once("exit", (exitCode, signal) => {
    observe({
      type: "process-exit",
      timestamp: new Date().toISOString(),
      pid: child.pid,
      exitCode,
      signal,
      outcomeKind: stopReason ?? "exited",
    })
  })
  child.once("error", (error) => {
    if (stopReason) return
    finish("spawn-error", null, null, true, child.pid, error.message)
  })
  child.once("close", (exitCode, signal) => {
    closed = true
    finish(stopReason ?? "exited", exitCode, signal, true, child.pid)
  })

  timeoutHandle = setTimeout(() => {
    if (closed || stopReason) return
    stopReason = "timeout"
    requestStop()
  }, input.timeoutMs)
})
