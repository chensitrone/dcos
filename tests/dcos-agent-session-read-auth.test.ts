import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

const store = vi.hoisted(() => ({
  constructed: vi.fn(),
  listSessions: vi.fn(),
  loadSession: vi.fn(),
  loadAudit: vi.fn(),
}))

vi.mock("@/lib/agent-session", () => ({
  AGENT_SESSION_STATES: ["active"],
  AgentSessionStore: class {
    constructor() { store.constructed() }
    listSessions = store.listSessions
  },
}))

vi.mock("@/lib/agent-session/store", () => ({
  AgentSessionStore: class {
    constructor() { store.constructed() }
    loadSession = store.loadSession
    loadAudit = store.loadAudit
  },
}))

import { GET as getList } from "@/app/api/agent-sessions/route"
import { GET as getDetail } from "@/app/api/agent-sessions/[sessionId]/route"
import { GET as getHistory } from "@/app/api/agent-sessions/[sessionId]/history/route"

const token = "fixture-session-operator"
const sessionParams = { params: Promise.resolve({ sessionId: "session-1" }) }

function request(path: string, headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost:3000${path}`, { headers })
}

beforeEach(() => {
  store.listSessions.mockResolvedValue([])
  store.loadSession.mockResolvedValue({ id: "session-1" })
  store.loadAudit.mockResolvedValue([{ event: "created" }])
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe("Agent Session read routes", () => {
  it("rejects all three reads before constructing the runtime store", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", token)
    vi.stubEnv("DCOS_API_KEY", "")
    const headers = { host: "localhost:3000", "x-forwarded-for": "127.0.0.1", origin: "http://localhost:3000" }
    const responses = await Promise.all([
      getList(request("/api/agent-sessions", headers)),
      getDetail(request("/api/agent-sessions/session-1", headers), sessionParams),
      getHistory(request("/api/agent-sessions/session-1/history", headers), sessionParams),
    ])
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401])
    expect(store.constructed).not.toHaveBeenCalled()
  })

  it("fails closed when no read credential is configured", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "")
    vi.stubEnv("DCOS_API_KEY", "")
    expect((await getList(request("/api/agent-sessions"))).status).toBe(503)
    expect(store.constructed).not.toHaveBeenCalled()
  })

  it("allows a valid browser cookie or API key through to the original read", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", token)
    vi.stubEnv("DCOS_API_KEY", "fixture-session-api-key")
    const cookie = { cookie: `dcos_write_token=${token}` }
    const apiKey = { "x-dcos-api-key": "fixture-session-api-key" }
    const list = await getList(request("/api/agent-sessions", cookie))
    const detail = await getDetail(request("/api/agent-sessions/session-1", apiKey), sessionParams)
    const history = await getHistory(request("/api/agent-sessions/session-1/history", cookie), sessionParams)
    expect([list.status, detail.status, history.status]).toEqual([200, 200, 200])
    expect(await list.json()).toEqual({ sessions: [] })
    expect(await detail.json()).toEqual({ id: "session-1" })
    expect(await history.json()).toEqual({ sessionId: "session-1", events: [{ event: "created" }] })
    expect(store.constructed).toHaveBeenCalledTimes(3)
  })
})
