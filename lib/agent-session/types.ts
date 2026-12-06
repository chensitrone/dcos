/**
 * DCOS-AGENT-SESSION-STORE-1: AgentSession durable model + state machine.
 *
 * immutable identity fields:
 *   sessionId, taskId, assignmentId, agentId, selectedRuntimeId
 *
 * states:
 *   created, started, working, needs_you, waiting, completed, failed, cancelled
 *
 * transition rules:
 *   - terminal recovery is forbidden
 *   - session identity mutation is forbidden
 */

export const AGENT_SESSION_SCHEMA_VERSION = "v1"

export const AGENT_SESSION_STATES = [
  "created",
  "started",
  "working",
  "needs_you",
  "waiting",
  "completed",
  "failed",
  "cancelled",
] as const

export type AgentSessionState = typeof AGENT_SESSION_STATES[number]

export type AgentSession = {
  version: typeof AGENT_SESSION_SCHEMA_VERSION
  sessionId: string
  taskId: string
  assignmentId: string
  agentId: string
  selectedRuntimeId: string
  state: AgentSessionState
  createdAt: string
  updatedAt: string
}

export type AgentSessionAuditEvent = {
  version: typeof AGENT_SESSION_SCHEMA_VERSION
  seq: number
  sessionId: string
  timestamp: string
  type: string
  actor: string
  payloadSummary?: string
  evidenceRef?: string
}
