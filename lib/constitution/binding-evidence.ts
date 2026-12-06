/**
 * DCOS-CONSTITUTION-EXECUTION-BINDING-1
 * Append-only constitution_binding evidence store.
 * Deterministic id, finalTruthAuthority=false, strict allowlist validation.
 */
import { createHash } from "node:crypto"
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { canonicalStringify } from "@/lib/authority/canonical"
import { isValidTimestamp } from "@/lib/authority/validators"

const ALLOWED_KEYS = [
  "version", "evidenceId", "executionId", "grantId", "actor", "constitutionVersion",
  "constitutionDigest", "invariantProfile", "registryEvidenceRef", "digest", "boundAt", "nodeType", "finalTruthAuthority",
] as const

export type ConstitutionBindingEvidence = {
  version: 1
  evidenceId: string
  executionId: string
  grantId?: string
  actor: string
  constitutionVersion: string
  constitutionDigest: string
  invariantProfile: string[]
  /** Source Registry transition evidence; optional only for historical v1 records. */
  registryEvidenceRef?: string
  /** Semantic content fingerprint over the binding facts (tamper detection). */
  digest: string
  boundAt: string
  nodeType: "constitution_binding"
  finalTruthAuthority: false
}

/** Canonical binding facts that define evidence identity + content digest. */
export type ConstitutionBindingEvidenceFacts = Omit<
  ConstitutionBindingEvidence,
  "version" | "evidenceId" | "digest" | "nodeType" | "finalTruthAuthority"
>

function canonicalBindingFacts(input: ConstitutionBindingEvidenceFacts): Record<string, unknown> {
  return {
    version: 1,
    executionId: input.executionId,
    ...(input.grantId !== undefined ? { grantId: input.grantId } : {}),
    actor: input.actor,
    constitutionVersion: input.constitutionVersion,
    constitutionDigest: input.constitutionDigest,
    invariantProfile: [...input.invariantProfile].sort(),
    ...(input.registryEvidenceRef !== undefined ? { registryEvidenceRef: input.registryEvidenceRef } : {}),
    boundAt: input.boundAt,
    nodeType: "constitution_binding",
    finalTruthAuthority: false,
  }
}

/** Semantic content fingerprint (deterministic over the binding facts). */
export function constitutionBindingEvidenceDigest(input: ConstitutionBindingEvidenceFacts): string {
  return createHash("sha256").update(canonicalStringify(canonicalBindingFacts(input)), "utf8").digest("hex")
}

/** Deterministic event identity: content digest + boundAt. */
export function constitutionBindingEvidenceId(input: ConstitutionBindingEvidenceFacts): string {
  return createHash("sha256").update(canonicalStringify({
    digest: constitutionBindingEvidenceDigest(input),
    boundAt: input.boundAt,
  }), "utf8").digest("hex")
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("constitution binding evidence 校验失败: " + label, "store-corrupt")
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

export function validateConstitutionBindingEvidence(value: unknown): ConstitutionBindingEvidence {
  if (!isPlainObject(value)) fail("evidence 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_KEYS, "evidence")
  if (record.version !== 1) fail("evidence version 未知")
  nonEmptyString(record, "evidenceId", "evidence")
  nonEmptyString(record, "executionId", "evidence")
  optionalString(record, "grantId", "evidence")
  nonEmptyString(record, "actor", "evidence")
  nonEmptyString(record, "constitutionVersion", "evidence")
  const constitutionDigest = nonEmptyString(record, "constitutionDigest", "evidence")
  if (!/^[0-9a-f]{64}$/.test(constitutionDigest)) fail("evidence.constitutionDigest 非法")
  const profile = record["invariantProfile"]
  if (!Array.isArray(profile) || (profile as unknown[]).some((i) => typeof i !== "string")) fail("evidence.invariantProfile 非法")
  optionalString(record, "registryEvidenceRef", "evidence")
  const digest = nonEmptyString(record, "digest", "evidence")
  if (!/^[0-9a-f]{64}$/.test(digest)) fail("evidence.digest 非法")
  const boundAt = nonEmptyString(record, "boundAt", "evidence")
  if (!isValidTimestamp(boundAt)) fail("evidence.boundAt 非法时间戳")
  if (record.nodeType !== "constitution_binding") fail("evidence.nodeType 非法")
  if (record.finalTruthAuthority !== false) fail("evidence.finalTruthAuthority 必须为 false")
  const evidence = record as unknown as ConstitutionBindingEvidence
  const facts: ConstitutionBindingEvidenceFacts = {
    executionId: evidence.executionId,
    ...(evidence.grantId !== undefined ? { grantId: evidence.grantId } : {}),
    actor: evidence.actor,
    constitutionVersion: evidence.constitutionVersion,
    constitutionDigest: evidence.constitutionDigest,
    invariantProfile: evidence.invariantProfile,
    ...(evidence.registryEvidenceRef !== undefined ? { registryEvidenceRef: evidence.registryEvidenceRef } : {}),
    boundAt: evidence.boundAt,
  }
  if (evidence.digest !== constitutionBindingEvidenceDigest(facts)) fail("evidence.digest 与内容不一致(tamper)")
  if (evidence.evidenceId !== constitutionBindingEvidenceId(facts)) fail("evidence.evidenceId 与内容不一致(tamper)")
  return evidence
}

/**
 * DCOS-CONSTITUTION-DISPATCH-BINDING-1
 * Dispatch constitution binding evidence: links a dispatch record to the
 * execution constitution binding it must satisfy.
 */
export type DispatchConstitutionBindingEvidence = {
  version: 1
  evidenceId: string
  executionId: string
  dispatchId: string
  constitutionBindingRef: string
  constitutionDigest: string
  /** DCOS-DISPATCH-EVIDENCE-HARDENING-1:links the dispatch to the Registry activation evidence. */
  registryEvidenceRef?: string
  digest: string
  boundAt: string
  nodeType: "dispatch_constitution_binding"
  finalTruthAuthority: false
}

/** Semantic content digest over the linked facts. */
export function dispatchConstitutionBindingDigest(input: {
  executionId: string
  dispatchId: string
  constitutionBindingRef: string
  constitutionDigest: string
  registryEvidenceRef?: string
}): string {
  return createHash("sha256").update(JSON.stringify({
    executionId: input.executionId,
    dispatchId: input.dispatchId,
    constitutionBindingRef: input.constitutionBindingRef,
    constitutionDigest: input.constitutionDigest,
    ...(input.registryEvidenceRef !== undefined ? { registryEvidenceRef: input.registryEvidenceRef } : {}),
  }), "utf8").digest("hex")
}

export function validateDispatchConstitutionBindingEvidence(value: unknown): DispatchConstitutionBindingEvidence {
  if (!isPlainObject(value)) fail("evidence 必须是对象")
  const record = value
  rejectUnknownKeys(record, [
    "version", "evidenceId", "executionId", "dispatchId", "constitutionBindingRef",
    "constitutionDigest", "registryEvidenceRef", "digest", "boundAt", "nodeType", "finalTruthAuthority",
  ], "evidence")
  if (record.version !== 1) fail("evidence version 未知")
  nonEmptyString(record, "evidenceId", "evidence")
  nonEmptyString(record, "executionId", "evidence")
  nonEmptyString(record, "dispatchId", "evidence")
  nonEmptyString(record, "constitutionBindingRef", "evidence")
  optionalString(record, "registryEvidenceRef", "evidence")
  const digest = nonEmptyString(record, "constitutionDigest", "evidence")
  if (!/^[0-9a-f]{64}$/.test(digest)) fail("evidence.constitutionDigest 非法")
  nonEmptyString(record, "digest", "evidence")
  const boundAt = nonEmptyString(record, "boundAt", "evidence")
  if (!isValidTimestamp(boundAt)) fail("evidence.boundAt 非法时间戳")
  if (record.nodeType !== "dispatch_constitution_binding") fail("evidence.nodeType 非法")
  if (record.finalTruthAuthority !== false) fail("evidence.finalTruthAuthority 必须为 false")
  const evidence = record as unknown as DispatchConstitutionBindingEvidence
  const expectedDigest = dispatchConstitutionBindingDigest({
    executionId: evidence.executionId,
    dispatchId: evidence.dispatchId,
    constitutionBindingRef: evidence.constitutionBindingRef,
    constitutionDigest: evidence.constitutionDigest,
    ...(evidence.registryEvidenceRef !== undefined ? { registryEvidenceRef: evidence.registryEvidenceRef } : {}),
  })
  if (evidence.digest !== expectedDigest) fail("evidence.digest 与内容不一致(tamper)")
  return evidence
}

export class DispatchConstitutionBindingEvidenceStore {
  constructor(private readonly root: string) {}

  private pathFor(evidenceId: string): string {
    return safeJoin(this.root, "dispatch-constitution-bindings", evidenceId + ".json")
  }

  async append(evidence: DispatchConstitutionBindingEvidence): Promise<DispatchConstitutionBindingEvidence> {
    const validated = validateDispatchConstitutionBindingEvidence(evidence)
    await atomicWriteJson(this.pathFor(validated.evidenceId), validated)
    return validated
  }

  async load(evidenceId: string): Promise<DispatchConstitutionBindingEvidence | null> {
    const value = await readJsonFile<unknown>(this.pathFor(evidenceId))
    if (value === null) return null
    return validateDispatchConstitutionBindingEvidence(value)
  }

  async listByExecutionId(executionId: string): Promise<DispatchConstitutionBindingEvidence[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "dispatch-constitution-bindings")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("dispatch constitution binding evidence 目录读取失败", "store-io")
    }
    const matches: DispatchConstitutionBindingEvidence[] = []
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue
      const evidence = await this.load(name.slice(0, -".json".length))
      if (evidence?.executionId === executionId) matches.push(evidence)
    }
    return matches
  }
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class ConstitutionBindingEvidenceStore {
  constructor(private readonly root: string) {}

  private pathFor(evidenceId: string): string {
    return safeJoin(this.root, "constitution-bindings", evidenceId + ".json")
  }

  async append(evidence: ConstitutionBindingEvidence): Promise<ConstitutionBindingEvidence> {
    const validated = validateConstitutionBindingEvidence(evidence)
    await atomicWriteJson(this.pathFor(validated.evidenceId), validated)
    return validated
  }

  async load(evidenceId: string): Promise<ConstitutionBindingEvidence | null> {
    const value = await readJsonFile<unknown>(this.pathFor(evidenceId))
    if (value === null) return null
    return validateConstitutionBindingEvidence(value)
  }

  async listByExecutionId(executionId: string): Promise<ConstitutionBindingEvidence[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "constitution-bindings")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("constitution binding evidence 目录读取失败", "store-io")
    }
    const matches: ConstitutionBindingEvidence[] = []
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue
      const evidence = await this.load(name.slice(0, -".json".length))
      if (evidence?.executionId === executionId) matches.push(evidence)
    }
    return matches
  }
}
