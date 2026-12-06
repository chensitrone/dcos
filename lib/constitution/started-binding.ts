/**
 * DCOS-CONSTITUTION-STARTED-BINDING-1
 * Started lifecycle constitution binding.
 *
 * Every real provider invocation must be traceable from the started state:
 *   execution -> dispatch -> constitutionBindingRef -> constitution digest.
 *
 * - validateStartedConstitutionBinding: fail-closed started-record gate
 *   (ref exists -> binding evidence exists -> constitution digest matches).
 * - StartedConstitutionBindingEvidence: deterministic id, content digest,
 *   append-only store, finalTruthAuthority=false, tamper detection on read.
 *
 * This module does NOT modify authority semantics, the dispatch state machine,
 * runtime adapters, reconciliation, or Board — it only adds a started-boundary
 * validation contract + append-only evidence.
 */
import { createHash } from "node:crypto"
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { canonicalStringify } from "@/lib/authority/canonical"
import { isValidTimestamp } from "@/lib/authority/validators"
import type { DispatchConstitutionValidator } from "./dispatch-binding"

export const STARTED_CONSTITUTION_BINDING_EVIDENCE_VERSION = 1 as const
export type StartedConstitutionBindingEvidence = {
  version: 1
  evidenceId: string
  executionId: string
  dispatchId: string
  startedRecordId: string
  constitutionBindingRef: string
  constitutionDigest: string
  digest: string
  boundAt: string
  nodeType: "started_constitution_binding"
  finalTruthAuthority: false
}

export type StartedConstitutionBindingFacts = Omit<
  StartedConstitutionBindingEvidence,
  "version" | "evidenceId" | "digest" | "nodeType" | "finalTruthAuthority"
>
export function startedRecordIdFor(input: { executionId: string; dispatchId: string; startedAt: string }): string {
  return createHash("sha256")
    .update(canonicalStringify({
      executionId: input.executionId,
      dispatchId: input.dispatchId,
      state: "started",
      startedAt: input.startedAt,
    }), "utf8")
    .digest("hex")
}

function canonicalStartedFacts(input: StartedConstitutionBindingFacts): Record<string, unknown> {
  return {
    version: 1,
    executionId: input.executionId,
    dispatchId: input.dispatchId,
    startedRecordId: input.startedRecordId,
    constitutionBindingRef: input.constitutionBindingRef,
    constitutionDigest: input.constitutionDigest,
    nodeType: "started_constitution_binding",
    finalTruthAuthority: false,
  }
}

export function startedConstitutionBindingDigest(input: StartedConstitutionBindingFacts): string {
  return createHash("sha256").update(canonicalStringify(canonicalStartedFacts(input)), "utf8").digest("hex")
}

export function startedConstitutionBindingEvidenceId(input: StartedConstitutionBindingFacts): string {
  return createHash("sha256").update(canonicalStringify({
    digest: startedConstitutionBindingDigest(input),
    boundAt: input.boundAt,
  }), "utf8").digest("hex")
}

export function createStartedConstitutionBindingEvidence(input: StartedConstitutionBindingFacts): StartedConstitutionBindingEvidence {
  const candidate: StartedConstitutionBindingEvidence = {
    version: STARTED_CONSTITUTION_BINDING_EVIDENCE_VERSION,
    evidenceId: startedConstitutionBindingEvidenceId(input),
    executionId: input.executionId,
    dispatchId: input.dispatchId,
    startedRecordId: input.startedRecordId,
    constitutionBindingRef: input.constitutionBindingRef,
    constitutionDigest: input.constitutionDigest,
    digest: startedConstitutionBindingDigest(input),
    boundAt: input.boundAt,
    nodeType: "started_constitution_binding",
    finalTruthAuthority: false,
  }
  return validateStartedConstitutionBindingEvidence(candidate)
}
const ALLOWED_EVIDENCE_KEYS = [
  "version", "evidenceId", "executionId", "dispatchId", "startedRecordId",
  "constitutionBindingRef", "constitutionDigest", "digest", "boundAt",
  "nodeType", "finalTruthAuthority",
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("started constitution binding evidence 校验失败: " + label, "store-corrupt")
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

function digest64(record: Record<string, unknown>, key: string, label: string): string {
  const value = nonEmptyString(record, key, label)
  if (!/^[0-9a-f]{64}$/.test(value)) fail(label + "." + key + " 非法")
  return value
}

export function validateStartedConstitutionBindingEvidence(value: unknown): StartedConstitutionBindingEvidence {
  if (!isPlainObject(value)) fail("evidence 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_EVIDENCE_KEYS, "evidence")
  if (record.version !== STARTED_CONSTITUTION_BINDING_EVIDENCE_VERSION) fail("evidence version 未知")
  digest64(record, "evidenceId", "evidence")
  nonEmptyString(record, "executionId", "evidence")
  nonEmptyString(record, "dispatchId", "evidence")
  nonEmptyString(record, "startedRecordId", "evidence")
  nonEmptyString(record, "constitutionBindingRef", "evidence")
  digest64(record, "constitutionDigest", "evidence")
  digest64(record, "digest", "evidence")
  const boundAt = nonEmptyString(record, "boundAt", "evidence")
  if (!isValidTimestamp(boundAt)) fail("evidence.boundAt 非法时间戳")
  if (record.nodeType !== "started_constitution_binding") fail("evidence.nodeType 非法")
  if (record.finalTruthAuthority !== false) fail("evidence.finalTruthAuthority 必须为 false")

  const evidence = record as unknown as StartedConstitutionBindingEvidence
  const facts: StartedConstitutionBindingFacts = {
    executionId: evidence.executionId,
    dispatchId: evidence.dispatchId,
    startedRecordId: evidence.startedRecordId,
    constitutionBindingRef: evidence.constitutionBindingRef,
    constitutionDigest: evidence.constitutionDigest,
    boundAt: evidence.boundAt,
  }
  if (evidence.digest !== startedConstitutionBindingDigest(facts)) fail("evidence.digest 与内容不一致(tamper)")
  if (evidence.evidenceId !== startedConstitutionBindingEvidenceId(facts)) fail("evidence.evidenceId 与内容不一致(tamper)")
  return evidence
}
function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class StartedConstitutionBindingEvidenceStore {
  constructor(private readonly root: string) {}

  private pathFor(evidenceId: string): string {
    return safeJoin(this.root, "started-constitution-bindings", evidenceId + ".json")
  }

  async append(evidence: StartedConstitutionBindingEvidence): Promise<StartedConstitutionBindingEvidence> {
    const validated = validateStartedConstitutionBindingEvidence(evidence)
    await atomicWriteJson(this.pathFor(validated.evidenceId), validated)
    return validated
  }

  async load(evidenceId: string): Promise<StartedConstitutionBindingEvidence | null> {
    const value = await readJsonFile<unknown>(this.pathFor(evidenceId))
    if (value === null) return null
    return validateStartedConstitutionBindingEvidence(value)
  }

  async listByExecutionId(executionId: string): Promise<StartedConstitutionBindingEvidence[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "started-constitution-bindings")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("started constitution binding evidence 目录读取失败", "store-io")
    }
    const matches: StartedConstitutionBindingEvidence[] = []
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue
      const evidence = await this.load(name.slice(0, -".json".length))
      if (evidence?.executionId === executionId) matches.push(evidence)
    }
    return matches
  }
}

export type StartedConstitutionValidationResult =
  | { ok: true; constitutionDigest?: string; constitutionVersion?: string }
  | {
      ok: false
      reason:
        | "record_not_started"
        | "binding_ref_missing"
        | "binding_ref_mismatch"
        | "validator_missing"
        | "binding_not_found"
        | "binding_invalid"
      detail: string
    }

function deny(
  reason: Extract<StartedConstitutionValidationResult, { ok: false }>["reason"],
  detail: string,
): StartedConstitutionValidationResult {
  return { ok: false, reason, detail }
}
/**
 * Fail-closed started-record gate. Before a started record is persisted (and
 * before any real provider invocation) it must satisfy:
 *   1. constitutionBindingRef exists (non-empty)
 *   2. the referenced constitution binding evidence exists (validator resolves)
 *   3. the referenced constitution digest matches its binding (validator recomputes)
 * required=false (legacy / non-governed paths) validates nothing and allows.
 */
export async function validateStartedConstitutionBinding(input: {
  record: { state: string; constitutionBindingRef?: string }
  required: boolean
  expectedRef?: string
  validateConstitutionBinding?: DispatchConstitutionValidator
}): Promise<StartedConstitutionValidationResult> {
  if (input.record.state !== "started") {
    return deny("record_not_started", "started record 校验只接受 state=started;当前 " + String(input.record.state))
  }
  if (!input.required) return { ok: true }
  const ref = input.record.constitutionBindingRef
  if (!ref || ref.trim() === "") {
    return deny("binding_ref_missing", "started record 缺少 constitutionBindingRef;fail closed")
  }
  if (input.expectedRef !== undefined && ref !== input.expectedRef) {
    return deny("binding_ref_mismatch", "started record constitutionBindingRef 与期望不一致;fail closed")
  }
  if (!input.validateConstitutionBinding) {
    return deny("validator_missing", "started 校验缺少 constitution validator;fail closed")
  }
  const result = await input.validateConstitutionBinding(ref)
  if (!result.ok) {
    return deny(result.reason, result.detail)
  }
  return {
    ok: true,
    constitutionDigest: result.constitutionDigest,
    constitutionVersion: result.constitutionVersion,
  }
}
