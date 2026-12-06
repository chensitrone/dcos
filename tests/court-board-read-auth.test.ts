import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createReviewQueueHandler } from "@/app/api/court-board/review-queue/handler"
import { createReviewStateHandler } from "@/app/api/court-board/review-state/handler"
import { createTriggerRegistryHandler } from "@/app/api/court-board/trigger-registry/handler"
import { createScheduledWorkflowGetHandler } from "@/app/api/court-board/scheduled-workflow/handler"

const TOKEN = "board-read-operator"
const KEY = "board-read-api-key"

function fixtures() {
  const getQueue = vi.fn(async () => ({ items: [] }))
  const getPublicReviewState = vi.fn(async () => ({ taskId: "TASK-1" }))
  const getRegistry = vi.fn(async () => ({ schemaVersion: 1 }))
  const getProjection = vi.fn(async () => ({ canCreateExecution: false }))
  return [
    {
      path: "/api/court-board/review-queue",
      handler: createReviewQueueHandler({ getQueue } as never),
      read: getQueue,
      field: "queue",
    },
    {
      path: "/api/court-board/review-state?taskId=TASK-1",
      handler: createReviewStateHandler({ getPublicReviewState } as never),
      read: getPublicReviewState,
      field: "state",
    },
    {
      path: "/api/court-board/trigger-registry",
      handler: createTriggerRegistryHandler({ getRegistry } as never),
      read: getRegistry,
      field: "registry",
    },
    {
      path: "/api/court-board/scheduled-workflow",
      handler: createScheduledWorkflowGetHandler({ getProjection } as never),
      read: getProjection,
      field: "controlPlane",
    },
  ]
}

function request(path: string, headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost:3000${path}`, { headers })
}

afterEach(() => vi.unstubAllEnvs())

describe("Court Board GET read credentials", () => {
  it("denies anonymous reads before calling any backing service", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)
    for (const fixture of fixtures()) {
      const response = await fixture.handler(request(fixture.path))
      expect(response.status, fixture.path).toBe(401)
      expect(fixture.read, fixture.path).not.toHaveBeenCalled()
    }
  })

  it("lets an authenticated browser read without an Origin header", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)
    for (const fixture of fixtures()) {
      const response = await fixture.handler(request(fixture.path, { cookie: `dcos_write_token=${TOKEN}` }))
      expect(response.status, fixture.path).toBe(200)
      expect(await response.json()).toHaveProperty(fixture.field)
      expect(fixture.read, fixture.path).toHaveBeenCalledOnce()
    }
  })

  it("lets a script read with its configured API key", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)
    for (const fixture of fixtures()) {
      const response = await fixture.handler(request(fixture.path, { "x-dcos-api-key": KEY }))
      expect(response.status, fixture.path).toBe(200)
      expect(fixture.read, fixture.path).toHaveBeenCalledOnce()
    }
  })

  it("denies an explicit cross-origin request even with a valid cookie", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)
    for (const fixture of fixtures()) {
      const response = await fixture.handler(request(fixture.path, {
        origin: "https://other.example",
        cookie: `dcos_write_token=${TOKEN}`,
      }))
      expect(response.status, fixture.path).toBe(403)
      expect(fixture.read, fixture.path).not.toHaveBeenCalled()
    }
  })
})
