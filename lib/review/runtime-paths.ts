import { lstat, mkdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

const RUNTIME_ID = /^[A-Za-z0-9._-]{1,160}$/
const MANAGED_DIRECTORIES = ["task-contexts", "review-handoffs", "review-outputs"] as const

type ReviewRuntimeEnv = Record<string, string | undefined>

export type ReviewRuntimePaths = {
  root: string
  context(sessionId: string): string
  handoff(snapshotId: string): string
  rawOutput(attemptId: string): string
  ensureSafe(): Promise<void>
}

function resolveRuntimeRoot(env: ReviewRuntimeEnv): string {
  const explicit = env.DCOS_RUNTIME_DIR?.trim()
  if (explicit) return path.resolve(explicit)

  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homedir(), "AppData", "Local")
    return path.resolve(localAppData, "digital-court-os")
  }

  const home = env.HOME?.trim() || homedir()
  return path.resolve(home, ".local", "state", "digital-court-os")
}

function assertRuntimeId(value: string): string {
  if (!RUNTIME_ID.test(value)) {
    throw new Error("运行态标识非法：仅允许 1-160 位字母、数字、点、下划线或连字符。")
  }
  return value
}

function assertContained(root: string, candidate: string): string {
  const relative = path.relative(root, candidate)
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("运行态路径越界。")
  }
  return candidate
}

async function rejectSymbolicLink(target: string): Promise<boolean> {
  try {
    const stats = await lstat(target)
    if (stats.isSymbolicLink()) {
      throw new Error(`运行态目录不允许符号链接或 junction：${target}`)
    }
    if (!stats.isDirectory()) {
      throw new Error(`运行态路径必须是目录：${target}`)
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

export function createReviewRuntimePaths(
  env: ReviewRuntimeEnv = process.env,
): ReviewRuntimePaths {
  const root = resolveRuntimeRoot(env)
  const directory = (name: (typeof MANAGED_DIRECTORIES)[number]) =>
    assertContained(root, path.join(root, name))
  const file = (name: (typeof MANAGED_DIRECTORIES)[number], id: string, extension: string) =>
    assertContained(root, path.join(directory(name), `${assertRuntimeId(id)}${extension}`))

  return {
    root,
    context: (sessionId) => file("task-contexts", sessionId, ".json"),
    handoff: (snapshotId) => file("review-handoffs", snapshotId, ".json"),
    rawOutput: (attemptId) => file("review-outputs", attemptId, ".txt"),
    async ensureSafe() {
      const rootExists = await rejectSymbolicLink(root)
      if (!rootExists) await mkdir(root, { recursive: true })

      const realRoot = await realpath(root)
      for (const name of MANAGED_DIRECTORIES) {
        const target = directory(name)
        const exists = await rejectSymbolicLink(target)
        if (!exists) await mkdir(target)
        await rejectSymbolicLink(target)

        const realTarget = await realpath(target)
        assertContained(realRoot, realTarget)
      }
    },
  }
}
