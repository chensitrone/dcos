/**
 * DCOS-ROOM-EVIDENCE-PROJECTION-1: RoomSessionBinding read store.
 *
 * Scope: READ-ONLY projection support only.
 * Storage: ControlPlaneStateRoot only.
 * Pattern: strict allowlist schema + atomic write + path-safe root.
 *
 * This store does NOT:
 * - create/manage Rooms
 * - modify AgentSession
 * - trigger Execution
 * - provide write API
 */

import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"

export const ROOM_SESSION_BINDING_SCHEMA_VERSION = "v1"

export type RoomSessionBinding = {
  version: typeof ROOM_SESSION_BINDING_SCHEMA_VERSION
  bindingId: string
  roomId: string
  sessionId: string
  taskId: string
  assignmentId: string
  agentId: string
  selectedRuntimeId: string
  attachedAt: string
  actor: string
  evidenceRef?: string
}

export type RoomSessionBindingAuditEvent = {
  version: typeof ROOM_SESSION_BINDING_SCHEMA_VERSION
  seq: number
  bindingId: string
  roomId: string
  sessionId: string
  timestamp: string
  type: string
  actor: string
  payloadSummary?: string
  evidenceRef?: string
}

const ALLOWED_BINDING_KEYS = [
  "version",
  "bindingId",
  "roomId",
  "sessionId",
  "taskId",
  "assignmentId",
  "agentId",
  "selectedRuntimeId",
  "attachedAt",
  "actor",
  "evidenceRef",
] as const

const ALLOWED_BINDING_AUDIT_KEYS = [
  "version",
  "seq",
  "bindingId",
  "roomId",
  "sessionId",
  "timestamp",
  "type",
  "actor",
  "payloadSummary",
  "evidenceRef",
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("room session binding store schema 校验失败: " + label, "store-corrupt")
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!(allowed as readonly string[]).includes(key)) fail(label + " 含未授权字段: " + key)
  }
}

function requireString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export function validateRoomSessionBindingStrict(value: unknown): RoomSessionBinding {
  if (!isPlainObject(value)) fail("binding 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_BINDING_KEYS, "binding")
  if (record.version !== ROOM_SESSION_BINDING_SCHEMA_VERSION) fail("binding version 未知: " + String(record.version))
  requireString(record, "bindingId", "binding")
  requireString(record, "roomId", "binding")
  requireString(record, "sessionId", "binding")
  requireString(record, "taskId", "binding")
  requireString(record, "assignmentId", "binding")
  requireString(record, "agentId", "binding")
  requireString(record, "selectedRuntimeId", "binding")
  requireString(record, "attachedAt", "binding")
  requireString(record, "actor", "binding")
  return record as unknown as RoomSessionBinding
}

export function validateRoomSessionBindingAuditStrict(value: unknown): RoomSessionBindingAuditEvent {
  if (!isPlainObject(value)) fail("binding audit 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_BINDING_AUDIT_KEYS, "binding audit")
  if (record.version !== ROOM_SESSION_BINDING_SCHEMA_VERSION) fail("binding audit version 未知: " + String(record.version))
  if (!Number.isInteger((record as Record<string, unknown>).seq) || (record as Record<string, number>).seq < 1) fail("binding audit.seq 必须是正整数")
  requireString(record, "bindingId", "binding audit")
  requireString(record, "roomId", "binding audit")
  requireString(record, "sessionId", "binding audit")
  requireString(record, "timestamp", "binding audit")
  requireString(record, "type", "binding audit")
  requireString(record, "actor", "binding audit")
  return record as unknown as RoomSessionBindingAuditEvent
}

export class RoomSessionBindingStore {
  constructor(private readonly root: string) {}

  private bindingPathFor(bindingId: string): string {
    return safeJoin(this.root, "room_session_bindings", "records", bindingId + ".json")
  }

  private auditPathFor(bindingId: string): string {
    return safeJoin(this.root, "room_session_bindings", "audit", bindingId + ".json")
  }

  async saveBinding(binding: RoomSessionBinding): Promise<void> {
    await validateRoomSessionBindingStrict(binding)
    await atomicWriteJson(this.bindingPathFor(binding.bindingId), binding)
  }

  async loadBinding(bindingId: string): Promise<RoomSessionBinding | null> {
    const value = await readJsonFile<unknown>(this.bindingPathFor(bindingId))
    if (value === null) return null
    return validateRoomSessionBindingStrict(value)
  }

  async listBindingsByRoom(roomId: string): Promise<RoomSessionBinding[]> {
    const recordsDir = safeJoin(this.root, "room_session_bindings", "records")
    let entries: string[]
    try {
      entries = await import("node:fs").then((fs) => fs.readdirSync(recordsDir))
    } catch {
      return []
    }
    const results: RoomSessionBinding[] = []
    for (const name of entries) {
      if (!name.endsWith(".json")) continue
      const filePath = safeJoin(recordsDir, name)
      const value = await readJsonFile<unknown>(filePath)
      if (!value || !isPlainObject(value)) continue
      const binding = validateRoomSessionBindingStrict(value)
      if (binding.roomId !== roomId) continue
      results.push(binding)
    }
    return results
  }

  async appendAudit(bindingId: string, event: { type: string; actor: string; payloadSummary?: string; evidenceRef?: string }): Promise<void> {
    const filePath = this.auditPathFor(bindingId)
    const existing = await readJsonFile<unknown>(filePath)
    const events: RoomSessionBindingAuditEvent[] = Array.isArray(existing)
      ? (existing as unknown[]).map((v) => validateRoomSessionBindingAuditStrict(v))
      : []
    const nextSeq = events.length + 1
    const binding = await this.loadBinding(bindingId)
    events.push({
      version: ROOM_SESSION_BINDING_SCHEMA_VERSION,
      seq: nextSeq,
      bindingId,
      roomId: binding?.roomId ?? "",
      sessionId: binding?.sessionId ?? "",
      timestamp: new Date().toISOString(),
      type: event.type,
      actor: event.actor,
      payloadSummary: event.payloadSummary,
      evidenceRef: event.evidenceRef,
    })
    await atomicWriteJson(filePath, events)
  }

  async loadAudit(bindingId: string): Promise<RoomSessionBindingAuditEvent[]> {
    const value = await readJsonFile<unknown>(this.auditPathFor(bindingId))
    if (value === null) return []
    if (!Array.isArray(value)) throw new DurableStoreError("room session binding audit 文件损坏", "store-corrupt")
    return value.map((v) => validateRoomSessionBindingAuditStrict(v))
  }
}
