/**
 * DCOS-AGENT-SESSION-STORE-1: AgentSession store.
 *
 * Storage: ControlPlaneStateRoot only.
 * Pattern: strict allowlist schema + atomic write + path-safe root.
 */

import { join } from "node:path"
import { readdirSync } from "node:fs"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import {
  AGENT_SESSION_STATES,
  AGENT_SESSION_SCHEMA_VERSION,
  type AgentSession,
  type AgentSessionAuditEvent,
  type AgentSessionState,
} from "./types"

const ALLOWED_SESSION_KEYS = [
  "version",
  "sessionId",
  "taskId",
  "assignmentId",
  "agentId",
  "selectedRuntimeId",
  "state",
  "createdAt",
  "updatedAt",
] as const

const ALLOWED_AUDIT_KEYS = [
  "version",
  "seq",
  "sessionId",
  "timestamp",
  "type",
  "actor",
  "payloadSummary",
  "evidenceRef",
] as const

const IMMUTABLE_IDENTITY_KEYS = [
  "sessionId",
  "taskId",
  "assignmentId",
  "agentId",
  "selectedRuntimeId",
] as const

const TRANSITIONS: Record<AgentSessionState, AgentSessionState[]> = {
  created: ["started"],
  started: ["working", "needs_you", "waiting", "completed", "failed", "cancelled"],
  working: ["needs_you", "waiting", "completed", "failed", "cancelled"],
  needs_you: ["working", "waiting", "completed", "failed"],
  waiting: ["working", "completed", "failed"],
  completed: [],
  failed: [],
  cancelled: [],
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("agent session store schema 校验失败: " + label, "store-corrupt")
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

function requireState(value: unknown): AgentSessionState {
  const state = typeof value === "string" ? value : ""
  if (!AGENT_SESSION_STATES.includes(state as AgentSessionState)) {
    fail("state 非法: " + String(value))
  }
  return state as AgentSessionState
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export function validateAgentSessionStrict(value: unknown): AgentSession {
  if (!isPlainObject(value)) fail("session 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_SESSION_KEYS, "session")
  if (record.version !== AGENT_SESSION_SCHEMA_VERSION) fail("session version 未知: " + String(record.version))
  requireString(record, "sessionId", "session")
  requireString(record, "taskId", "session")
  requireString(record, "assignmentId", "session")
  requireString(record, "agentId", "session")
  requireString(record, "selectedRuntimeId", "session")
  requireState(record.state)
  requireString(record, "createdAt", "session")
  requireString(record, "updatedAt", "session")
  return record as unknown as AgentSession
}

export function validateAgentSessionAuditStrict(value: unknown): AgentSessionAuditEvent {
  if (!isPlainObject(value)) fail("audit 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_AUDIT_KEYS, "audit")
  if (record.version !== AGENT_SESSION_SCHEMA_VERSION) fail("audit version 未知: " + String(record.version))
  if (!Number.isInteger((record as Record<string, unknown>).seq) || (record as Record<string, number>).seq < 1) fail("audit.seq 必须是正整数")
  requireString(record, "sessionId", "audit")
  requireString(record, "timestamp", "audit")
  requireString(record, "type", "audit")
  requireString(record, "actor", "audit")
  return record as unknown as AgentSessionAuditEvent
}

export type { AgentSession, AgentSessionAuditEvent, AgentSessionState }
export class AgentSessionStore {
  constructor(private readonly root: string) {}

  private pathFor(sessionId: string): string {
    return safeJoin(this.root, "records", sessionId + ".json")
  }

  private auditPathFor(sessionId: string): string {
    return safeJoin(this.root, "audit", sessionId + ".json")
  }

  async createSession(session: AgentSession): Promise<void> {
    const existing = await this.loadSession(session.sessionId)
    if (existing) {
      throw new DurableStoreError("session 已存在: " + session.sessionId, "session-exists")
    }
    await validateAgentSessionStrict(session)
    await atomicWriteJson(this.pathFor(session.sessionId), session)
    await this.appendAudit(session.sessionId, {
      type: "session_created",
      actor: "system",
      payloadSummary: JSON.stringify({
        taskId: session.taskId,
        assignmentId: session.assignmentId,
        agentId: session.agentId,
        selectedRuntimeId: session.selectedRuntimeId,
      }),
    })
  }

  async saveSession(session: AgentSession): Promise<void> {
    const existing = await this.loadSession(session.sessionId)
    if (existing) {
      for (const key of IMMUTABLE_IDENTITY_KEYS) {
        if ((existing as Record<string, unknown>)[key] !== (session as Record<string, unknown>)[key]) {
          fail("session identity 不允许变更: " + key)
        }
      }
    }
    await atomicWriteJson(this.pathFor(session.sessionId), session)
  }

  async loadSession(sessionId: string): Promise<AgentSession | null> {
    const value = await readJsonFile<unknown>(this.pathFor(sessionId))
    if (value === null) return null
    return validateAgentSessionStrict(value)
  }

  async transition(sessionId: string, to: AgentSessionState, actor = "system"): Promise<AgentSession> {
    const session = await this.loadSession(sessionId)
    if (!session) throw new DurableStoreError("session 不存在: " + sessionId, "session-missing")

    const allowed = TRANSITIONS[session.state]
    if (!allowed.includes(to)) {
      throw new DurableStoreError(
        "非法状态转换: " + session.state + " -> " + to,
        "illegal-transition",
      )
    }

    const updated: AgentSession = {
      ...session,
      state: to,
      updatedAt: new Date().toISOString(),
    }
    await this.saveSession(updated)
    await this.appendAudit(sessionId, {
      type: "transition",
      actor,
      payloadSummary: session.state + " -> " + to,
    })
    return updated
  }

  async appendAudit(sessionId: string, event: { type: string; actor: string; payloadSummary?: string; evidenceRef?: string }): Promise<void> {
    const filePath = this.auditPathFor(sessionId)
    const existing = await readJsonFile<unknown>(filePath)
    const events: AgentSessionAuditEvent[] = Array.isArray(existing)
      ? (existing as unknown[]).map((v) => validateAgentSessionAuditStrict(v))
      : []
    const nextSeq = events.length + 1
    events.push({
      version: AGENT_SESSION_SCHEMA_VERSION,
      seq: nextSeq,
      sessionId,
      timestamp: new Date().toISOString(),
      type: event.type,
      actor: event.actor,
      payloadSummary: event.payloadSummary,
      evidenceRef: event.evidenceRef,
    })
    await atomicWriteJson(filePath, events)
  }

  async requestHumanInput(sessionId: string, input: { question: string; reason: string; requestedBy: string; evidenceRef?: string }): Promise<void> {
    const session = await this.loadSession(sessionId)
    if (!session) throw new DurableStoreError("session 不存在: " + sessionId, "session-missing")
    if (session.state !== "working") {
      throw new DurableStoreError("requestHumanInput 仅允许 working session", "illegal-transition")
    }
    const updated = { ...session, state: "needs_you" as AgentSessionState, updatedAt: new Date().toISOString() }
    await this.saveSession(updated)
    await this.appendAudit(sessionId, {
      type: "session_needs_you",
      actor: input.requestedBy,
      payloadSummary: JSON.stringify({ question: input.question, reason: input.reason }),
      evidenceRef: input.evidenceRef,
    })
  }

  async applyHumanResponse(sessionId: string, response: { response: string; actor: string }): Promise<void> {
    const session = await this.loadSession(sessionId)
    if (!session) throw new DurableStoreError("session 不存在: " + sessionId, "session-missing")
    if (session.state !== "needs_you") {
      throw new DurableStoreError("applyHumanResponse 仅允许 needs_you session", "illegal-transition")
    }
    await this.appendAudit(sessionId, {
      type: "user_response",
      actor: response.actor,
      payloadSummary: JSON.stringify({ response: response.response }),
    })
    const updated = { ...session, state: "working" as AgentSessionState, updatedAt: new Date().toISOString() }
    await this.saveSession(updated)
    await this.appendAudit(sessionId, {
      type: "session_resumed",
      actor: response.actor,
      payloadSummary: JSON.stringify({ from: "needs_you", to: "working" }),
    })
  }

  async loadAudit(sessionId: string): Promise<AgentSessionAuditEvent[]> {
    const value = await readJsonFile<unknown>(this.auditPathFor(sessionId))
    if (value === null) return []
    if (!Array.isArray(value)) throw new DurableStoreError("agent session audit 文件损坏", "store-corrupt")
    return value.map((v) => validateAgentSessionAuditStrict(v))
  }

  async listSessions(filters?: { state?: AgentSessionState; taskId?: string; assignmentId?: string }): Promise<Pick<AgentSession, "sessionId" | "taskId" | "assignmentId" | "agentId" | "selectedRuntimeId" | "state" | "updatedAt">[]> {
    const recordsDir = safeJoin(this.root, "records")
    let entries: string[]
    try {
      entries = readdirSync(recordsDir)
    } catch {
      return []
    }
    const results: Pick<AgentSession, "sessionId" | "taskId" | "assignmentId" | "agentId" | "selectedRuntimeId" | "state" | "updatedAt">[] = []
    for (const name of entries) {
      if (!name.endsWith(".json")) continue
      const filePath = safeJoin(recordsDir, name)
      const value = await readJsonFile<unknown>(filePath)
      if (!value || !isPlainObject(value)) continue
      const session = validateAgentSessionStrict(value)
      if (filters?.state && session.state !== filters.state) continue
      if (filters?.taskId && session.taskId !== filters.taskId) continue
      if (filters?.assignmentId && session.assignmentId !== filters.assignmentId) continue
      results.push({
        sessionId: session.sessionId,
        taskId: session.taskId,
        assignmentId: session.assignmentId,
        agentId: session.agentId,
        selectedRuntimeId: session.selectedRuntimeId,
        state: session.state,
        updatedAt: session.updatedAt,
      })
    }
    return results
  }
}
