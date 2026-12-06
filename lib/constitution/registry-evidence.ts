/**
 * DCOS-CONSTITUTION-REGISTRY-1
 * Constitution Registry transition evidence.
 * - deterministic evidenceId = content digest (tamper detection on read)
 * - append-only (one file per id, atomicWriteJson), fail-closed validation
 * - finalTruthAuthority=false: evidence explains a governed transition,
 *   it never proves truth
 *
 * Field naming follows the DCOS evidence convention: `version` is the
 * evidence schema version (1); the constitution version is carried in
 * `constitutionVersion` (the ticket's "Evidence 包含 version" maps here).
 */
import { createHash } from "node:crypto"
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { canonicalStringify } from "@/lib/authority/canonical"
import { isValidTimestamp } from "@/lib/authority/validators"
import type { ConstitutionStatus } from "./registry"

export const CONSTITUTION_REGISTRY_EVIDENCE_VERSION = 1 as const

export type ConstitutionRegistryTransition = {
  from?: ConstitutionStatus
  to: ConstitutionStatus
}

export type ConstitutionRegistryEvidenceInput = {
  constitutionVersion: string
  /** The constitution version this event replaces (supersede successor only). */
  previousVersion?: string
  digest: string
  transition: ConstitutionRegistryTransition
  actor: string
  evidenceRefs?: string[]
  at: string
}

export type ConstitutionRegistryEvidence = {
  version: 1
  evidenceId: string
  constitutionVersion: string
  /** The constitution version this event replaces (supersede successor only). */
  previousVersion?: string
  digest: string
  transition: ConstitutionRegistryTransition
  actor: string
  evidenceRefs: string[]
  at: string
  nodeType: "constitution_registry"
  finalTruthAuthority: false
}

const ALLOWED_EVIDENCE_KEYS = [
  "version", "evidenceId", "constitutionVersion", "previousVersion", "digest", "transition",
  "actor", "evidenceRefs", "at", "nodeType", "finalTruthAuthority",
] as const

const VALID_STATUSES: readonly ConstitutionStatus[] = ["ACTIVE", "SUPERSEDED", "DEPRECATED", "REVOKED"]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("constitution registry evidence 校验失败: " + label, "store-corrupt")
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

function statusOf(value: unknown, label: string): ConstitutionStatus {
  if (typeof value !== "string" || !(VALID_STATUSES as readonly string[]).includes(value)) {
    fail(label + " 非法状态: " + String(value))
  }
  return value as ConstitutionStatus
}

/** Deterministic event identity: content digest (version+digest+transition+actor+refs+at). */
export function constitutionRegistryEvidenceId(input: ConstitutionRegistryEvidenceInput): string {
  return createHash("sha256").update(canonicalStringify({
    constitutionVersion: input.constitutionVersion,
    ...(input.previousVersion !== undefined ? { previousVersion: input.previousVersion } : {}),
    digest: input.digest,
    transition: {
      ...(input.transition.from !== undefined ? { from: input.transition.from } : {}),
      to: input.transition.to,
    },
    actor: input.actor,
    evidenceRefs: [...(input.evidenceRefs ?? [])].sort(),
    at: input.at,
  }), "utf8").digest("hex")
}

export function createConstitutionRegistryEvidence(input: ConstitutionRegistryEvidenceInput): ConstitutionRegistryEvidence {
  return {
    version: CONSTITUTION_REGISTRY_EVIDENCE_VERSION,
    evidenceId: constitutionRegistryEvidenceId(input),
    constitutionVersion: input.constitutionVersion,
    ...(input.previousVersion !== undefined ? { previousVersion: input.previousVersion } : {}),
    digest: input.digest,
    transition: { ...(input.transition.from !== undefined ? { from: input.transition.from } : {}), to: input.transition.to },
    actor: input.actor,
    evidenceRefs: [...(input.evidenceRefs ?? [])].sort(),
    at: input.at,
    nodeType: "constitution_registry",
    finalTruthAuthority: false,
  }
}

export function validateConstitutionRegistryEvidence(value: unknown): ConstitutionRegistryEvidence {
  if (!isPlainObject(value)) fail("evidence 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_EVIDENCE_KEYS, "evidence")
  if (record.version !== CONSTITUTION_REGISTRY_EVIDENCE_VERSION) fail("evidence version 未知")
  nonEmptyString(record, "evidenceId", "evidence")
  const constitutionVersion = nonEmptyString(record, "constitutionVersion", "evidence")
  const previousVersionValue = record["previousVersion"]
  if (previousVersionValue !== undefined && (typeof previousVersionValue !== "string" || previousVersionValue.length === 0)) {
    fail("evidence.previousVersion 必须是非空字符串")
  }
  const previousVersion = previousVersionValue as string | undefined
  const digest = nonEmptyString(record, "digest", "evidence")
  if (!/^[0-9a-f]{64}$/.test(digest)) fail("evidence.digest 非法")
  const transition = record["transition"]
  if (!isPlainObject(transition)) fail("evidence.transition 非法")
  const t = transition as Record<string, unknown>
  if (t.from !== undefined) statusOf(t.from, "evidence.transition.from")
  const to = statusOf(t.to, "evidence.transition.to")
  if (t.from === to) fail("evidence.transition 必须改变状态")
  const actor = nonEmptyString(record, "actor", "evidence")
  const refs = record["evidenceRefs"]
  if (!Array.isArray(refs) || (refs as unknown[]).some((i) => typeof i !== "string")) fail("evidence.evidenceRefs 必须是字符串数组")
  const at = nonEmptyString(record, "at", "evidence")
  if (!isValidTimestamp(at)) fail("evidence.at 非法时间戳")
  if (record.nodeType !== "constitution_registry") fail("evidence.nodeType 非法")
  if (record.finalTruthAuthority !== false) fail("evidence.finalTruthAuthority 必须为 false")
  const evidence: ConstitutionRegistryEvidence = {
    version: 1,
    evidenceId: record.evidenceId as string,
    constitutionVersion,
    ...(previousVersion !== undefined ? { previousVersion } : {}),
    digest,
    transition: { ...(t.from !== undefined ? { from: t.from as ConstitutionStatus } : {}), to },
    actor,
    evidenceRefs: refs as string[],
    at,
    nodeType: "constitution_registry",
    finalTruthAuthority: false,
  }
  const expectedId = constitutionRegistryEvidenceId(evidence)
  if (evidence.evidenceId !== expectedId) fail("evidence.evidenceId 与内容不一致(tamper)")
  return evidence
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class ConstitutionRegistryEvidenceStore {
  constructor(private readonly root: string) {}

  private pathFor(evidenceId: string): string {
    return safeJoin(this.root, "evidence", evidenceId + ".json")
  }

  async append(evidence: ConstitutionRegistryEvidence): Promise<ConstitutionRegistryEvidence> {
    const validated = validateConstitutionRegistryEvidence(evidence)
    await atomicWriteJson(this.pathFor(validated.evidenceId), validated)
    return validated
  }

  async load(evidenceId: string): Promise<ConstitutionRegistryEvidence | null> {
    const value = await readJsonFile<unknown>(this.pathFor(evidenceId))
    if (value === null) return null
    return validateConstitutionRegistryEvidence(value)
  }

  /** Read-only lookup for the evidence that made a Constitution ACTIVE. */
  async findActivation(input: {
    constitutionVersion: string
    previousVersion?: string
    digest: string
    actor: string
    at: string
  }): Promise<ConstitutionRegistryEvidence | null> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "evidence")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw new DurableStoreError("constitution registry evidence 目录读取失败", "store-io")
    }
    const matches: ConstitutionRegistryEvidence[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const evidence = await this.load(name.slice(0, -".json".length))
      if (
        evidence
        && evidence.constitutionVersion === input.constitutionVersion
        && evidence.previousVersion === input.previousVersion
        && evidence.digest === input.digest
        && evidence.actor === input.actor
        && evidence.at === input.at
        && evidence.transition.from === undefined
        && evidence.transition.to === "ACTIVE"
      ) {
        matches.push(evidence)
      }
    }
    if (matches.length > 1) {
      throw new DurableStoreError("constitution ACTIVE evidence 不唯一", "store-corrupt")
    }
    return matches[0] ?? null
  }
}
