import { existsSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { isScheduledCounterLockContention, ScheduledWorkflowCounterStore, scheduledWorkflowWindowKey } from "@/lib/scheduled-workflow/counter-store"

describe("scheduled workflow durable counters", () => {
  it("read-only access does not create the counter root", async () => {
    const root = path.join(await mkdtemp(path.join(tmpdir(), "sw-counter-read-")), "missing")
    const store = new ScheduledWorkflowCounterStore(root)
    await expect(store.read()).resolves.toMatchObject({ version: 1, revision: 0, windows: {} })
    expect(existsSync(path.join(root, "counters"))).toBe(false)
  })

  it("window key is deterministic and duration-scoped", () => {
    const a = scheduledWorkflowWindowKey("policy-1", "2026-08-24T10:00:00Z", 3_600_000)
    const b = scheduledWorkflowWindowKey("policy-1", "2026-08-24T10:59:59Z", 3_600_000)
    const c = scheduledWorkflowWindowKey("policy-1", "2026-08-24T11:00:00Z", 3_600_000)
    expect(a).toBe(b)
    expect(c).not.toBe(a)
  })

  it("treats Windows EPERM as contention only when the lock file is observable", () => {
    const exists = Object.assign(new Error("exists"), { code: "EEXIST" })
    const windowsTransient = Object.assign(new Error("transient"), { code: "EPERM" })
    const denied = Object.assign(new Error("denied"), { code: "EACCES" })

    expect(isScheduledCounterLockContention(exists, { platform: "win32", lockExists: false })).toBe(true)
    expect(isScheduledCounterLockContention(exists, { platform: "linux", lockExists: false })).toBe(true)
    expect(isScheduledCounterLockContention(windowsTransient, { platform: "win32", lockExists: true })).toBe(true)
    expect(isScheduledCounterLockContention(windowsTransient, { platform: "win32", lockExists: false })).toBe(false)
    expect(isScheduledCounterLockContention(windowsTransient, { platform: "linux", lockExists: true })).toBe(false)
    expect(isScheduledCounterLockContention(denied, { platform: "win32", lockExists: true })).toBe(false)
  })

  it("same proposal id replays without consuming rate twice", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sw-counter-"))
    const store = new ScheduledWorkflowCounterStore(root)
    const windowKey = "policy-1|window-1"
    expect(await store.recordProposal({ windowKey, proposalId: "p-1", maxProposals: 1 })).toEqual({ allowed: true, reused: false, count: 1 })
    expect(await store.recordProposal({ windowKey, proposalId: "p-1", maxProposals: 1 })).toEqual({ allowed: true, reused: true, count: 1 })
    expect(await store.recordProposal({ windowKey, proposalId: "p-2", maxProposals: 1 })).toEqual({ allowed: false, reused: false, count: 1 })
  })

  it("concurrent distinct proposals cannot overshoot maxProposals", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sw-counter-race-"))
    const store = new ScheduledWorkflowCounterStore(root)
    const windowKey = "policy-1|window-race"
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      store.recordProposal({ windowKey, proposalId: `p-${index}`, maxProposals: 3 }),
    ))
    expect(results.filter((result) => result.allowed)).toHaveLength(3)
    expect((await store.read()).windows[windowKey]?.proposalIds).toHaveLength(3)
  })

  it("same would-admit evaluation replays while distinct evaluations respect the ceiling", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sw-counter-admit-"))
    const store = new ScheduledWorkflowCounterStore(root)
    const windowKey = "policy-1|window-admit"
    expect(await store.recordWouldAdmit({ windowKey, evaluationKey: "e-1", maxWouldAdmit: 1 })).toEqual({ allowed: true, reused: false, count: 1 })
    expect(await store.recordWouldAdmit({ windowKey, evaluationKey: "e-1", maxWouldAdmit: 1 })).toEqual({ allowed: true, reused: true, count: 1 })
    expect(await store.recordWouldAdmit({ windowKey, evaluationKey: "e-2", maxWouldAdmit: 1 })).toEqual({ allowed: false, reused: false, count: 1 })
  })
})
