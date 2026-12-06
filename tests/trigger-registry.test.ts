import path from "node:path"
import { NextRequest } from "next/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createTriggerRegistryHandler } from "@/app/api/court-board/trigger-registry/handler"
import { createTriggerRegistryService } from "@/lib/triggers/registry"
import {
  WINDOWS_TASK_OBSERVE_SCRIPT,
  createWindowsTaskObserver,
  parseWindowsTaskObservation,
  type WindowsTaskObservation,
} from "@/lib/triggers/windows-task-observer"

const NOW = new Date("2026-08-24T00:30:00.000Z")
const TEST_REPO_ROOT = process.platform === "win32" ? "C:\\repo" : "/repo"
const TEST_HEARTBEAT_SCRIPT = path.join(TEST_REPO_ROOT, "scripts", "heartbeat-dispatch.ps1")

function liveObservation(overrides: Partial<WindowsTaskObservation> = {}): WindowsTaskObservation {
  return {
    available: true,
    found: true,
    taskName: "DCOS-Heartbeat-Dispatch",
    taskPath: "\\",
    state: "Ready",
    enabled: true,
    description: "DCOS heartbeat",
    actions: [{
      execute: "powershell.exe",
      arguments: `-NoProfile -ExecutionPolicy Bypass -File "${TEST_HEARTBEAT_SCRIPT}"`,
      workingDirectory: null,
    }],
    triggers: [{
      cimClass: "MSFT_TaskDailyTrigger",
      startBoundary: "2026-07-27T08:30:00+08:00",
      enabled: true,
      daysInterval: 1,
      repetitionInterval: null,
      repetitionDuration: null,
    }],
    principal: { userId: "operator", logonType: "Interactive", runLevel: "Limited" },
    settings: { executionTimeLimit: "PT5M", multipleInstances: "IgnoreNew", startWhenAvailable: true },
    lastRunTime: "2026-08-24T08:30:01+08:00",
    nextRunTime: "2026-08-25T08:30:00+08:00",
    lastTaskResult: 0,
    numberOfMissedRuns: 0,
    ...overrides,
  }
}

function observer(value: WindowsTaskObservation) {
  return { observe: vi.fn(async () => value) }
}

describe("Windows scheduled-task read-only observer", () => {
  it("parses a sanitized Get-ScheduledTask JSON observation", () => {
    const parsed = parseWindowsTaskObservation(JSON.stringify({
      found: true,
      taskName: "DCOS-Heartbeat-Dispatch",
      taskPath: "\\",
      state: "Ready",
      enabled: true,
      description: "heartbeat",
      actions: [{ execute: "powershell.exe", arguments: "-File heartbeat-dispatch.ps1", workingDirectory: null }],
      triggers: [{ cimClass: "MSFT_TaskDailyTrigger", startBoundary: "2026-07-27T08:30:00+08:00", enabled: true, daysInterval: 1, repetitionInterval: "", repetitionDuration: "" }],
      principal: { userId: "operator", logonType: "Interactive", runLevel: "Limited" },
      settings: { executionTimeLimit: "PT5M", multipleInstances: "IgnoreNew", startWhenAvailable: true },
      lastRunTime: "2026-08-24T08:30:01+08:00",
      nextRunTime: "2026-08-25T08:30:00+08:00",
      lastTaskResult: 0,
      numberOfMissedRuns: 0,
    }))
    expect(parsed).toMatchObject({ available: true, found: true, enabled: true, lastTaskResult: 0 })
    expect(parsed.triggers?.[0]).toMatchObject({ daysInterval: 1, enabled: true })
  })

  it("uses only read cmdlets and passes task identity through environment", async () => {
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = []
    const current = createWindowsTaskObserver({
      platform: "win32",
      runner: async (input) => {
        calls.push(input)
        return { stdout: JSON.stringify({ found: false }), stderr: "" }
      },
    })
    await expect(current.observe({ taskName: "DCOS-Heartbeat-Dispatch", taskPath: "\\" })).resolves.toEqual({ available: true, found: false })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.file).toBe("powershell.exe")
    expect(calls[0]?.env.DCOS_OBSERVE_TASK_NAME).toBe("DCOS-Heartbeat-Dispatch")
    expect(calls[0]?.env.DCOS_OBSERVE_TASK_PATH).toBe("\\")
    expect(WINDOWS_TASK_OBSERVE_SCRIPT).toContain("Get-ScheduledTask")
    expect(WINDOWS_TASK_OBSERVE_SCRIPT).toContain("Get-ScheduledTaskInfo")
    expect(WINDOWS_TASK_OBSERVE_SCRIPT).not.toMatch(/Set-ScheduledTask|Register-ScheduledTask|Unregister-ScheduledTask|Start-ScheduledTask|Stop-ScheduledTask|New-ScheduledTask/i)
  })

  it("returns unavailable without command execution on non-Windows hosts", async () => {
    const runner = vi.fn(async () => ({ stdout: "", stderr: "" }))
    const current = createWindowsTaskObserver({ platform: "linux", runner })
    await expect(current.observe({ taskName: "X", taskPath: "\\" })).resolves.toEqual({
      available: false,
      found: false,
      error: "unsupported_platform",
    })
    expect(runner).not.toHaveBeenCalled()
  })
})

describe("P2 trigger registry projection", () => {
  it("projects live heartbeat state while keeping scheduler/execution authority false", async () => {
    const current = createTriggerRegistryService({
      observer: observer(liveObservation()),
      cwd: TEST_REPO_ROOT,
      now: () => NOW,
    })
    const registry = await current.getRegistry()
    expect(registry.authority).toEqual({
      mode: "observe_only",
      canMutateSchedules: false,
      canCreateTask: false,
      canCreateExecution: false,
      canFinalize: false,
    })
    expect(registry.metrics).toMatchObject({ total: 1, observed: 1, withDrift: 0, missingApprovedPolicyRef: 1, unmanagedRegistration: 1 })
    expect(registry.triggers[0]).toMatchObject({
      triggerId: "DCOS-Heartbeat-Dispatch",
      observationStatus: "observed",
      observedEnabled: true,
      cadence: "daily every 1 day(s) at 08:30:00",
      lastResult: 0,
      approvedPolicyRef: null,
      managedByDcos: false,
      driftCodes: [],
      provenanceGaps: ["approved_policy_ref_missing", "registration_provenance_unmanaged"],
      allowedEffect: {
        canWriteBoardSuggestion: true,
        canCreateTask: false,
        canCreateExecution: false,
        canChangeBoardStatus: false,
        canRunReviewer: false,
        canFinalize: false,
        canInvokeProvider: false,
      },
    })
  })

  it("reports host drift but never reconciles it", async () => {
    const currentObserver = observer(liveObservation({
      enabled: false,
      actions: [{ execute: "cmd.exe", arguments: "/c something", workingDirectory: null }],
      triggers: [{ cimClass: "MSFT_TaskDailyTrigger", startBoundary: "2026-07-27T09:00:00+08:00", enabled: true, daysInterval: 2, repetitionInterval: null, repetitionDuration: null }],
      principal: { userId: "operator", logonType: "Interactive", runLevel: "Highest" },
    }))
    const current = createTriggerRegistryService({ observer: currentObserver, cwd: "C:\\repo", now: () => NOW })
    const registry = await current.getRegistry()
    expect(registry.triggers[0]?.driftCodes).toEqual([
      "task_disabled",
      "action_mismatch",
      "cadence_mismatch",
      "run_level_mismatch",
    ])
    expect(registry.metrics.withDrift).toBe(1)
    expect(currentObserver.observe).toHaveBeenCalledTimes(1)
  })

  it("represents missing and unavailable host state without fabricating values", async () => {
    const missing = await createTriggerRegistryService({
      observer: observer({ available: true, found: false }), cwd: "C:\\repo", now: () => NOW,
    }).getRegistry()
    expect(missing.triggers[0]).toMatchObject({ observationStatus: "missing", observedEnabled: null, driftCodes: ["task_missing"] })
    expect(missing.triggers[0]?.lastRunAt).toBeNull()

    const unavailable = await createTriggerRegistryService({
      observer: observer({ available: false, found: false, error: "denied" }), cwd: "C:\\repo", now: () => NOW,
    }).getRegistry()
    expect(unavailable.triggers[0]).toMatchObject({ observationStatus: "unavailable", driftCodes: ["observation_unavailable"], observationError: "denied" })
    expect(unavailable.metrics.unavailable).toBe(1)
  })
})

describe("GET /api/court-board/trigger-registry", () => {
  function request(cookie?: string) {
    const headers = new Headers()
    if (cookie) {
      headers.set("cookie", cookie)
      headers.set("origin", "http://localhost")
    }
    return new NextRequest("http://localhost/api/court-board/trigger-registry", { headers })
  }

  it("requires operator auth and only calls getRegistry on accepted GET", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "op")
    const service = { getRegistry: vi.fn(async () => ({ schemaVersion: 1 })) }
    const denied = await createTriggerRegistryHandler(service as never)(request())
    expect(denied.status).toBe(401)
    expect(service.getRegistry).not.toHaveBeenCalled()

    const accepted = await createTriggerRegistryHandler(service as never)(request("dcos_write_token=op"))
    expect(accepted.status).toBe(200)
    expect(service.getRegistry).toHaveBeenCalledTimes(1)
    await expect(accepted.json()).resolves.toEqual({ registry: { schemaVersion: 1 } })
    vi.unstubAllEnvs()
  })
})
