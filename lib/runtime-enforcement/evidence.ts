/**
 * DCOS-RUNTIME-ENFORCEMENT-PHASE-A-1
 * Tool enforcement evidence store.
 *
 * - deterministic evidenceId: SHA-256 over canonical stable facts (incl. the
 *   decision timestamp) → identical call ⇒ identical id (idempotent append)
 * - append-only: one file per evidenceId, atomicWriteJson; no read-modify-write
 * - never modifies execution truth; never emits verified_dispatch_receipt
 * - every record is evidenceType "supporting_runtime_receipt" with
 *   finalTruthAuthority=false
 */
import { createHash } from "node:crypto"
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { canonicalStringify } from "@/lib/authority/canonical"
import { AUTHORITY_CAPABILITY_SET } from "@/lib/authority/types"
import { isValidTimestamp } from "@/lib/authority/validators"
import { enforceRuntimeEvidenceConstitution } from "@/lib/constitution/enforcement-wiring"
import type { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"
import { TOOL_ENFORCEMENT_EVIDENCE_VERSION, type ToolEnforcementEvidence } from "./types"

const ALLOWED_EVIDENCE_KEYS = [
  "version", "evidenceId", "executionId", "runtimeId", "toolName", "capability", "resource",
  "decision", "reason", "timestamp", "evidenceType", "finalTruthAuthority",
] as const

const DECISIONS: ReadonlySet<string> = new Set(["ALLOWED", "DENIED"])
const REASONS: ReadonlySet<string> = new Set(["AUTHORITY_PROJECTION_REQUIRED", "CAPABILITY_NOT_PROJECTED", "SCOPE_NOT_ALLOWED"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("tool enforcement evidence 校验失败: " + label, "store-corrupt")
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!(allowed as readonly string[]).includes(key)) fail(label + " 含未授权字段: " + key)
  }
}

function nonEmptyString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== "string" || value.length === 0) fail(label + "." + key + " 必须是非空字符串")
  return value
}

/** Deterministic content-derived evidence id. */
export function toolEnforcementEvidenceId(input: {
  executionId: string
  runtimeId: string
  toolName: string
  capability: string
  resource: string
  decision: "ALLOWED" | "DENIED"
  reason?: string
  timestamp: string
}): string {
  return createHash("sha256")
    .update(canonicalStringify({
      executionId: input.executionId,
      runtimeId: input.runtimeId,
      toolName: input.toolName,
      capability: input.capability,
      resource: input.resource,
      decision: input.decision,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      timestamp: input.timestamp,
    }), "utf8")
    .digest("hex")
}

export function validateToolEnforcementEvidence(value: unknown): ToolEnforcementEvidence {
  if (!isPlainObject(value)) fail("evidence 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_EVIDENCE_KEYS, "evidence")
  if (record.version !== TOOL_ENFORCEMENT_EVIDENCE_VERSION) fail("evidence version 未知")
  nonEmptyString(record, "evidenceId", "evidence")
  for (const key of ["executionId", "runtimeId", "toolName", "capability", "resource", "timestamp"]) {
    nonEmptyString(record, key, "evidence")
  }
  const capability = nonEmptyString(record, "capability", "evidence")
  const decision = nonEmptyString(record, "decision", "evidence")
  if (!DECISIONS.has(decision)) fail("evidence.decision 非法: " + decision)
  if (capability === "unknown") {
    if (decision !== "DENIED") fail("evidence.capability=unknown 只允许 DENIED")
  } else if (!AUTHORITY_CAPABILITY_SET.has(capability)) {
    fail("evidence.capability 非法: " + capability)
  }
  const reason = record["reason"]
  if (reason !== undefined && (typeof reason !== "string" || !REASONS.has(reason))) fail("evidence.reason 非法: " + String(reason))
  const timestamp = nonEmptyString(record, "timestamp", "evidence")
  if (!isValidTimestamp(timestamp)) fail("evidence.timestamp 非法时间戳")
  if (record.evidenceType !== "supporting_runtime_receipt") fail("evidence.evidenceType 必须为 supporting_runtime_receipt")
  if (record.finalTruthAuthority !== false) fail("evidence.finalTruthAuthority 必须为 false(不得升级 execution truth)")
  const evidence = record as unknown as ToolEnforcementEvidence
  if (evidence.evidenceId !== toolEnforcementEvidenceId(evidence)) fail("evidence.evidenceId 与内容不一致")
  return evidence
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class ToolEnforcementEvidenceStore {
  constructor(
    private readonly root: string,
    private readonly options: { constitutionEvidence?: ConstitutionViolationEvidenceStore } = {},
  ) {}

  private pathFor(evidenceId: string): string {
    return safeJoin(this.root, "tool-enforcement", evidenceId + ".json")
  }

  /** Append-only, idempotent (same facts → same evidenceId → same file). */
  async append(evidence: ToolEnforcementEvidence): Promise<ToolEnforcementEvidence> {
    // CI-08 FIRST:runtime evidence write must never carry truth escalation
    // (fail closed — violation recorded before any write)
    const candidate = evidence as unknown as Record<string, unknown>
    const guard = await enforceRuntimeEvidenceConstitution({
      evidence,
      context: {
        actor: "dcos-control-plane:evidence-store",
        executionId: typeof candidate.executionId === "string" ? candidate.executionId : undefined,
        runtimeId: typeof candidate.runtimeId === "string" ? candidate.runtimeId : undefined,
        store: this.options.constitutionEvidence,
        now: isValidTimestamp(candidate.timestamp) ? new Date(candidate.timestamp) : undefined,
      },
    })
    if (!guard.allowed) {
      throw new DurableStoreError("constitution CI-08 violation: runtime evidence 不得升级 truth(写入拒绝)", "constitution-violation")
    }
    const validated = validateToolEnforcementEvidence(evidence)
    await atomicWriteJson(this.pathFor(validated.evidenceId), validated)
    return validated
  }

  async load(evidenceId: string): Promise<ToolEnforcementEvidence | null> {
    const value = await readJsonFile<unknown>(this.pathFor(evidenceId))
    if (value === null) return null
    return validateToolEnforcementEvidence(value)
  }
}
