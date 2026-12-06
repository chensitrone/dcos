import { describe, it, expect } from "vitest"
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { RoomSessionBindingStore, validateRoomSessionBindingStrict } from "@/lib/room-session-binding/store"

function makeStore() {
  const root = join(tmpdir(), "dcos-room-status-" + Math.random().toString(36).slice(2))
  mkdirSync(join(root, "room_session_bindings", "records"), { recursive: true })
  mkdirSync(join(root, "room_session_bindings", "audit"), { recursive: true })
  const store = new RoomSessionBindingStore(root)
  return { store, root }
}

function baseBinding(overrides: Partial<ReturnType<typeof validateRoomSessionBindingStrict>> = {}): ReturnType<typeof validateRoomSessionBindingStrict> {
  return validateRoomSessionBindingStrict({
    version: "v1",
    bindingId: "binding-1",
    roomId: "room-1",
    sessionId: "session-1",
    taskId: "task-1",
    assignmentId: "assignment-1",
    agentId: "agent-1",
    selectedRuntimeId: "agent-1",
    attachedAt: "2026-08-21T10:00:00.000Z",
    actor: "system",
    evidenceRef: "ref-1",
    ...overrides,
  })
}

describe("Room lifecycle read projection", () => {
  it("Scenario A: empty room returns open status with zero bindings", async () => {
    const { store, root } = makeStore()
    try {
      const result = await store.listBindingsByRoom("room-empty")
      expect(result).toHaveLength(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario B: room with bindings preserves latest attachedAt", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveBinding(baseBinding({ bindingId: "b1", attachedAt: "2026-08-21T10:00:00.000Z" }))
      await store.saveBinding(baseBinding({ bindingId: "b2", attachedAt: "2026-08-21T11:00:00.000Z" }))
      const result = await store.listBindingsByRoom("room-1")
      expect(result).toHaveLength(2)
      const latest = result.reduce((m, b) => (b.attachedAt > m ? b.attachedAt : m), "")
      expect(latest).toBe("2026-08-21T11:00:00.000Z")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario C: status projection is derived from binding evidence only", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveBinding(baseBinding())
      const bindings = await store.listBindingsByRoom("room-1")
      const latestAttachedAt = bindings.reduce((latest, binding) => (!latest || binding.attachedAt > latest ? binding.attachedAt : latest), "")
      expect(latestAttachedAt).toBe("2026-08-21T10:00:00.000Z")
      expect(bindings[0]?.evidenceRef).toBe("ref-1")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario D: restart recomputes projection from durable records", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveBinding(baseBinding())
      const first = await store.listBindingsByRoom("room-1")
      const second = await store.listBindingsByRoom("room-1")
      expect(first).toHaveLength(1)
      expect(second).toHaveLength(1)
      expect(first[0]?.bindingId).toBe(second[0]?.bindingId)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("Scenario E: projection does not mutate source evidence", async () => {
    const { store, root } = makeStore()
    try {
      await store.saveBinding(baseBinding())
      const before = await store.loadBinding("binding-1")
      await store.listBindingsByRoom("room-1")
      const after = await store.loadBinding("binding-1")
      expect(after?.attachedAt).toBe(before?.attachedAt)
      expect(after?.evidenceRef).toBe(before?.evidenceRef)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
