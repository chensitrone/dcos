/**
 * DCOS-RUNTIME-ENFORCEMENT-HARNESS-INTEGRATION-1
 * Harness tool invocation boundary enforcement.
 *
 * Honest boundary model:
 * - dsh executes tools INSIDE its own process; DCOS cannot interpose every
 *   tool call from this repo. The DCOS-controllable boundary is:
 *     ① PRE-SPAWN gate: projection required + declared artifact scopes checked
 *       → deny BEFORE dsh spawns ⇒ zero tool invocations.
 *     ② POST-HOC audit: observed tool/call events (session evidence) are
 *       checked against the projection (capability level); violations produce
 *       DENIED supporting_runtime_receipt evidence and fail the execution.
 * - Observed harness tool calls carry NO resource path in current evidence,
 *   so resource-level scope checking on observed calls is impossible — scope
 *   enforcement lives at the pre-spawn boundary (expectedArtifacts) and in a
 *   future dsh-side tool gate. This is documented, not papered over.
 */
import { canonicalizeResourcePath, authorityScopeCovers } from "@/lib/authority/path"
import type { AuthorityCapability } from "@/lib/authority/types"
import type { CapabilityProjection } from "@/lib/execution-binding/projection"
import { toolEnforcementEvidenceId, type ToolEnforcementEvidenceStore } from "./evidence"
import type { ToolEnforcementEvidence, ToolEnforcementReason } from "./types"

export class HarnessEnforcementError extends Error {
  constructor(
    readonly code: "AUTHORITY_PROJECTION_REQUIRED" | "ARTIFACT_SCOPE_DENIED" | "TOOL_ENFORCEMENT_VIOLATION",
    detail: string,
  ) {
    super(detail)
    this.name = "HarnessEnforcementError"
  }
}

/** Reviewed tool-name → capability mapping for observed harness tool calls. */
export const HARNESS_TOOL_CAPABILITY_MAP: ReadonlyArray<{ pattern: RegExp; capability: AuthorityCapability }> = [
  { pattern: /^(read_file|read|cat|view|list|list_dir|glob|grep|search|fetch)/i, capability: "filesystem.read" },
  { pattern: /^(write_file|write|edit|edit_file|create|append|mkdir|rm|mv|cp|patch)/i, capability: "filesystem.write" },
  { pattern: /^(shell|exec|run|bash|sh|pwsh|powershell|command|test)/i, capability: "process.execute" },
]

export function harnessToolCapability(toolName: string): AuthorityCapability | null {
  for (const mapping of HARNESS_TOOL_CAPABILITY_MAP) {
    if (mapping.pattern.test(toolName)) return mapping.capability
  }
  return null
}

function isProjection(value: unknown): value is CapabilityProjection {
  const p = value as CapabilityProjection | null | undefined
  return !!p && typeof p === "object" && p.version === "v1" &&
    typeof p.authorityGrantId === "string" && p.authorityGrantId.length > 0 &&
    typeof p.authorityDigest === "string" && p.authorityDigest.length > 0 &&
    Array.isArray(p.allowed)
}

/** ① PRE-SPAWN: projection is mandatory — missing ⇒ deny before any tool can run. */
export function assertHarnessProjection(projection: unknown): CapabilityProjection {
  if (!isProjection(projection)) {
    throw new HarnessEnforcementError("AUTHORITY_PROJECTION_REQUIRED", "authorityProjection 缺失或结构非法;dsh 禁止启动")
  }
  return projection
}

/** ① PRE-SPAWN: declared artifacts must be covered by the projection's filesystem.write scopes. */
export function checkHarnessArtifactScopes(input: {
  projection: CapabilityProjection
  artifacts: readonly { relativePath: string }[]
}): string[] {
  const violations: string[] = []
  const entry = input.projection.allowed.find((candidate) => candidate.capability === "filesystem.write")
  for (const artifact of input.artifacts) {
    const canonical = canonicalizeResourcePath(artifact.relativePath)
    if (!canonical.ok) {
      violations.push(artifact.relativePath + ": 非 canonical resource(" + canonical.detail + ")")
      continue
    }
    const covered = (entry?.allowedScopes ?? []).some((scope) => authorityScopeCovers(scope, canonical.path))
    if (!covered) {
      violations.push(artifact.relativePath + ": 超出 projection filesystem.write scopes")
    }
  }
  return violations
}

export type HarnessToolAuditEntry = {
  toolName: string
  capability: AuthorityCapability | "unknown"
  reason: ToolEnforcementReason
  detail: string
  evidence: ToolEnforcementEvidence
}

/**
 * ② POST-HOC audit of observed harness tool calls (capability level).
 * Returns ALLOWED/DENIED evidence per call; denied entries are returned
 * explicitly so the caller can fail the execution (never upgraded).
 */
export async function auditHarnessToolCalls(input: {
  toolCalls: readonly { name: string; summary?: string; status?: string }[]
  projection: CapabilityProjection
  executionId: string
  runtimeId: string
  evidence?: ToolEnforcementEvidenceStore
  now: Date
}): Promise<{ denied: HarnessToolAuditEntry[]; evidence: ToolEnforcementEvidence[] }> {
  const denied: HarnessToolAuditEntry[] = []
  const evidence: ToolEnforcementEvidence[] = []
  const timestamp = input.now.toISOString()

  for (const call of input.toolCalls) {
    const capability = harnessToolCapability(call.name)
    let reason: ToolEnforcementReason
    let detail: string
    if (capability === null) {
      reason = "CAPABILITY_NOT_PROJECTED"
      detail = "tool " + call.name + " 无 reviewed capability 映射(unknown);fail closed"
    } else if (!input.projection.allowed.some((entry) => entry.capability === capability)) {
      reason = "CAPABILITY_NOT_PROJECTED"
      detail = "tool " + call.name + " 需要 " + capability + ",不在 projection.allowed"
    } else {
      reason = "CAPABILITY_NOT_PROJECTED" // unused placeholder for allow path
      detail = ""
    }

    const decision = capability === null || !input.projection.allowed.some((entry) => entry.capability === capability)
      ? "DENIED" as const
      : "ALLOWED" as const
    if (decision === "ALLOWED") {
      const record: ToolEnforcementEvidence = {
        version: 1,
        evidenceId: toolEnforcementEvidenceId({
          executionId: input.executionId,
          runtimeId: input.runtimeId,
          toolName: call.name,
          capability: capability as AuthorityCapability,
          resource: "harness-tool:" + call.name,
          decision: "ALLOWED",
          timestamp,
        }),
        executionId: input.executionId,
        runtimeId: input.runtimeId,
        toolName: call.name,
        capability: capability as AuthorityCapability,
        resource: "harness-tool:" + call.name,
        decision: "ALLOWED",
        timestamp,
        evidenceType: "supporting_runtime_receipt",
        finalTruthAuthority: false,
      }
      evidence.push(record)
      if (input.evidence) await input.evidence.append(record)
      continue
    }

    const record: ToolEnforcementEvidence = {
      version: 1,
      evidenceId: toolEnforcementEvidenceId({
        executionId: input.executionId,
        runtimeId: input.runtimeId,
        toolName: call.name,
        capability: capability ?? "unknown",
        resource: "harness-tool:" + call.name,
        decision: "DENIED",
        reason,
        timestamp,
      }),
      executionId: input.executionId,
      runtimeId: input.runtimeId,
      toolName: call.name,
      capability: capability ?? "unknown",
      resource: "harness-tool:" + call.name,
      decision: "DENIED",
      reason,
      timestamp,
      evidenceType: "supporting_runtime_receipt",
      finalTruthAuthority: false,
    }
    evidence.push(record)
    if (input.evidence) await input.evidence.append(record)
    denied.push({ toolName: call.name, capability: capability ?? "unknown", reason, detail, evidence: record })
  }

  return { denied, evidence }
}
