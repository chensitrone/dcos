/**
 * DCOS-RUNTIME-ENFORCEMENT-PHASE-A-1
 * Runtime enforcement contracts — the Tool Invocation Boundary.
 *
 * The first minimal enforcement loop:
 *   Authority Grant → CapabilityProjection → Tool Invocation Boundary
 *     → Allow / Deny → supporting_runtime_receipt evidence
 *
 * Fail-closed invariants:
 * - Missing projection NEVER allows a tool.
 * - Unknown capability / unknown scope NEVER allows a tool.
 * - Tool execution happens ONLY after capability + scope checks pass.
 * - Evidence is supporting_runtime_receipt only; it never becomes execution truth.
 *
 * Out of scope (Phase A): MCP gateway, filesystem sandbox, network/process
 * enforcement — those capabilities stay contract-only and are NOT grantable
 * resources through this gate (fail closed).
 */
import type { AuthorityCapability } from "@/lib/authority/types"
import type { CapabilityProjection } from "@/lib/execution-binding/projection"

export const RUNTIME_ENFORCEMENT_VERSION = "v1" as const
export const TOOL_ENFORCEMENT_EVIDENCE_VERSION = 1 as const

/** The authority surface a tool invocation is checked against. */
export type ToolExecutionContext = {
  executionId: string
  runtimeId: string
  authorityProjection: CapabilityProjection
  /** The capability this tool invocation is requesting to exercise. */
  capability: AuthorityCapability
  /** Concrete resource target (canonical repository-relative path for filesystem tools). */
  resource: string
  now?: Date
}

export type ToolExecutionInput<TPayload = unknown> = {
  context: ToolExecutionContext
  payload: TPayload
}

/**
 * A tool that can ONLY run through the enforcement gate. execute() is invoked
 * by the gate strictly after capability + scope checks pass — tools must not
 * be reachable by any other path.
 */
export type ToolDefinition<TPayload = unknown, TResult = unknown> = {
  toolName: string
  requiredCapability: AuthorityCapability
  execute: (input: ToolExecutionInput<TPayload>) => Promise<TResult>
}

export type ToolEnforcementReason =
  | "AUTHORITY_PROJECTION_REQUIRED"
  | "CAPABILITY_NOT_PROJECTED"
  | "SCOPE_NOT_ALLOWED"

/**
 * Append-only per-call evidence. NEVER a verified dispatch receipt:
 * evidenceType is always "supporting_runtime_receipt" and
 * finalTruthAuthority is always false.
 */
export type ToolEnforcementEvidence = {
  version: 1
  evidenceId: string
  executionId: string
  runtimeId: string
  toolName: string
  /** "unknown" is only legal for DENIED evidence (unmapped tool → fail closed). */
  capability: AuthorityCapability | "unknown"
  resource: string
  decision: "ALLOWED" | "DENIED"
  reason?: ToolEnforcementReason
  timestamp: string
  evidenceType: "supporting_runtime_receipt"
  finalTruthAuthority: false
}

export type ToolExecutionDecision<TResult = unknown> =
  | {
      allowed: true
      toolName: string
      capability: AuthorityCapability
      resource: string
      result: TResult
      evidence: ToolEnforcementEvidence
    }
  | {
      allowed: false
      reason: ToolEnforcementReason
      toolName: string
      capability: AuthorityCapability
      resource: string
      detail: string
      evidence: ToolEnforcementEvidence
    }