import { describe, it, expect } from "vitest"
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { RoomSessionBindingStore, validateRoomSessionBindingStrict, validateRoomSessionBindingAuditStrict, type RoomSessionBinding } from "@/lib/room-session-binding/store"

function makeStore() {
  const root = join(tmpdir(), "dcos-room-binding-" + Math.random().toString(36).slice(2))
  mkdirSync(root, { recursive: true })
  const store = new RoomSessionBindingStore(root)
  return { store, root }
}

function baseBinding(overrides: Partial<RoomSessionBinding> = {}): RoomSessionBinding {
  return validateRoomSessionBindingStrict({
    version: "v1",
    bindingId: "binding-1",
    roomId: "room-1",
    sessionId: "session-1",
    taskId: "task-1",
    assignmentId: "assignment-1",
    agentId: "agent-1",
    selectedRuntimeId: "agent-1",
    attachedAt: new Date().toISOString(),
    actor: "system",
    evidenceRef: "ref-1",
    ...overrides,
  })
}

describe("RoomSessionBindingStore", () => {
  it("Scenario A: save and load binding round-trip", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveBinding(baseBinding())
      const loaded = await store.loadBinding("binding-1")
      expect(loaded).not.toBeNull()
      expect(loaded?.roomId).toBe("room-1")
      expect(loaded?.sessionId).toBe("session-1")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario B: listBindingsByRoom filters by roomId", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveBinding(baseBinding())
      await store.saveBinding(baseBinding({ bindingId: "binding-2", roomId: "room-2", sessionId: "session-2" }))
      const room1 = await store.listBindingsByRoom("room-1")
      expect(room1).toHaveLength(1)
      expect(room1[0]?.bindingId).toBe("binding-1")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario C: binding audit append-only with seq", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveBinding(baseBinding())
      await store.appendAudit("binding-1", { type: "room_session_attached", actor: "system", payloadSummary: "attached" })
      await store.appendAudit("binding-1", { type: "room_session_attached", actor: "operator", payloadSummary: "retained" })
      const events = await store.loadAudit("binding-1")
      expect(events).toHaveLength(2)
      expect(events[0]?.seq).toBe(1)
      expect(events[1]?.seq).toBe(2)
      expect(events[0]?.type).toBe("room_session_attached")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario D: invalid binding schema is rejected", async () => {
    const { store, root } = makeStore()
    try {
      const invalidBinding = {
        ...baseBinding(),
        roomId: "",
      } as RoomSessionBinding
      await expect(store.saveBinding(invalidBinding)).rejects.toThrow()
      await expect(store.loadBinding("missing")).resolves.toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario E: projection source evidence references preserved", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveBinding(baseBinding({ evidenceRef: "evidence-1" }))
      await store.appendAudit("binding-1", { type: "room_session_attached", actor: "system", evidenceRef: "evidence-1" })
      const events = await store.loadAudit("binding-1")
      expect(events[0]?.evidenceRef).toBe("evidence-1")
      const binding = await store.loadBinding("binding-1")
      expect(binding?.evidenceRef).toBe("evidence-1")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("RoomSessionBinding validators", () => {
  it("validates strict schema for binding", () => {
    expect(() => validateRoomSessionBindingStrict(baseBinding())).not.toThrow()
  })

  it("validates strict schema for binding audit", () => {
    expect(() => validateRoomSessionBindingAuditStrict({
      version: "v1",
      seq: 1,
      bindingId: "binding-1",
      roomId: "room-1",
      sessionId: "session-1",
      timestamp: new Date().toISOString(),
      type: "room_session_attached",
      actor: "system",
    })).not.toThrow()
  })
})
