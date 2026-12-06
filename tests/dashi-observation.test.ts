import { NextRequest } from "next/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createDashiObservationHandler } from "@/app/api/external-bridges/dashi/observations/handler"
import {
  DashiObservationError,
  createDashiObservationService,
  resolveDashiObservationBaseUrl,
  type DashiObservationService,
} from "@/lib/external-bridge/dashi-observation"

const NOW = new Date("2026-08-24T11:55:00.000Z")

function rawTask(overrides: Record<string, unknown> = {}) {
  return {
    id: "issue-1",
    projectId: "project-1",
    identifier: "TASK-1",
    title: "Observe Dashi",
    description: "secret description must not cross the bridge",
    comments: [{ body: "hidden comment" }],
    attachments: [{ filename: "hidden.txt" }],
    status: "todo",
    version: 3,
    updatedAt: "2026-08-24T11:50:00.000Z",
    archivedAt: null,
    ...overrides,
  }
}

function response(tasks: unknown[], status = 200) {
  return new Response(JSON.stringify({ tasks }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function operatorRequest(query = "", authenticated = true) {
  const headers = new Headers()
  if (authenticated) {
    headers.set("cookie", "dcos_write_token=op")
    headers.set("origin", "http://localhost")
  }
  return new NextRequest(`http://localhost/api/external-bridges/dashi/observations${query}`, { headers })
}

describe("P4 Dashi read-only observation service", () => {
  it("accepts only the fixed loopback Dashi origin", () => {
    expect(resolveDashiObservationBaseUrl().href).toBe("http://127.0.0.1:47823/")
    expect(resolveDashiObservationBaseUrl("http://localhost:47823").href).toBe("http://localhost:47823/")

    for (const value of [
      "http://192.168.1.5:47823",
      "https://127.0.0.1:47823",
      "http://127.0.0.1:9999",
      "http://user:pass@127.0.0.1:47823",
      "http://127.0.0.1:47823/api",
      "http://127.0.0.1:47823/?token=x",
      "http://127.0.0.1:47823/#x",
    ]) {
      expect(() => resolveDashiObservationBaseUrl(value), value).toThrowError(DashiObservationError)
    }
  })

  it("requires a non-Jira project scope before issuing any upstream GET", async () => {
    const fetchMock = vi.fn(async () => response([]))
    const service = createDashiObservationService({
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    await expect(service.observeTasks({ projectId: "jira-my-tasks" })).rejects.toMatchObject({
      code: "DASHI_PROJECT_FILTER_UNSAFE",
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("uses GET /api/tasks with only the upstream-supported filters", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => response([rawTask()]))
    const service = createDashiObservationService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => NOW,
    })

    const observation = await service.observeTasks({ projectId: "project-1", status: "todo", archived: "all" })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [input, init] = fetchMock.mock.calls[0] ?? []
    expect(String(input)).toBe("http://127.0.0.1:47823/api/tasks?projectId=project-1&status=todo&archived=all")
    expect(init).toMatchObject({ method: "GET", redirect: "error" })
    expect(observation.filters).toEqual({ projectId: "project-1", status: "todo", archived: "all" })
  })

  it("projects only minimal task fields and never imports or mutates DCOS", async () => {
    const service = createDashiObservationService({
      fetchImpl: vi.fn(async () => response([rawTask()])) as unknown as typeof fetch,
      now: () => NOW,
    })

    const observation = await service.observeTasks({ projectId: "project-1" })
    expect(observation).toMatchObject({
      schemaVersion: 1,
      source: "dashi-taskboard",
      mode: "observe_only",
      observedAt: NOW.toISOString(),
      sourceOrigin: "http://127.0.0.1:47823",
      authority: {
        canImportTask: false,
        canCreateExecution: false,
        canChangeBoardStatus: false,
        canFinalize: false,
        canWriteDashi: false,
        finalTruthAuthority: false,
      },
    })
    expect(observation.tasks[0]).toMatchObject({
      provider: "dashi-taskboard",
      projectId: "project-1",
      issueId: "issue-1",
      identifier: "TASK-1",
      title: "Observe Dashi",
      status: "todo",
      inboundPlan: { accepted: true, requestedTaskStatus: "待执行", requestedCourtBoardStatus: "open" },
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
    })
    const serialized = JSON.stringify(observation)
    expect(serialized).not.toContain("secret description")
    expect(serialized).not.toContain("hidden comment")
    expect(serialized).not.toContain("hidden.txt")
  })

  it.each(["done", "canceled"] as const)("observes %s but preserves external completion denial", async (status) => {
    const service = createDashiObservationService({
      fetchImpl: vi.fn(async () => response([rawTask({ status })])) as unknown as typeof fetch,
      now: () => NOW,
    })
    const observation = await service.observeTasks({ projectId: "project-1" })
    expect(observation.tasks[0]?.inboundPlan).toMatchObject({
      accepted: false,
      requestedTaskStatus: null,
      requestedCourtBoardStatus: null,
    })
    expect(observation.tasks[0]?.authority.canChangeBoardStatus).toBe(false)
    expect(observation.tasks[0]?.authority.canFinalize).toBe(false)
    expect(observation.tasks[0]?.authority.finalTruthAuthority).toBe(false)
  })

  it("produces a deterministic digest independent of upstream task ordering", async () => {
    const tasksA = [rawTask({ id: "b" }), rawTask({ id: "a", identifier: "TASK-2" })]
    const tasksB = [...tasksA].reverse()
    const one = createDashiObservationService({
      fetchImpl: vi.fn(async () => response(tasksA)) as unknown as typeof fetch,
      now: () => NOW,
    })
    const two = createDashiObservationService({
      fetchImpl: vi.fn(async () => response(tasksB)) as unknown as typeof fetch,
      now: () => new Date("2026-08-24T12:00:00.000Z"),
    })
    expect((await one.observeTasks({ projectId: "project-1" })).observationDigest).toBe((await two.observeTasks({ projectId: "project-1" })).observationDigest)
  })

  it("fails closed when upstream data escapes the requested observation scope", async () => {
    const crossProject = createDashiObservationService({
      fetchImpl: vi.fn(async () => response([rawTask({ projectId: "project-2" })])) as unknown as typeof fetch,
    })
    await expect(crossProject.observeTasks({ projectId: "project-1" })).rejects.toMatchObject({ code: "DASHI_RESPONSE_INVALID" })

    const wrongStatus = createDashiObservationService({
      fetchImpl: vi.fn(async () => response([rawTask({ status: "in_progress" })])) as unknown as typeof fetch,
    })
    await expect(wrongStatus.observeTasks({ projectId: "project-1", status: "todo" })).rejects.toMatchObject({ code: "DASHI_RESPONSE_INVALID" })

    const archivedLeak = createDashiObservationService({
      fetchImpl: vi.fn(async () => response([rawTask({ archivedAt: "2026-08-24T11:40:00.000Z" })])) as unknown as typeof fetch,
    })
    await expect(archivedLeak.observeTasks({ projectId: "project-1", archived: "false" })).rejects.toMatchObject({ code: "DASHI_RESPONSE_INVALID" })
  })

  it("fails closed on upstream failures and malformed task payloads", async () => {
    const rejected = createDashiObservationService({
      fetchImpl: vi.fn(async () => response([], 503)) as unknown as typeof fetch,
    })
    await expect(rejected.observeTasks({ projectId: "project-1" })).rejects.toMatchObject({ code: "DASHI_UPSTREAM_REJECTED", upstreamStatus: 503 })

    const malformed = createDashiObservationService({
      fetchImpl: vi.fn(async () => response([rawTask({ status: "unknown" })])) as unknown as typeof fetch,
    })
    await expect(malformed.observeTasks({ projectId: "project-1" })).rejects.toMatchObject({ code: "DASHI_RESPONSE_INVALID" })

    const unavailable = createDashiObservationService({
      fetchImpl: vi.fn(async () => { throw new Error("offline") }) as unknown as typeof fetch,
    })
    await expect(unavailable.observeTasks({ projectId: "project-1" })).rejects.toMatchObject({ code: "DASHI_UPSTREAM_UNAVAILABLE" })
  })
})

describe("GET /api/external-bridges/dashi/observations", () => {
  it("requires operator authentication before contacting Dashi", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "op")
    const service: DashiObservationService = { observeTasks: vi.fn() }
    const result = await createDashiObservationHandler(service)(operatorRequest("", false))
    expect(result.status).toBe(401)
    expect(service.observeTasks).not.toHaveBeenCalled()
    vi.unstubAllEnvs()
  })

  it("validates the query before observation and forwards only supported filters", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "op")
    const projection = { schemaVersion: 1, mode: "observe_only" }
    const service = { observeTasks: vi.fn(async () => projection) } as unknown as DashiObservationService
    const handler = createDashiObservationHandler(service)

    const missingProject = await handler(operatorRequest())
    expect(missingProject.status).toBe(400)
    const jiraProject = await handler(operatorRequest("?projectId=jira-my-tasks"))
    expect(jiraProject.status).toBe(400)
    expect(service.observeTasks).not.toHaveBeenCalled()

    const invalid = await handler(operatorRequest("?projectId=project-1&status=not-a-status"))
    expect(invalid.status).toBe(400)
    expect(service.observeTasks).not.toHaveBeenCalled()

    const accepted = await handler(operatorRequest("?projectId=project-1&status=in_review&archived=true"))
    expect(accepted.status).toBe(200)
    expect(service.observeTasks).toHaveBeenCalledWith({ projectId: "project-1", status: "in_review", archived: "true" })
    await expect(accepted.json()).resolves.toEqual({ observation: projection })
    vi.unstubAllEnvs()
  })

  it("fails closed with 503 when the configured Dashi origin violates the loopback contract", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "op")
    vi.stubEnv("DCOS_DASHI_BASE_URL", "http://192.168.1.20:47823")
    const result = await createDashiObservationHandler()(operatorRequest("?projectId=project-1"))
    expect(result.status).toBe(503)
    await expect(result.json()).resolves.toEqual({
      error: "Dashi read-only observation is unavailable.",
      code: "DASHI_BASE_URL_INVALID",
    })
    vi.unstubAllEnvs()
  })

  it("maps Dashi transport failures to a safe 502 without leaking upstream details", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "op")
    const service = {
      observeTasks: vi.fn(async () => {
        throw new DashiObservationError("DASHI_UPSTREAM_UNAVAILABLE", "secret socket detail")
      }),
    } as unknown as DashiObservationService
    const result = await createDashiObservationHandler(service)(operatorRequest("?projectId=project-1"))
    expect(result.status).toBe(502)
    const body = await result.json()
    expect(body).toEqual({
      error: "Dashi read-only observation is unavailable.",
      code: "DASHI_UPSTREAM_UNAVAILABLE",
    })
    expect(JSON.stringify(body)).not.toContain("secret socket detail")
    vi.unstubAllEnvs()
  })
})
