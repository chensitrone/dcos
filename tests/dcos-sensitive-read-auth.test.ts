import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import { handleGet } from "@/app/api/human-intent-local-mvp/route"
import { handleRunGet } from "@/app/api/human-intent-local-mvp/[runId]/route"
import { GET as getCourtBoard } from "@/app/api/court-board/handler"
import { GET as getHeartbeat } from "@/app/api/heartbeat/route"

const BASE = "http://localhost:3000"
const TOKEN = "fixture-operator-token"
const KEY = "fixture-api-key"

function request(path: string, headers: Record<string, string> = {}, base = BASE): NextRequest {
  return new NextRequest(`${base}${path}`, { headers })
}

afterEach(() => vi.unstubAllEnvs())

describe("sensitive GET credential boundary", () => {
  it("fails closed when neither credential is configured", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "")
    vi.stubEnv("DCOS_API_KEY", "")
    expect(checkDcosReadAccess(request("/api/court-board"))?.status).toBe(503)
    expect(checkDcosReadAccess(request("/api/court-board", {
      host: "localhost:3000", "x-forwarded-for": "127.0.0.1", origin: BASE,
      "sec-fetch-site": "same-origin",
    }))?.status).toBe(503)
  })

  it("requires a credential; Host, XFF and Origin do not count as one", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)
    expect(checkDcosReadAccess(request("/api/court-board"))?.status).toBe(401)
    expect(checkDcosReadAccess(request("/api/court-board", {
      host: "localhost:3000", "x-forwarded-for": "127.0.0.1", origin: BASE,
      "sec-fetch-site": "same-origin",
    }))?.status).toBe(401)
    expect(checkDcosReadAccess(request("/api/court-board", { "x-dcos-token": "wrong" }))?.status).toBe(401)
  })

  it("accepts an exact operator header, API key, or valid browser cookie without Origin", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)
    expect(checkDcosReadAccess(request("/api/court-board", { "x-dcos-token": TOKEN }))).toBeNull()
    expect(checkDcosReadAccess(request("/api/court-board", { "x-dcos-api-key": KEY }))).toBeNull()
    expect(checkDcosReadAccess(request("/api/court-board", { cookie: `dcos_write_token=${TOKEN}` }))).toBeNull()
    expect(checkDcosReadAccess(request("/api/court-board", { cookie: "dcos_write_token=wrong" }))?.status).toBe(401)
  })

  it("rejects an explicit cross-origin request even when it supplies a valid credential", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)
    expect(checkDcosReadAccess(request("/api/court-board", {
      origin: "https://other.example", cookie: `dcos_write_token=${TOKEN}`,
    }))?.status).toBe(403)
    expect(checkDcosReadAccess(request("/api/court-board", {
      origin: "https://other.example", "x-dcos-api-key": KEY,
    }))?.status).toBe(403)
    expect(checkDcosReadAccess(request("/api/court-board", {
      origin: BASE, cookie: `dcos_write_token=${TOKEN}`,
    }))).toBeNull()
  })

  it("accepts the real raw loopback host only on the request port", () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    expect(checkDcosReadAccess(request("/api/court-board", {
      host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", cookie: `dcos_write_token=${TOKEN}`,
    }, "http://127.0.0.1:3000"))).toBeNull()
    expect(checkDcosReadAccess(request("/api/court-board", {
      host: "127.0.0.1:4000", origin: "http://127.0.0.1:4000", cookie: `dcos_write_token=${TOKEN}`,
    }, "http://127.0.0.1:3000"))?.status).toBe(403)
  })

  it("blocks all four route groups before returning local task or board data", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", "")
    const orchestrator = { listRuns: vi.fn(async () => []), getRun: vi.fn(async () => null) }

    const list = await handleGet(request("/api/human-intent-local-mvp"), { orchestrator: orchestrator as never })
    const detail = await handleRunGet(
      request("/api/human-intent-local-mvp/run-1"), Promise.resolve({ runId: "run-1" }),
      { orchestrator: orchestrator as never },
    )
    const board = await getCourtBoard(request("/api/court-board"))
    const heartbeat = await getHeartbeat(request("/api/heartbeat"))
    expect([list.status, detail.status, board.status, heartbeat.status]).toEqual([401, 401, 401, 401])
    expect(orchestrator.listRuns).not.toHaveBeenCalled()
    expect(orchestrator.getRun).not.toHaveBeenCalled()
    expect(await list.json()).not.toHaveProperty("runs")
    expect(await board.json()).not.toHaveProperty("items")
    expect(await heartbeat.json()).not.toHaveProperty("heartbeat")
  })

  it("lets an authenticated browser GET reach the local MVP handlers without Origin", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    const headers = { cookie: `dcos_write_token=${TOKEN}` }
    const orchestrator = { listRuns: vi.fn(async () => []), getRun: vi.fn(async () => null) }

    const list = await handleGet(request("/api/human-intent-local-mvp", headers), { orchestrator: orchestrator as never })
    const detail = await handleRunGet(
      request("/api/human-intent-local-mvp/missing", headers), Promise.resolve({ runId: "missing" }),
      { orchestrator: orchestrator as never },
    )
    expect(list.status).toBe(200)
    expect(detail.status).toBe(404)
    expect(orchestrator.listRuns).toHaveBeenCalledOnce()
    expect(orchestrator.getRun).toHaveBeenCalledOnce()
  })

  it("lets authenticated board and heartbeat reads return data", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)
    const board = await getCourtBoard(request("/api/court-board", { cookie: `dcos_write_token=${TOKEN}` }))
    const heartbeat = await getHeartbeat(request("/api/heartbeat", { "x-dcos-api-key": KEY }))
    expect(board.status).toBe(200)
    expect(await board.json()).toHaveProperty("items")
    expect(heartbeat.status).toBe(200)
    expect(await heartbeat.json()).toHaveProperty("heartbeat")
  })
})
