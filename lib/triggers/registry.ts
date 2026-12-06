import "server-only"

import path from "node:path"

import type {
  PublicTriggerRecord,
  PublicTriggerRegistry,
  TriggerDriftCode,
  TriggerProvenanceGap,
} from "@/lib/triggers/types"
import type { WindowsTaskObservation, WindowsTaskObserver } from "@/lib/triggers/windows-task-observer"

export type TriggerRegistryService = {
  getRegistry(): Promise<PublicTriggerRegistry>
}

const HEARTBEAT_TASK_NAME = "DCOS-Heartbeat-Dispatch"
const HEARTBEAT_TASK_PATH = "\\"

function normalizeWindows(value: string): string {
  return value.replaceAll("/", "\\").toLowerCase()
}

function actionMatches(observation: WindowsTaskObservation, expectedScript: string): boolean {
  const action = observation.actions?.[0]
  if (!action?.execute || !action.arguments) return false
  return path.win32.basename(action.execute).toLowerCase() === "powershell.exe"
    && normalizeWindows(action.arguments).includes(normalizeWindows(expectedScript))
}

function cadenceMatches(observation: WindowsTaskObservation): boolean {
  return (observation.triggers ?? []).some((trigger) =>
    trigger.enabled
    && trigger.cimClass === "MSFT_TaskDailyTrigger"
    && trigger.daysInterval === 1
    && typeof trigger.startBoundary === "string"
    && /T08:30:00(?:[+Z]|$)/.test(trigger.startBoundary),
  )
}

function cadenceText(observation: WindowsTaskObservation): string | null {
  const trigger = observation.triggers?.[0]
  if (!trigger) return null
  if (trigger.cimClass === "MSFT_TaskDailyTrigger" && trigger.startBoundary) {
    const time = trigger.startBoundary.match(/T(\d{2}:\d{2}:\d{2})/)?.[1] ?? "unknown"
    return `daily every ${trigger.daysInterval ?? "?"} day(s) at ${time}`
  }
  return `${trigger.cimClass ?? "unknown"} @ ${trigger.startBoundary ?? "unknown"}`
}

function actionText(observation: WindowsTaskObservation): string | null {
  const action = observation.actions?.[0]
  if (!action?.execute) return null
  return [action.execute, action.arguments].filter(Boolean).join(" ")
}

function driftCodes(observation: WindowsTaskObservation, expectedScript: string): TriggerDriftCode[] {
  if (!observation.available) return ["observation_unavailable"]
  if (!observation.found) return ["task_missing"]
  const values: TriggerDriftCode[] = []
  if (!observation.enabled) values.push("task_disabled")
  if (!actionMatches(observation, expectedScript)) values.push("action_mismatch")
  if (!cadenceMatches(observation)) values.push("cadence_mismatch")
  if (observation.principal?.runLevel !== "Limited") values.push("run_level_mismatch")
  return values
}

function provenanceGaps(): TriggerProvenanceGap[] {
  return ["approved_policy_ref_missing", "registration_provenance_unmanaged"]
}

export function createTriggerRegistryService(options: {
  observer: WindowsTaskObserver
  cwd?: string
  now?: () => Date
}): TriggerRegistryService {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const now = options.now ?? (() => new Date())
  return {
    async getRegistry() {
      const observedAt = now().toISOString()
      const expectedScript = path.join(cwd, "scripts", "heartbeat-dispatch.ps1")
      const observation = await options.observer.observe({ taskName: HEARTBEAT_TASK_NAME, taskPath: HEARTBEAT_TASK_PATH })
      const drifts = driftCodes(observation, expectedScript)
      const gaps = provenanceGaps()
      const record: PublicTriggerRecord = {
        triggerId: HEARTBEAT_TASK_NAME,
        source: "windows_task",
        sourceRef: `windows-task://${HEARTBEAT_TASK_PATH}${HEARTBEAT_TASK_NAME}`,
        observationStatus: !observation.available ? "unavailable" : observation.found ? "observed" : "missing",
        observedEnabled: observation.available && observation.found ? observation.enabled ?? false : null,
        hostState: observation.state ?? null,
        cadence: cadenceText(observation),
        owner: observation.principal?.userId ?? null,
        actionRef: actionText(observation),
        lastRunAt: observation.lastRunTime ?? null,
        nextRunAt: observation.nextRunTime ?? null,
        lastResult: observation.lastTaskResult ?? null,
        missedRuns: observation.numberOfMissedRuns ?? null,
        observedAt,
        contractRefs: ["scripts/heartbeat-dispatch.ps1", "app/api/heartbeat/route.ts", "DCOS-HEARTBEAT-CRON-1"],
        approvedPolicyRef: null,
        registrationProvenance: "host_observed_unmanaged",
        managedByDcos: false,
        allowedEffect: {
          canCreateTask: false,
          canCreateExecution: false,
          canWriteBoardSuggestion: true,
          canChangeBoardStatus: false,
          canRunReviewer: false,
          canFinalize: false,
          canInvokeProvider: false,
          condition: "Suggestion write still requires DCOS write authentication, DCOS_ALLOW_JSON_WRITE=true, and heartbeat idempotency gates.",
        },
        driftCodes: drifts,
        provenanceGaps: gaps,
        ...(observation.error ? { observationError: observation.error } : {}),
      }
      return {
        schemaVersion: 1 as const,
        generatedAt: observedAt,
        authority: {
          mode: "observe_only" as const,
          canMutateSchedules: false as const,
          canCreateTask: false as const,
          canCreateExecution: false as const,
          canFinalize: false as const,
        },
        metrics: {
          total: 1,
          observed: record.observationStatus === "observed" ? 1 : 0,
          missing: record.observationStatus === "missing" ? 1 : 0,
          unavailable: record.observationStatus === "unavailable" ? 1 : 0,
          withDrift: record.driftCodes.length > 0 ? 1 : 0,
          missingApprovedPolicyRef: record.approvedPolicyRef === null ? 1 : 0,
          unmanagedRegistration: record.managedByDcos ? 0 : 1,
        },
        triggers: [record],
      } satisfies PublicTriggerRegistry
    },
  }
}
