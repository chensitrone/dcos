import "server-only"

import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export const WINDOWS_TASK_OBSERVE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$name = $env:DCOS_OBSERVE_TASK_NAME
$taskPath = $env:DCOS_OBSERVE_TASK_PATH
$task = Get-ScheduledTask -TaskName $name -TaskPath $taskPath -ErrorAction SilentlyContinue
if ($null -eq $task) {
  [pscustomobject]@{ found = $false } | ConvertTo-Json -Compress
  exit 0
}
$info = Get-ScheduledTaskInfo -TaskName $name -TaskPath $taskPath -ErrorAction Stop
$lastRun = if ($info.LastRunTime.Year -lt 1900) { $null } else { $info.LastRunTime.ToString('o') }
$nextRun = if ($info.NextRunTime.Year -lt 1900) { $null } else { $info.NextRunTime.ToString('o') }
[pscustomobject]@{
  found = $true
  taskName = $task.TaskName
  taskPath = $task.TaskPath
  state = [string]$task.State
  enabled = [bool]$task.Settings.Enabled
  description = $task.Description
  actions = @($task.Actions | ForEach-Object {
    [pscustomobject]@{
      execute = $_.Execute
      arguments = $_.Arguments
      workingDirectory = $_.WorkingDirectory
    }
  })
  triggers = @($task.Triggers | ForEach-Object {
    [pscustomobject]@{
      cimClass = $_.CimClass.CimClassName
      startBoundary = $_.StartBoundary
      enabled = [bool]$_.Enabled
      daysInterval = $_.DaysInterval
      repetitionInterval = [string]$_.Repetition.Interval
      repetitionDuration = [string]$_.Repetition.Duration
    }
  })
  principal = [pscustomobject]@{
    userId = $task.Principal.UserId
    logonType = [string]$task.Principal.LogonType
    runLevel = [string]$task.Principal.RunLevel
  }
  settings = [pscustomobject]@{
    executionTimeLimit = [string]$task.Settings.ExecutionTimeLimit
    multipleInstances = [string]$task.Settings.MultipleInstances
    startWhenAvailable = [bool]$task.Settings.StartWhenAvailable
  }
  lastRunTime = $lastRun
  nextRunTime = $nextRun
  lastTaskResult = $info.LastTaskResult
  numberOfMissedRuns = $info.NumberOfMissedRuns
} | ConvertTo-Json -Depth 8 -Compress
`

export type WindowsTaskActionObservation = {
  execute: string | null
  arguments: string | null
  workingDirectory: string | null
}

export type WindowsTaskTriggerObservation = {
  cimClass: string | null
  startBoundary: string | null
  enabled: boolean
  daysInterval: number | null
  repetitionInterval: string | null
  repetitionDuration: string | null
}

export type WindowsTaskObservation = {
  available: boolean
  found: boolean
  taskName?: string
  taskPath?: string
  state?: string
  enabled?: boolean
  description?: string | null
  actions?: WindowsTaskActionObservation[]
  triggers?: WindowsTaskTriggerObservation[]
  principal?: { userId: string | null; logonType: string | null; runLevel: string | null }
  settings?: { executionTimeLimit: string | null; multipleInstances: string | null; startWhenAvailable: boolean }
  lastRunTime?: string | null
  nextRunTime?: string | null
  lastTaskResult?: number | null
  numberOfMissedRuns?: number | null
  error?: string
}

export type WindowsTaskObserver = {
  observe(input: { taskName: string; taskPath: string }): Promise<WindowsTaskObservation>
}

type CommandRunner = (input: {
  file: string
  args: string[]
  env: NodeJS.ProcessEnv
}) => Promise<{ stdout: string; stderr: string }>

const defaultRunner: CommandRunner = async ({ file, args, env }) => {
  const result = await execFileAsync(file, args, {
    env,
    windowsHide: true,
    timeout: 8_000,
    maxBuffer: 1_000_000,
    encoding: "utf8",
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function booleanValue(value: unknown): boolean {
  return value === true
}

export function parseWindowsTaskObservation(raw: string): WindowsTaskObservation {
  const parsed = object(JSON.parse(raw.trim()) as unknown)
  if (!parsed || typeof parsed.found !== "boolean") throw new Error("scheduled-task observation schema invalid")
  if (!parsed.found) return { available: true, found: false }

  const actions = Array.isArray(parsed.actions) ? parsed.actions.map((value) => {
    const item = object(value) ?? {}
    return {
      execute: stringOrNull(item.execute),
      arguments: stringOrNull(item.arguments),
      workingDirectory: stringOrNull(item.workingDirectory),
    }
  }) : []
  const triggers = Array.isArray(parsed.triggers) ? parsed.triggers.map((value) => {
    const item = object(value) ?? {}
    return {
      cimClass: stringOrNull(item.cimClass),
      startBoundary: stringOrNull(item.startBoundary),
      enabled: booleanValue(item.enabled),
      daysInterval: numberOrNull(item.daysInterval),
      repetitionInterval: stringOrNull(item.repetitionInterval),
      repetitionDuration: stringOrNull(item.repetitionDuration),
    }
  }) : []
  const principal = object(parsed.principal) ?? {}
  const settings = object(parsed.settings) ?? {}

  return {
    available: true,
    found: true,
    taskName: stringOrNull(parsed.taskName) ?? undefined,
    taskPath: stringOrNull(parsed.taskPath) ?? undefined,
    state: stringOrNull(parsed.state) ?? undefined,
    enabled: booleanValue(parsed.enabled),
    description: stringOrNull(parsed.description),
    actions,
    triggers,
    principal: {
      userId: stringOrNull(principal.userId),
      logonType: stringOrNull(principal.logonType),
      runLevel: stringOrNull(principal.runLevel),
    },
    settings: {
      executionTimeLimit: stringOrNull(settings.executionTimeLimit),
      multipleInstances: stringOrNull(settings.multipleInstances),
      startWhenAvailable: booleanValue(settings.startWhenAvailable),
    },
    lastRunTime: stringOrNull(parsed.lastRunTime),
    nextRunTime: stringOrNull(parsed.nextRunTime),
    lastTaskResult: numberOrNull(parsed.lastTaskResult),
    numberOfMissedRuns: numberOrNull(parsed.numberOfMissedRuns),
  }
}

export function createWindowsTaskObserver(options?: {
  runner?: CommandRunner
  platform?: NodeJS.Platform
}): WindowsTaskObserver {
  const runner = options?.runner ?? defaultRunner
  const platform = options?.platform ?? process.platform
  return {
    async observe({ taskName, taskPath }) {
      if (platform !== "win32") {
        return { available: false, found: false, error: "unsupported_platform" }
      }
      try {
        const result = await runner({
          file: "powershell.exe",
          args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TASK_OBSERVE_SCRIPT],
          env: {
            ...process.env,
            DCOS_OBSERVE_TASK_NAME: taskName,
            DCOS_OBSERVE_TASK_PATH: taskPath,
          },
        })
        return parseWindowsTaskObservation(result.stdout)
      } catch (error) {
        return {
          available: false,
          found: false,
          error: error instanceof Error ? error.message.slice(0, 500) : "observer_command_failed",
        }
      }
    },
  }
}
