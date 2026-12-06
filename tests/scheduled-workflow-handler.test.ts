import { readFile } from "node:fs/promises"
import path from "node:path"

import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createScheduledWorkflowGetHandler } from "@/app/api/court-board/scheduled-workflow/handler"

const TOKEN = "sw"

function request(token?: string) {
  const headers = new Headers()
  if (token) headers.set("x-dcos-token", token)
  return new NextRequest("http://localhost/api/court-board/scheduled-workflow", { method: "GET", headers })
}

afterEach(() => vi.unstubAllEnvs())

describe("scheduled workflow API", () => {
  it("requires operator auth for GET", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    const controlPlane = { getProjection: vi.fn(async () => ({ authority: { scheduledDeveloperAuthorized: false, canCreateExecution: false } })) }
    const denied = await createScheduledWorkflowGetHandler(controlPlane as never)(request())
    expect(denied.status).toBe(401)
    expect(controlPlane.getProjection).not.toHaveBeenCalled()
    const allowed = await createScheduledWorkflowGetHandler(controlPlane as never)(request(TOKEN))
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toEqual({ controlPlane: { authority: { scheduledDeveloperAuthorized: false, canCreateExecution: false } } })
  })

  it("production route exposes GET only", async () => {
    const route = await readFile(path.join(process.cwd(), "app", "api", "court-board", "scheduled-workflow", "route.ts"), "utf8")
    const handler = await readFile(path.join(process.cwd(), "app", "api", "court-board", "scheduled-workflow", "handler.ts"), "utf8")
    expect(route).toContain("export const GET")
    expect(route).not.toContain("POST")
    expect(handler).not.toContain("checkDcosWriteAccess")
    expect(handler).not.toContain("evaluateAndPersist(")
  })

  it("handler/control-plane source contains no execution or scheduler mutation path", async () => {
    const handler = await readFile(path.join(process.cwd(), "app", "api", "court-board", "scheduled-workflow", "handler.ts"), "utf8")
    const service = await readFile(path.join(process.cwd(), "lib", "scheduled-workflow", "service.ts"), "utf8")
    const runtime = await readFile(path.join(process.cwd(), "lib", "scheduled-workflow", "runtime.ts"), "utf8")
    const combined = `${handler}\n${service}\n${runtime}`
    expect(combined).not.toContain("dispatchExecution")
    expect(combined).not.toContain("admitExecutionAuthority(")
    expect(combined).not.toContain("Register-ScheduledTask")
    expect(combined).not.toContain("Set-ScheduledTask")
    expect(combined).not.toContain("Start-ScheduledTask")
    expect(combined).not.toContain("Stop-ScheduledTask")
    expect(combined).not.toContain("courtBoardStore.update")
    expect(combined).toContain("canCreateExecution: false")
  })
})
