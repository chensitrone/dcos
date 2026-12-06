/**
 * DCOS-CONSTITUTION-GUARD-CORE-IMPLEMENTATION-1
 * Constitution Violation Evidence.
 *
 * - deterministic evidenceId over canonical facts + timestamp
 * - digest over the semantic facts (content fingerprint)
 * - append-only (one file per id, atomicWriteJson), fail-closed validation
 * - finalTruthAuthority=false: a violation record explains, never proves truth
 */
import { createHash } from "node:crypto"
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { canonicalStringify } from "@/lib/authority/canonical"
import { isValidTimestamp } from "@/lib/authority/validators"
import { CONSTITUTION_VIOLATION_EVIDENCE_VERSION, type ConstitutionInvariantId } from "./types"

const ALLOWED_EVIDENCE_KEYS = [
  "version", "evidenceId", "invariantId", "executionId", "runtimeId", "actor",
  "reason", "evidenceRefs", "digest", "at", "nodeType", "finalTruthAuthority",
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("constitution violation evidence 校验失败: " + label, "store-corrupt")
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

function optionalString(record: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "string") fail(label + "." + key + " 必须是字符串")
  return value
}

export type ConstitutionViolationEvidenceInput = {
  invariantId: ConstitutionInvariantId
  executionId?: string
  runtimeId?: string
  actor: string
  reason: string
  evidenceRefs?: string[]
  at: string
}

export type ConstitutionViolationEvidence = {
  version: 1
  evidenceId: string
  invariantId: ConstitutionInvariantId
  executionId?: string
  runtimeId?: string
  actor: string
  reason: string
  evidenceRefs: string[]
  digest: string
  at: string
  nodeType: "constitution_violation"
  finalTruthAuthority: false
}

/** Semantic content digest (fingerprint of the violation facts). */
export function constitutionViolationDigest(input: Omit<ConstitutionViolationEvidenceInput, "at">): string {
  return createHash("sha256").update(canonicalStringify({
    invariantId: input.invariantId,
    ...(input.executionId !== undefined ? { executionId: input.executionId } : {}),
    ...(input.runtimeId !== undefined ? { runtimeId: input.runtimeId } : {}),
    actor: input.actor,
    reason: input.reason,
    evidenceRefs: input.evidenceRefs ?? [],
  }), "utf8").digest("hex")
}

/** Deterministic event identity: content digest + timestamp. */
export function constitutionViolationEvidenceId(input: ConstitutionViolationEvidenceInput): string {
  return createHash("sha256").update(canonicalStringify({
    digest: constitutionViolationDigest(input),
    at: input.at,
  }), "utf8").digest("hex")
}

export function createConstitutionViolationEvidence(input: ConstitutionViolationEvidenceInput): ConstitutionViolationEvidence {
  return {
    version: CONSTITUTION_VIOLATION_EVIDENCE_VERSION,
    evidenceId: constitutionViolationEvidenceId(input),
    invariantId: input.invariantId,
    ...(input.executionId !== undefined ? { executionId: input.executionId } : {}),
    ...(input.runtimeId !== undefined ? { runtimeId: input.runtimeId } : {}),
    actor: input.actor,
    reason: input.reason,
    evidenceRefs: input.evidenceRefs ?? [],
    digest: constitutionViolationDigest(input),
    at: input.at,
    nodeType: "constitution_violation",
    finalTruthAuthority: false,
  }
}

export function validateConstitutionViolationEvidence(value: unknown): ConstitutionViolationEvidence {
  if (!isPlainObject(value)) fail("evidence 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_EVIDENCE_KEYS, "evidence")
  if (record.version !== CONSTITUTION_VIOLATION_EVIDENCE_VERSION) fail("evidence version 未知")
  nonEmptyString(record, "evidenceId", "evidence")
  const invariantId = nonEmptyString(record, "invariantId", "evidence")
  if (invariantId !== "CI-01" && invariantId !== "CI-02" && invariantId !== "CI-08" && invariantId !== "CI-10" && invariantId !== "CI-17") {
    fail("evidence.invariantId 非法: " + invariantId)
  }
  optionalString(record, "executionId", "evidence")
  optionalString(record, "runtimeId", "evidence")
  nonEmptyString(record, "actor", "evidence")
  nonEmptyString(record, "reason", "evidence")
  const refs = record["evidenceRefs"]
  if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== "string")) fail("evidence.evidenceRefs 必须是字符串数组")
  nonEmptyString(record, "digest", "evidence")
  const at = nonEmptyString(record, "at", "evidence")
  if (!isValidTimestamp(at)) fail("evidence.at 非法时间戳")
  if (record.nodeType !== "constitution_violation") fail("evidence.nodeType 非法")
  if (record.finalTruthAuthority !== false) fail("evidence.finalTruthAuthority 必须为 false")
  const evidence = record as unknown as ConstitutionViolationEvidence
  const input = {
    invariantId: evidence.invariantId,
    ...(evidence.executionId !== undefined ? { executionId: evidence.executionId } : {}),
    ...(evidence.runtimeId !== undefined ? { runtimeId: evidence.runtimeId } : {}),
    actor: evidence.actor,
    reason: evidence.reason,
    evidenceRefs: evidence.evidenceRefs,
    at: evidence.at,
  } satisfies ConstitutionViolationEvidenceInput
  if (evidence.evidenceId !== constitutionViolationEvidenceId(input)) fail("evidence.evidenceId 与内容不一致")
  if (evidence.digest !== constitutionViolationDigest(input)) fail("evidence.digest 与内容不一致")
  return evidence
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class ConstitutionViolationEvidenceStore {
  constructor(private readonly root: string) {}

  private pathFor(evidenceId: string): string {
    return safeJoin(this.root, "constitution-violations", evidenceId + ".json")
  }

  async append(evidence: ConstitutionViolationEvidence): Promise<ConstitutionViolationEvidence> {
    const validated = validateConstitutionViolationEvidence(evidence)
    await atomicWriteJson(this.pathFor(validated.evidenceId), validated)
    return validated
  }

  async load(evidenceId: string): Promise<ConstitutionViolationEvidence | null> {
    const value = await readJsonFile<unknown>(this.pathFor(evidenceId))
    if (value === null) return null
    return validateConstitutionViolationEvidence(value)
  }
}
