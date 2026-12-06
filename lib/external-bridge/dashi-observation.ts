import "server-only"

import { createHash } from "node:crypto"

import {
  isDashiTaskStatus,
  planDashiInboundStatus,
  type DashiTaskStatus,
} from "@/lib/dashi-bridge"

const DEFAULT_DASHI_BASE_URL = "http://127.0.0.1:47823/"
const DASHI_PORT = "47823"
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"])
const MAX_TASKS = 2_000
const DASHI_JIRA_PROJECT_ID = "jira-my-tasks"

export type DashiArchivedFilter = "true" | "false" | "all"

export type DashiObservationFilters = Readonly<{
  projectId: string
  status?: DashiTaskStatus
  archived?: DashiArchivedFilter
}>

export type DashiTaskObservation = Readonly<{
  provider: "dashi-taskboard"
  projectId: string
  issueId: string
  identifier?: string
  title: string
  status: DashiTaskStatus
  archived: boolean
  version?: number
  updatedAt?: string
  inboundPlan: ReturnType<typeof planDashiInboundStatus>
  authority: Readonly<{
    canCreateTask: false
    canCreateExecution: false
    canChangeBoardStatus: false
    canFinalize: false
    canInvokeProvider: false
    canMutateScheduler: false
    canWriteExternal: false
    finalTruthAuthority: false
  }>
}>

export type DashiObservationProjection = Readonly<{
  schemaVersion: 1
  source: "dashi-taskboard"
  mode: "observe_only"
  observedAt: string
  sourceOrigin: string
  filters: Readonly<{
    projectId: string
    status: DashiTaskStatus | null
    archived: DashiArchivedFilter
  }>
  observationDigest: string
  tasks: readonly DashiTaskObservation[]
  authority: Readonly<{
    canImportTask: false
    canCreateExecution: false
    canChangeBoardStatus: false
    canFinalize: false
    canWriteDashi: false
    finalTruthAuthority: false
  }>
}>

export type DashiObservationService = {
  observeTasks(filters: DashiObservationFilters): Promise<DashiObservationProjection>
}

export type DashiObservationErrorCode =
  | "DASHI_BASE_URL_INVALID"
  | "DASHI_PROJECT_FILTER_UNSAFE"
  | "DASHI_UPSTREAM_UNAVAILABLE"
  | "DASHI_UPSTREAM_REJECTED"
  | "DASHI_RESPONSE_INVALID"

export class DashiObservationError extends Error {
  readonly code: DashiObservationErrorCode
  readonly upstreamStatus: number | null

  constructor(code: DashiObservationErrorCode, message: string, upstreamStatus: number | null = null) {
    super(message)
    this.name = "DashiObservationError"
    this.code = code
    this.upstreamStatus = upstreamStatus
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function requiredString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new DashiObservationError("DASHI_RESPONSE_INVALID", `Dashi task ${field} is invalid.`)
  }
  const normalized = value.trim()
  if (!normalized || normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new DashiObservationError("DASHI_RESPONSE_INVALID", `Dashi task ${field} is invalid.`)
  }
  return normalized
}

function optionalString(value: unknown, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi optional string field is invalid.")
  }
  const normalized = value.trim()
  if (!normalized || normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi optional string field is invalid.")
  }
  return normalized
}

function optionalVersion(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi task version is invalid.")
  }
  return Number(value)
}

export function resolveDashiObservationBaseUrl(value?: string): URL {
  let url: URL
  try {
    url = new URL(value?.trim() || DEFAULT_DASHI_BASE_URL)
  } catch {
    throw new DashiObservationError("DASHI_BASE_URL_INVALID", "Dashi base URL is invalid.")
  }

  if (
    url.protocol !== "http:"
    || url.username
    || url.password
    || !LOOPBACK_HOSTS.has(url.hostname)
    || url.port !== DASHI_PORT
    || (url.pathname !== "/" && url.pathname !== "")
    || url.search
    || url.hash
  ) {
    throw new DashiObservationError(
      "DASHI_BASE_URL_INVALID",
      "Dashi observation requires the loopback-only http://127.0.0.1:47823 origin.",
    )
  }
  url.pathname = "/"
  return url
}

function normalizeFilters(filters: DashiObservationFilters): DashiObservationProjection["filters"] {
  const projectId = requiredString(filters.projectId, "projectId", 128)
  if (projectId === DASHI_JIRA_PROJECT_ID) {
    throw new DashiObservationError(
      "DASHI_PROJECT_FILTER_UNSAFE",
      "Dashi Jira-backed project observation is disabled because upstream GET /api/tasks may synchronize Jira.",
    )
  }
  if (filters.status !== undefined && !isDashiTaskStatus(filters.status)) {
    throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi status filter is invalid.")
  }
  const archived = filters.archived ?? "false"
  if (!(["true", "false", "all"] as const).includes(archived)) {
    throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi archived filter is invalid.")
  }
  return {
    projectId,
    status: filters.status ?? null,
    archived,
  }
}

function normalizeTask(raw: unknown): DashiTaskObservation {
  if (!isRecord(raw)) {
    throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi task entry is invalid.")
  }
  const status = raw.status
  if (!isDashiTaskStatus(status)) {
    throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi task status is invalid.")
  }

  const issueId = requiredString(raw.id, "id", 128)
  const projectId = requiredString(raw.projectId, "projectId", 128)
  const title = requiredString(raw.title, "title", 240)
  const identifier = optionalString(raw.identifier, 128)
  const updatedAt = optionalString(raw.updatedAt, 128)
  const version = optionalVersion(raw.version)

  return {
    provider: "dashi-taskboard",
    projectId,
    issueId,
    ...(identifier ? { identifier } : {}),
    title,
    status,
    archived: raw.archived === true || (typeof raw.archivedAt === "string" && raw.archivedAt.length > 0),
    ...(version !== undefined ? { version } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    inboundPlan: planDashiInboundStatus(status),
    authority: {
      canCreateTask: false,
      canCreateExecution: false,
      canChangeBoardStatus: false,
      canFinalize: false,
      canInvokeProvider: false,
      canMutateScheduler: false,
      canWriteExternal: false,
      finalTruthAuthority: false,
    },
  }
}

function digestObservation(
  filters: DashiObservationProjection["filters"],
  tasks: readonly DashiTaskObservation[],
): string {
  return createHash("sha256")
    .update(JSON.stringify({ filters, tasks }))
    .digest("hex")
}

export function createDashiObservationService(options: {
  baseUrl?: string
  env?: Record<string, string | undefined>
  fetchImpl?: typeof fetch
  now?: () => Date
  timeoutMs?: number
} = {}): DashiObservationService {
  const env = options.env ?? process.env
  const baseUrl = resolveDashiObservationBaseUrl(options.baseUrl ?? env.DCOS_DASHI_BASE_URL)
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? (() => new Date())
  const timeoutMs = options.timeoutMs ?? 3_000

  return {
    async observeTasks(filters) {
      const normalizedFilters = normalizeFilters(filters)
      const url = new URL("api/tasks", baseUrl)
      url.searchParams.set("projectId", normalizedFilters.projectId)
      if (normalizedFilters.status) url.searchParams.set("status", normalizedFilters.status)
      if (normalizedFilters.archived !== "false") {
        url.searchParams.set("archived", normalizedFilters.archived)
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let response: Response
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers: { accept: "application/json" },
          redirect: "error",
          signal: controller.signal,
        })
      } catch {
        throw new DashiObservationError("DASHI_UPSTREAM_UNAVAILABLE", "Dashi observation endpoint is unavailable.")
      } finally {
        clearTimeout(timer)
      }

      if (!response.ok) {
        throw new DashiObservationError(
          "DASHI_UPSTREAM_REJECTED",
          "Dashi observation request was rejected.",
          response.status,
        )
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi observation response is not valid JSON.")
      }
      if (!isRecord(payload) || !Array.isArray(payload.tasks) || payload.tasks.length > MAX_TASKS) {
        throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi observation response has an invalid task list.")
      }

      const tasks = payload.tasks.map(normalizeTask).sort((left, right) => (
        left.issueId === right.issueId ? 0 : left.issueId < right.issueId ? -1 : 1
      ))
      const scopeMismatch = tasks.some((task) => (
        task.projectId !== normalizedFilters.projectId
        || (normalizedFilters.status !== null && task.status !== normalizedFilters.status)
        || (normalizedFilters.archived === "true" && !task.archived)
        || (normalizedFilters.archived === "false" && task.archived)
      ))
      if (scopeMismatch) {
        throw new DashiObservationError("DASHI_RESPONSE_INVALID", "Dashi response escaped the requested observation scope.")
      }
      return {
        schemaVersion: 1,
        source: "dashi-taskboard",
        mode: "observe_only",
        observedAt: now().toISOString(),
        sourceOrigin: baseUrl.origin,
        filters: normalizedFilters,
        observationDigest: digestObservation(normalizedFilters, tasks),
        tasks,
        authority: {
          canImportTask: false,
          canCreateExecution: false,
          canChangeBoardStatus: false,
          canFinalize: false,
          canWriteDashi: false,
          finalTruthAuthority: false,
        },
      }
    },
  }
}

let singleton: DashiObservationService | undefined

export function getDashiObservationService(): DashiObservationService {
  singleton ??= createDashiObservationService()
  return singleton
}
