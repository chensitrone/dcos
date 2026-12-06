import "server-only"

import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

import { resolveScheduledWorkflowRoot } from "@/lib/scheduled-workflow/runtime-root"
import type { ScheduledWorkflowCounters } from "@/lib/scheduled-workflow/types"

type WindowUsage = { proposalIds: string[]; wouldAdmitKeys: string[] }
type State = { version: 1; revision: number; windows: Record<string, WindowUsage> }

const emptyState = (): State => ({ version: 1, revision: 0, windows: {} })

export function isScheduledCounterLockContention(
  error: unknown,
  options: { platform?: NodeJS.Platform; lockExists?: boolean } = {},
): boolean {
  const code = (error as NodeJS.ErrnoException).code
  if (code === "EEXIST") return true
  return (options.platform ?? process.platform) === "win32"
    && code === "EPERM"
    && options.lockExists === true
}

export function scheduledWorkflowWindowKey(policyId: string, timestamp: string, durationMs: number): string {
  const ms = Date.parse(timestamp)
  if (!Number.isFinite(ms) || !Number.isInteger(durationMs) || durationMs < 1) throw new Error("scheduled-counter-invalid-window")
  return `${policyId}|${Math.floor(ms / durationMs) * durationMs}|${durationMs}`
}

export class ScheduledWorkflowCounterStore {
  private readonly root: string
  private readonly file: string
  private readonly lock: string

  constructor(root = resolveScheduledWorkflowRoot()) {
    this.root = path.join(root, "counters")
    this.file = path.join(this.root, "state.json")
    this.lock = path.join(this.root, ".lock")
  }

  private async load(): Promise<State> {
    try {
      const stat = await fs.lstat(this.root)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("unsafe scheduled counter root")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState()
      throw error
    }
    try {
      const stat = await fs.lstat(this.file)
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("unsafe scheduled counter state")
      const value = JSON.parse(await fs.readFile(this.file, "utf8")) as State
      if (value.version !== 1 || !Number.isInteger(value.revision) || value.revision < 0 || typeof value.windows !== "object" || value.windows === null) throw new Error("scheduled-counter-corrupt")
      for (const usage of Object.values(value.windows)) {
        if (!Array.isArray(usage.proposalIds) || !Array.isArray(usage.wouldAdmitKeys)) throw new Error("scheduled-counter-corrupt")
      }
      return value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState()
      throw error
    }
  }

  async read(): Promise<State> {
    return structuredClone(await this.load())
  }

  async readCounters(input: { windowKey: string; openProposalsForTask: number; concurrentScheduledExecutions: number }): Promise<ScheduledWorkflowCounters> {
    const state = await this.load()
    const usage = state.windows[input.windowKey] ?? { proposalIds: [], wouldAdmitKeys: [] }
    return {
      proposalsInWindow: usage.proposalIds.length,
      wouldAdmitInWindow: usage.wouldAdmitKeys.length,
      concurrentScheduledExecutions: input.concurrentScheduledExecutions,
      openProposalsForTask: input.openProposalsForTask,
    }
  }

  private async withLock<T>(work: (state: State) => Promise<{ state: State; result: T }>): Promise<T> {
    await fs.mkdir(this.root, { recursive: true })
    const rootStat = await fs.lstat(this.root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("unsafe scheduled counter root")
    let handle: fs.FileHandle | null = null
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        handle = await fs.open(this.lock, "wx")
        break
      } catch (error) {
        let lockExists = false
        if ((error as NodeJS.ErrnoException).code === "EPERM" && process.platform === "win32") {
          lockExists = await fs.lstat(this.lock).then(() => true).catch(() => false)
        }
        if (!isScheduledCounterLockContention(error, { lockExists })) throw error
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
    }
    if (!handle) throw new Error("scheduled-counter-lock-timeout")
    try {
      const current = await this.load()
      const { state, result } = await work(structuredClone(current))
      state.version = 1
      state.revision = current.revision + 1
      const temp = path.join(this.root, `.state.${randomUUID()}.tmp`)
      await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
      await fs.rename(temp, this.file)
      return result
    } finally {
      await handle.close().catch(() => undefined)
      await fs.unlink(this.lock).catch(() => undefined)
    }
  }

  async recordProposal(input: { windowKey: string; proposalId: string; maxProposals: number }): Promise<{ allowed: boolean; reused: boolean; count: number }> {
    return this.withLock<{ allowed: boolean; reused: boolean; count: number }>(async (state) => {
      const usage = state.windows[input.windowKey] ?? { proposalIds: [], wouldAdmitKeys: [] }
      state.windows[input.windowKey] = usage
      if (usage.proposalIds.includes(input.proposalId)) return { state, result: { allowed: true, reused: true, count: usage.proposalIds.length } }
      if (usage.proposalIds.length >= input.maxProposals) return { state, result: { allowed: false, reused: false, count: usage.proposalIds.length } }
      usage.proposalIds.push(input.proposalId)
      return { state, result: { allowed: true, reused: false, count: usage.proposalIds.length } }
    })
  }

  async recordWouldAdmit(input: { windowKey: string; evaluationKey: string; maxWouldAdmit: number }): Promise<{ allowed: boolean; reused: boolean; count: number }> {
    return this.withLock<{ allowed: boolean; reused: boolean; count: number }>(async (state) => {
      const usage = state.windows[input.windowKey] ?? { proposalIds: [], wouldAdmitKeys: [] }
      state.windows[input.windowKey] = usage
      if (usage.wouldAdmitKeys.includes(input.evaluationKey)) return { state, result: { allowed: true, reused: true, count: usage.wouldAdmitKeys.length } }
      if (usage.wouldAdmitKeys.length >= input.maxWouldAdmit) return { state, result: { allowed: false, reused: false, count: usage.wouldAdmitKeys.length } }
      usage.wouldAdmitKeys.push(input.evaluationKey)
      return { state, result: { allowed: true, reused: false, count: usage.wouldAdmitKeys.length } }
    })
  }
}
