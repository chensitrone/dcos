import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

const sources = vi.hoisted(() => ({
  loadRecallContext: vi.fn(),
  formatAutoInjectPrompt: vi.fn(),
  getProjects: vi.fn(),
  collectFinalReviewDiff: vi.fn(),
  bindingStoreConstructed: vi.fn(),
  sessionStoreConstructed: vi.fn(),
  listBindingsByRoom: vi.fn(),
  loadBindingAudit: vi.fn(),
  loadSessionAudit: vi.fn(),
}))

vi.mock("@/lib/recall-context", () => ({
  loadRecallContext: sources.loadRecallContext,
  formatAutoInjectPrompt: sources.formatAutoInjectPrompt,
}))
vi.mock("@/lib/data", () => ({ getProjects: sources.getProjects }))
vi.mock("@/lib/git-diff", () => ({ collectFinalReviewDiff: sources.collectFinalReviewDiff }))
vi.mock("@/lib/room-session-binding/store", () => ({
  RoomSessionBindingStore: class {
    constructor() { sources.bindingStoreConstructed() }
    listBindingsByRoom = sources.listBindingsByRoom
    loadAudit = sources.loadBindingAudit
  },
}))
vi.mock("@/lib/agent-session/store", () => ({
  AgentSessionStore: class {
    constructor() { sources.sessionStoreConstructed() }
    loadAudit = sources.loadSessionAudit
  },
}))

import { GET as getRecallPreview } from "@/app/api/recall-preview/route"
import { GET as getProjectWorkspace } from "@/app/api/project-workspace/route"
import { GET as getProjectDiff } from "@/app/api/project-diff/route"
import { GET as getRoomTimeline } from "@/app/api/rooms/[roomId]/timeline/route"
import { GET as getRoomSessions } from "@/app/api/rooms/[roomId]/sessions/route"
import { GET as getRoomStatus } from "@/app/api/rooms/[roomId]/status/route"

const token = "fixture-read-operator"
const apiKey = "fixture-read-api-key"
const roomParams = { params: Promise.resolve({ roomId: "room-1" }) }

function request(path: string, headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost:3000${path}`, { headers })
}

beforeEach(() => {
  sources.loadRecallContext.mockResolvedValue({ warnings: [], remembered: "fixture" })
  sources.formatAutoInjectPrompt.mockReturnValue("fixture prompt")
  sources.getProjects.mockReturnValue([])
  sources.collectFinalReviewDiff.mockResolvedValue({ projectId: "project-1", diff: "fixture diff" })
  sources.listBindingsByRoom.mockResolvedValue([])
  sources.loadBindingAudit.mockResolvedValue([])
  sources.loadSessionAudit.mockResolvedValue([])
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe("remaining runtime and local-source GET routes", () => {
  it("rejects forged same-origin requests before reading recall, workspace, diff, or room data", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", token)
    vi.stubEnv("DCOS_API_KEY", apiKey)
    const spoofed = {
      host: "localhost:3000", origin: "http://localhost:3000", "sec-fetch-site": "same-origin",
      "x-forwarded-for": "127.0.0.1", "x-digital-court-intent": "final-review-diff",
    }
    const results = await Promise.all([
      getRecallPreview(request("/api/recall-preview?agentId=agent-1", spoofed)),
      getProjectWorkspace(request("/api/project-workspace?projectId=project-1&mode=text&path=secret.md", spoofed)),
      getProjectWorkspace(request("/api/project-workspace?projectId=project-1&mode=raw&path=secret.png", spoofed)),
      getProjectDiff(request("/api/project-diff?projectId=project-1", spoofed)),
      getRoomTimeline(request("/api/rooms/room-1/timeline", spoofed), roomParams),
      getRoomSessions(request("/api/rooms/room-1/sessions", spoofed), roomParams),
      getRoomStatus(request("/api/rooms/room-1/status", spoofed), roomParams),
    ])

    expect(results.map((result) => result.status)).toEqual([401, 401, 401, 401, 401, 401, 401])
    expect(sources.loadRecallContext).not.toHaveBeenCalled()
    expect(sources.getProjects).not.toHaveBeenCalled()
    expect(sources.collectFinalReviewDiff).not.toHaveBeenCalled()
    expect(sources.bindingStoreConstructed).not.toHaveBeenCalled()
    expect(sources.sessionStoreConstructed).not.toHaveBeenCalled()
  })

  it("fails closed when neither read credential is configured", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "")
    vi.stubEnv("DCOS_API_KEY", "")
    expect((await getRecallPreview(request("/api/recall-preview?agentId=agent-1"))).status).toBe(503)
    expect((await getRoomSessions(request("/api/rooms/room-1/sessions"), roomParams)).status).toBe(503)
    expect(sources.loadRecallContext).not.toHaveBeenCalled()
    expect(sources.bindingStoreConstructed).not.toHaveBeenCalled()
  })

  it("preserves authenticated browser and script reads", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", token)
    vi.stubEnv("DCOS_API_KEY", apiKey)
    const browser = { cookie: `dcos_write_token=${token}` }
    const script = { "x-dcos-api-key": apiKey, "x-digital-court-intent": "final-review-diff" }

    const recall = await getRecallPreview(request("/api/recall-preview?agentId=agent-1", browser))
    const workspace = await getProjectWorkspace(request("/api/project-workspace?projectId=unknown", browser))
    const diff = await getProjectDiff(request("/api/project-diff?projectId=project-1", script))
    const timeline = await getRoomTimeline(request("/api/rooms/room-1/timeline", browser), roomParams)
    const sessions = await getRoomSessions(request("/api/rooms/room-1/sessions", browser), roomParams)
    const status = await getRoomStatus(request("/api/rooms/room-1/status", browser), roomParams)

    expect([recall.status, workspace.status, diff.status, timeline.status, sessions.status, status.status])
      .toEqual([200, 404, 200, 200, 200, 200])
    expect(await recall.json()).toMatchObject({ ok: true, prompt: "fixture prompt" })
    expect(await diff.json()).toMatchObject({ diff: "fixture diff" })
    expect(await timeline.json()).toEqual({ timeline: [] })
    expect(await sessions.json()).toEqual({ sessions: [] })
    expect(await status.json()).toMatchObject({ roomId: "room-1", bindingCount: 0 })
    expect(sources.getProjects).toHaveBeenCalledOnce()
    expect(sources.collectFinalReviewDiff).toHaveBeenCalledWith({
      projectId: "project-1", reportedModifiedFiles: [],
    })
  })
})
