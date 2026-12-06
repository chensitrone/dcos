import { describe, it, expect } from "vitest"
import { AgentSessionStore, type AgentSession } from "@/lib/agent-session/store"
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

function makeStore() {
  const root = join(tmpdir(), "dcos-agent-session-" + Math.random().toString(16).slice(2))
  mkdirSync(root, { recursive: true })
  return { store: new AgentSessionStore(root), root }
}

function baseSession(overrides = {}): AgentSession {
  return {
    version: "v1",
    sessionId: "session-1",
    taskId: "task-1",
    assignmentId: "assignment-1",
    agentId: "agent-1",
    selectedRuntimeId: "agent-1",
    state: "created",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  }
}

describe("AgentSessionStore", () => {
  it("Scenario A: created -> started -> working -> completed", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      const started = await store.transition("session-1", "started")
      expect(started.state).toBe("started")
      const working = await store.transition("session-1", "working")
      expect(working.state).toBe("working")
      const completed = await store.transition("session-1", "completed")
      expect(completed.state).toBe("completed")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario B: event append-only", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.appendAudit("session-1", { type: "created", actor: "system" })
      await store.appendAudit("session-1", { type: "started", actor: "system" })
      const events = await store.loadAudit("session-1")
      expect(events).toHaveLength(2)
      expect(events[0].seq).toBe(1)
      expect(events[1].seq).toBe(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario C: restart recovery", async () => {
    const root = join(tmpdir(), "dcos-agent-session-restart-" + Math.random().toString(16).slice(2))
    mkdirSync(root, { recursive: true })
    const store = new AgentSessionStore(root)
    await store.saveSession(baseSession())
    const recovered = await store.loadSession("session-1")
    expect(recovered?.state).toBe("created")
    expect(recovered?.assignmentId).toBe("assignment-1")
    rmSync(root, { recursive: true, force: true })
  })

  it("Scenario D: illegal transition rejected", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await expect(store.transition("session-1", "working")).rejects.toThrow()
      await expect(store.transition("session-1", "completed")).rejects.toThrow()
      const current = await store.loadSession("session-1")
      expect(current?.state).toBe("created")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects terminal recovery transition", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.transition("session-1", "started")
      await store.transition("session-1", "working")
      await store.transition("session-1", "completed")
      await expect(store.transition("session-1", "working")).rejects.toThrow()
      await expect(store.transition("session-1", "started")).rejects.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects session identity mutation", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await expect(
        store.saveSession(
          baseSession({
            taskId: "task-2",
            assignmentId: "assignment-2",
          }),
        ),
      ).rejects.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("createSession creates then allows started transition", async () => {
    const { store, root } = makeStore()
    try {
      await store.createSession(baseSession())
      const created = await store.loadSession("session-1")
      expect(created?.state).toBe("created")
      const started = await store.transition("session-1", "started")
      expect(started.state).toBe("started")
      const events = await store.loadAudit("session-1")
      expect(events.some((e) => e.type === "session_created")).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("createSession rejects duplicate sessionId", async () => {
    const { store, root } = makeStore()
    try {
      await store.createSession(baseSession())
      await expect(store.createSession(baseSession())).rejects.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario A: working -> needs_you", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.transition("session-1", "started")
      await store.transition("session-1", "working")
      await store.requestHumanInput("session-1", {
        question: "请确认预算上限",
        reason: "provider 返回 over_budget 候选",
        requestedBy: "agent-1",
        evidenceRef: "assignment-1",
      })
      const session = await store.loadSession("session-1")
      expect(session?.state).toBe("needs_you")
      const events = await store.loadAudit("session-1")
      expect(events.some((e) => e.type === "session_needs_you")).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario B: user response -> resumed -> working", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.transition("session-1", "started")
      await store.transition("session-1", "working")
      await store.requestHumanInput("session-1", {
        question: "确认?",
        reason: "uncertain",
        requestedBy: "agent-1",
      })
      await store.applyHumanResponse("session-1", { response: "继续", actor: "operator" })
      const session = await store.loadSession("session-1")
      expect(session?.state).toBe("working")
      const events = await store.loadAudit("session-1")
      expect(events.some((e) => e.type === "user_response")).toBe(true)
      expect(events.some((e) => e.type === "session_resumed")).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario D: terminal rejection for needs_you flow", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await expect(store.requestHumanInput("session-1", { question: "", reason: "", requestedBy: "" })).rejects.toThrow()
      await store.transition("session-1", "started")
      await store.transition("session-1", "working")
      await store.requestHumanInput("session-1", { question: "", reason: "", requestedBy: "" })
      await expect(store.applyHumanResponse("session-1", { response: "", actor: "" })).rejects.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario E: needs_you does not mutate identity", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.transition("session-1", "started")
      await store.transition("session-1", "working")
      await store.requestHumanInput("session-1", { question: "q", reason: "r", requestedBy: "agent-1" })
      const session = await store.loadSession("session-1")
      expect(session?.sessionId).toBe("session-1")
      expect(session?.assignmentId).toBe("assignment-1")
      expect(session?.agentId).toBe("agent-1")
      expect(session?.selectedRuntimeId).toBe("agent-1")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario A: GET session returns loaded session", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      const session = await store.loadSession("session-1")
      expect(session).not.toBeNull()
      expect(session?.state).toBe("created")
      expect(session?.assignmentId).toBe("assignment-1")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario B: GET history returns audit events", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.appendAudit("session-1", { type: "session_created", actor: "system" })
      const events = await store.loadAudit("session-1")
      expect(events).toHaveLength(1)
      expect(events[0].type).toBe("session_created")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario C: cancel transition to terminal cancelled", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.transition("session-1", "started")
      await store.transition("session-1", "working")
      const cancelled = await store.transition("session-1", "cancelled", "operator")
      expect(cancelled.state).toBe("cancelled")
      const events = await store.loadAudit("session-1")
      const transitionEvents = events.filter((e) => e.type === "transition")
      expect(transitionEvents.some((e) => e.payloadSummary?.includes("cancelled"))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario D: terminal protection rejects cancel from completed", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.transition("session-1", "started")
      await store.transition("session-1", "working")
      await store.transition("session-1", "completed")
      await expect(store.transition("session-1", "cancelled", "operator")).rejects.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario A: listSessions returns durable records", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.saveSession(baseSession({ sessionId: "session-2", taskId: "task-2", state: "working" }))
      const all = await store.listSessions()
      expect(all).toHaveLength(2)
      const ids = all.map((s) => s.sessionId).sort()
      expect(ids).toEqual(["session-1", "session-2"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario B: listSessions filters by state and taskId", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      await store.saveSession(baseSession({ sessionId: "session-2", taskId: "task-2", state: "working" }))
      const byState = await store.listSessions({ state: "working" })
      expect(byState).toHaveLength(1)
      expect(byState[0]?.sessionId).toBe("session-2")
      const byTask = await store.listSessions({ taskId: "task-1" })
      expect(byTask).toHaveLength(1)
      expect(byTask[0]?.assignmentId).toBe("assignment-1")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario C: listSessions derived from durable records only", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      const listed = await store.listSessions()
      expect(listed[0]).not.toHaveProperty("version")
      expect(listed[0]).not.toHaveProperty("createdAt")
      expect(listed[0]).toMatchObject({ sessionId: "session-1", state: "created", agentId: "agent-1" })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario E: listSessions does not mutate session data", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveSession(baseSession())
      const before = await store.loadSession("session-1")
      await store.listSessions()
      const after = await store.loadSession("session-1")
      expect(after).toEqual(before)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
