/**
 * DCOS-CONSTITUTION-REGISTRY-1
 * Constitution Registry: version/digest as a governable, traceable object.
 *
 * - deterministic digest over (version + invariant profile), identical to the
 *   execution binding digest algorithm → registry digest cross-validates
 *   execution constitutionBinding digests.
 * - record content is immutable and append-once: a version's digest/profile/
 *   createdAt/supersedes can never be rewritten; a duplicate register with
 *   different content fails closed (VERSION_CONFLICT).
 * - lifecycle (ACTIVE → DEPRECATED/SUPERSEDED/REVOKED) lives in a separate
 *   current-status ledger; every governed transition appends
 *   ConstitutionRegistryEvidence (append-only, deterministic id,
 *   finalTruthAuthority=false). Nothing is modified silently.
 * - tamper detection: records/evidence recompute their digest on read.
 *
 * Read APIs: get / list / resolveLineage / checkBindingAllowed.
 * This module does NOT modify authority semantics, dispatch lifecycle,
 * runtime adapters, reconciliation, or Board.
 */
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { isValidTimestamp } from "@/lib/authority/validators"
import { constitutionDigestFor } from "./execution-binding"
import type { ConstitutionRegistryEvidence, ConstitutionRegistryEvidenceStore } from "./registry-evidence"
import { createConstitutionRegistryEvidence } from "./registry-evidence"

export type ConstitutionStatus = "ACTIVE" | "SUPERSEDED" | "DEPRECATED" | "REVOKED"

export interface ConstitutionRecord {
  version: string
  digest: string
  invariantProfile: string[]
  status: ConstitutionStatus
  createdAt: string
  supersedes?: string
}

/** Registry digest = execution binding digest algorithm (same digestVersion). */
export function constitutionRegistryDigestFor(input: {
  constitutionVersion: string
  invariantProfile: readonly string[]
}): string {
  return constitutionDigestFor({ constitutionVersion: input.constitutionVersion, invariantProfile: input.invariantProfile })
}

const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const MAX_VERSION_LENGTH = 64

function isValidVersion(version: string): boolean {
  return typeof version === "string" && version.length > 0 && version.length <= MAX_VERSION_LENGTH && VERSION_RE.test(version)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("constitution registry 校验失败: " + label, "store-corrupt")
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

function versionOf(record: Record<string, unknown>, key: string, label: string): string {
  const value = nonEmptyString(record, key, label)
  if (!isValidVersion(value)) fail(label + "." + key + " 非法版本标识")
  return value
}

function optionalVersionOf(record: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || !isValidVersion(value)) fail(label + "." + key + " 非法版本标识")
  return value
}

function statusOf(value: unknown, label: string): ConstitutionStatus {
  if (typeof value !== "string" || !["ACTIVE", "SUPERSEDED", "DEPRECATED", "REVOKED"].includes(value)) {
    fail(label + " 非法状态: " + String(value))
  }
  return value as ConstitutionStatus
}

function profileOf(record: Record<string, unknown>, key: string, label: string): string[] {
  const value = record[key]
  if (!Array.isArray(value) || value.length === 0 || (value as unknown[]).some((i) => typeof i !== "string" || (i as string).length === 0)) {
    fail(label + "." + key + " 必须是非空字符串数组")
  }
  return [...(value as string[])]
}

/** Allowed lifecycle transitions (fail closed on anything else). */
export function canTransitionConstitutionStatus(from: ConstitutionStatus | undefined, to: ConstitutionStatus): boolean {
  if (from === undefined) return to === "ACTIVE" || to === "DEPRECATED"
  switch (from) {
    case "ACTIVE": return to === "DEPRECATED" || to === "SUPERSEDED" || to === "REVOKED"
    case "DEPRECATED": return to === "SUPERSEDED" || to === "REVOKED"
    case "SUPERSEDED": return to === "REVOKED"
    case "REVOKED": return false
  }
}

// ---------------------------------------------------------------------------
// Persistent shapes
// ---------------------------------------------------------------------------

/** Immutable content: written once per version, never rewritten. */
type ImmutableConstitutionRecord = {
  version: string
  digest: string
  invariantProfile: string[]
  createdAt: string
  supersedes?: string
}

/** Current-status ledger: rewritten ONLY by governed transitions (each evidenced). */
type ConstitutionStatusLedger = {
  version: string
  status: ConstitutionStatus
  updatedAt: string
  updatedBy: string
}

const ALLOWED_IMMUTABLE_KEYS = ["version", "digest", "invariantProfile", "createdAt", "supersedes"] as const
const ALLOWED_STATUS_KEYS = ["version", "status", "updatedAt", "updatedBy"] as const

function validateImmutableRecord(value: unknown): ImmutableConstitutionRecord {
  if (!isPlainObject(value)) fail("record 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_IMMUTABLE_KEYS, "record")
  const version = versionOf(record, "version", "record")
  const digest = nonEmptyString(record, "digest", "record")
  if (!/^[0-9a-f]{64}$/.test(digest)) fail("record.digest 非法")
  const profile = profileOf(record, "invariantProfile", "record")
  const createdAt = nonEmptyString(record, "createdAt", "record")
  if (!isValidTimestamp(createdAt)) fail("record.createdAt 非法时间戳")
  const supersedes = optionalVersionOf(record, "supersedes", "record")
  const expectedDigest = constitutionRegistryDigestFor({ constitutionVersion: version, invariantProfile: profile })
  if (digest !== expectedDigest) fail("record.digest 与内容不一致(tamper)")
  return { version, digest, invariantProfile: profile, createdAt, ...(supersedes !== undefined ? { supersedes } : {}) }
}

function validateStatusLedger(value: unknown): ConstitutionStatusLedger {
  if (!isPlainObject(value)) fail("status ledger 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_STATUS_KEYS, "status ledger")
  const version = versionOf(record, "version", "status ledger")
  const status = statusOf(record["status"], "status ledger.status")
  const updatedAt = nonEmptyString(record, "updatedAt", "status ledger")
  if (!isValidTimestamp(updatedAt)) fail("status ledger.updatedAt 非法时间戳")
  const updatedBy = nonEmptyString(record, "updatedBy", "status ledger")
  return { version, status, updatedAt, updatedBy }
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export type RegisterConstitutionInput = {
  version: string
  invariantProfile: string[]
  /** Optional caller-provided digest; must equal the deterministic registry digest. */
  digest?: string
  /** Initial status (default ACTIVE). DEPRECATED allowed for direct retirement registrations. */
  status?: "ACTIVE" | "DEPRECATED"
  actor: string
  now?: Date
  evidenceRefs?: string[]
}

export type RegisterConstitutionResult =
  | { ok: true; record: ConstitutionRecord; evidence?: ConstitutionRegistryEvidence; replay: boolean }
  | { ok: false; code: "VERSION_CONFLICT" | "DIGEST_MISMATCH" | "INVALID_INPUT" | "DURABILITY_UNAVAILABLE"; detail: string }

export type SupersedeConstitutionInput = {
  supersededVersion: string
  successorVersion: string
  invariantProfile: string[]
  actor: string
  now?: Date
  evidenceRefs?: string[]
}

export type SupersedeConstitutionResult =
  | { ok: true; successor: ConstitutionRecord; predecessor: ConstitutionRecord; evidence: ConstitutionRegistryEvidence[] }
  | { ok: false; code: "INVALID_INPUT" | "NOT_FOUND" | "SUPERSEDED_TARGET_CONFLICT" | "VERSION_CONFLICT" | "DURABILITY_UNAVAILABLE"; detail: string }

export type TransitionConstitutionInput = {
  version: string
  actor: string
  now?: Date
  evidenceRefs?: string[]
}

export type TransitionConstitutionResult =
  | { ok: true; record: ConstitutionRecord; evidence?: ConstitutionRegistryEvidence; replay: boolean }
  | { ok: false; code: "NOT_FOUND" | "INVALID_TRANSITION" | "DURABILITY_UNAVAILABLE"; detail: string }

export type BindingAdmissionCheck =
  | { ok: true; record: ConstitutionRecord }
  | { ok: false; reason: "not_found" | "not_active"; status?: ConstitutionStatus; detail: string }

export type LineageResult =
  | { ok: true; lineage: ConstitutionRecord[] }
  | { ok: false; reason: "not_found" | "lineage_break" | "lineage_cycle"; detail: string }

export class ConstitutionRegistryStore {
  constructor(
    private readonly root: string,
    private readonly evidenceStore?: ConstitutionRegistryEvidenceStore,
  ) {}

  private recordPath(version: string): string {
    return safeJoin(this.root, "records", version + ".json")
  }

  private statusPath(version: string): string {
    return safeJoin(this.root, "status", version + ".json")
  }

  private async saveImmutable(record: ImmutableConstitutionRecord): Promise<void> {
    await atomicWriteJson(this.recordPath(record.version), record)
  }

  private async saveStatusLedger(entry: ConstitutionStatusLedger): Promise<void> {
    await atomicWriteJson(this.statusPath(entry.version), entry)
  }

  private async loadImmutable(version: string): Promise<ImmutableConstitutionRecord | null> {
    const value = await readJsonFile<unknown>(this.recordPath(version))
    if (value === null) return null
    return validateImmutableRecord(value)
  }

  private async loadStatusLedger(version: string): Promise<ConstitutionStatusLedger | null> {
    const value = await readJsonFile<unknown>(this.statusPath(version))
    if (value === null) return null
    return validateStatusLedger(value)
  }

  /** Merged read: immutable content + current status. Throws DurableStoreError on corruption. */
  async loadRecord(version: string): Promise<ConstitutionRecord | null> {
    const immutable = await this.loadImmutable(version)
    if (immutable === null) return null
    const ledger = await this.loadStatusLedger(version)
    if (ledger === null) throw new DurableStoreError("constitution registry: record " + version + " 存在但 status 缺失(partial write)", "store-corrupt")
    return {
      version: immutable.version,
      digest: immutable.digest,
      invariantProfile: immutable.invariantProfile,
      status: ledger.status,
      createdAt: immutable.createdAt,
      ...(immutable.supersedes !== undefined ? { supersedes: immutable.supersedes } : {}),
    }
  }

  async get(version: string): Promise<ConstitutionRecord | null> {
    return this.loadRecord(version)
  }

  async list(): Promise<ConstitutionRecord[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "records")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("constitution registry records 目录读取失败", "store-io")
    }
    const records: ConstitutionRecord[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const record = await this.loadRecord(name.slice(0, -".json".length))
      if (record) records.push(record)
    }
    records.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.version < b.version ? -1 : 1))
    return records
  }

  private async emitEvidence(input: {
    constitutionVersion: string
    /** The constitution version this event replaces (supersede successor only). */
    previousVersion?: string
    digest: string
    transition: { from?: ConstitutionStatus; to: ConstitutionStatus }
    actor: string
    evidenceRefs?: string[]
    now?: Date
  }): Promise<ConstitutionRegistryEvidence> {
    const at = (input.now ?? new Date()).toISOString()
    const evidence = createConstitutionRegistryEvidence({
      constitutionVersion: input.constitutionVersion,
      ...(input.previousVersion !== undefined ? { previousVersion: input.previousVersion } : {}),
      digest: input.digest,
      transition: input.transition,
      actor: input.actor,
      evidenceRefs: input.evidenceRefs,
      at,
    })
    if (this.evidenceStore) await this.evidenceStore.append(evidence)
    return evidence
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Register a new constitution version (append-once, immutable content). */
  async register(input: RegisterConstitutionInput): Promise<RegisterConstitutionResult> {
    const version = input.version
    if (!isValidVersion(version)) return { ok: false, code: "INVALID_INPUT", detail: "version 非法: " + String(version) }
    const profile = input.invariantProfile
    if (!Array.isArray(profile) || profile.length === 0 || profile.some((i) => typeof i !== "string" || i.length === 0)) {
      return { ok: false, code: "INVALID_INPUT", detail: "invariantProfile 必须是非空字符串数组" }
    }
    const status: ConstitutionStatus = input.status ?? "ACTIVE"
    if (status !== "ACTIVE" && status !== "DEPRECATED") {
      return { ok: false, code: "INVALID_INPUT", detail: "初始状态只能是 ACTIVE 或 DEPRECATED" }
    }
    const digest = constitutionRegistryDigestFor({ constitutionVersion: version, invariantProfile: profile })
    if (input.digest !== undefined && input.digest !== digest) {
      return { ok: false, code: "DIGEST_MISMATCH", detail: "提供的 digest 与 deterministic registry digest 不一致" }
    }

    const existing = await this.loadImmutable(version)
    if (existing) {
      const sameContent =
        existing.digest === digest
        && existing.invariantProfile.length === profile.length
        && existing.invariantProfile.every((v, i) => v === profile[i])
        && existing.supersedes === undefined
      if (!sameContent) {
        return { ok: false, code: "VERSION_CONFLICT", detail: "版本 " + version + " 已存在且内容不同;registry 记录不可变" }
      }
      const ledger = await this.loadStatusLedger(version)
      if (ledger === null) {
        return { ok: false, code: "DURABILITY_UNAVAILABLE", detail: "record 存在但 status 缺失(partial write);fail closed" }
      }
      const record: ConstitutionRecord = {
        version,
        digest,
        invariantProfile: [...profile],
        status: ledger.status,
        createdAt: existing.createdAt,
        ...(existing.supersedes !== undefined ? { supersedes: existing.supersedes } : {}),
      }
      if (ledger.status !== status) {
        return { ok: false, code: "VERSION_CONFLICT", detail: "版本 " + version + " 已存在且状态不同;状态变更请使用 deprecate/revoke/supersede" }
      }
      return { ok: true, record, replay: true }
    }

    const at = (input.now ?? new Date()).toISOString()
    try {
      await this.saveImmutable({ version, digest, invariantProfile: [...profile], createdAt: at })
      await this.saveStatusLedger({ version, status, updatedAt: at, updatedBy: input.actor })
      const evidence = await this.emitEvidence({
        constitutionVersion: version,
        digest,
        transition: { to: status },
        actor: input.actor,
        evidenceRefs: input.evidenceRefs,
        now: input.now,
      })
      return { ok: true, record: { version, digest, invariantProfile: [...profile], status, createdAt: at }, evidence, replay: false }
    } catch (error) {
      return { ok: false, code: "DURABILITY_UNAVAILABLE", detail: "registration 落盘失败(可能部分写入): " + String((error as Error).message) }
    }
  }

  /** Supersede v1 → v2: v2 registered ACTIVE (supersedes v1); v1 → SUPERSEDED. */
  async supersede(input: SupersedeConstitutionInput): Promise<SupersedeConstitutionResult> {
    const { supersededVersion, successorVersion, invariantProfile } = input
    if (!isValidVersion(supersededVersion) || !isValidVersion(successorVersion)) {
      return { ok: false, code: "INVALID_INPUT", detail: "version 非法" }
    }
    if (supersededVersion === successorVersion) {
      return { ok: false, code: "INVALID_INPUT", detail: "supersededVersion 与 successorVersion 不能相同" }
    }
    if (!Array.isArray(invariantProfile) || invariantProfile.length === 0 || invariantProfile.some((i) => typeof i !== "string" || i.length === 0)) {
      return { ok: false, code: "INVALID_INPUT", detail: "invariantProfile 必须是非空字符串数组" }
    }

    const predecessorImmutable = await this.loadImmutable(supersededVersion)
    if (predecessorImmutable === null) return { ok: false, code: "NOT_FOUND", detail: "被取代版本不存在: " + supersededVersion }
    const predecessorLedger = await this.loadStatusLedger(supersededVersion)
    if (predecessorLedger === null) {
      return { ok: false, code: "DURABILITY_UNAVAILABLE", detail: "被取代版本 status 缺失(partial write);fail closed" }
    }
    if (predecessorLedger.status !== "ACTIVE" && predecessorLedger.status !== "DEPRECATED") {
      return {
        ok: false,
        code: "SUPERSEDED_TARGET_CONFLICT",
        detail: "仅 ACTIVE/DEPRECATED 版本可被取代;当前状态 " + predecessorLedger.status,
      }
    }
    const successorImmutableExisting = await this.loadImmutable(successorVersion)
    if (successorImmutableExisting) {
      return { ok: false, code: "VERSION_CONFLICT", detail: "后继版本已存在: " + successorVersion }
    }

    const successorDigest = constitutionRegistryDigestFor({ constitutionVersion: successorVersion, invariantProfile })
    const at = (input.now ?? new Date()).toISOString()
    const successorImmutable: ImmutableConstitutionRecord = {
      version: successorVersion,
      digest: successorDigest,
      invariantProfile: [...invariantProfile],
      createdAt: at,
      supersedes: supersededVersion,
    }
    try {
      await this.saveImmutable(successorImmutable)
      await this.saveStatusLedger({ version: successorVersion, status: "ACTIVE", updatedAt: at, updatedBy: input.actor })
      await this.saveStatusLedger({ version: supersededVersion, status: "SUPERSEDED", updatedAt: at, updatedBy: input.actor })
    } catch (error) {
      // fail closed: a successor must not remain usable without a complete supersession
      try {
        await this.saveStatusLedger({ version: successorVersion, status: "REVOKED", updatedAt: at, updatedBy: "dcos-control-plane:rollback" })
      } catch { /* surface partial state */ }
      return { ok: false, code: "DURABILITY_UNAVAILABLE", detail: "supersede 落盘失败(可能部分写入): " + String((error as Error).message) }
    }

    let evidence: ConstitutionRegistryEvidence[]
    try {
      evidence = [
        await this.emitEvidence({
          constitutionVersion: successorVersion,
          previousVersion: supersededVersion,
          digest: successorDigest,
          transition: { to: "ACTIVE" },
          actor: input.actor,
          evidenceRefs: input.evidenceRefs,
          now: input.now,
        }),
        await this.emitEvidence({
          constitutionVersion: supersededVersion,
          digest: predecessorImmutable.digest,
          transition: { from: predecessorLedger.status, to: "SUPERSEDED" },
          actor: input.actor,
          evidenceRefs: input.evidenceRefs,
          now: input.now,
        }),
      ]
    } catch (error) {
      return {
        ok: false,
        code: "DURABILITY_UNAVAILABLE",
        detail: "supersede 状态已变更但证据落盘失败(fail closed,不报告成功): " + String((error as Error).message),
      }
    }

    return {
      ok: true,
      successor: { ...successorImmutable, status: "ACTIVE" },
      predecessor: { ...predecessorImmutable, status: "SUPERSEDED" },
      evidence,
    }
  }

  /** ACTIVE → DEPRECATED (soft retirement; not usable for new bindings). */
  async deprecate(input: TransitionConstitutionInput): Promise<TransitionConstitutionResult> {
    return this.transition(input, "DEPRECATED")
  }

  /** ACTIVE/DEPRECATED/SUPERSEDED → REVOKED (terminal; no new bindings). */
  async revoke(input: TransitionConstitutionInput): Promise<TransitionConstitutionResult> {
    return this.transition(input, "REVOKED")
  }

  private async transition(input: TransitionConstitutionInput, to: ConstitutionStatus): Promise<TransitionConstitutionResult> {
    if (!isValidVersion(input.version)) return { ok: false, code: "NOT_FOUND", detail: "version 非法: " + String(input.version) }
    const immutable = await this.loadImmutable(input.version)
    if (immutable === null) return { ok: false, code: "NOT_FOUND", detail: "版本不存在: " + input.version }
    const ledger = await this.loadStatusLedger(input.version)
    if (ledger === null) return { ok: false, code: "DURABILITY_UNAVAILABLE", detail: "status 缺失(partial write);fail closed" }
    if (ledger.status === to) {
      return { ok: true, record: { ...immutable, status: to }, replay: true }
    }
    if (!canTransitionConstitutionStatus(ledger.status, to)) {
      return { ok: false, code: "INVALID_TRANSITION", detail: "状态 " + ledger.status + " 不允许转为 " + to }
    }
    const at = (input.now ?? new Date()).toISOString()
    try {
      await this.saveStatusLedger({ version: input.version, status: to, updatedAt: at, updatedBy: input.actor })
      const evidence = await this.emitEvidence({
        constitutionVersion: input.version,
        digest: immutable.digest,
        transition: { from: ledger.status, to },
        actor: input.actor,
        evidenceRefs: input.evidenceRefs,
        now: input.now,
      })
      return { ok: true, record: { ...immutable, status: to }, evidence, replay: false }
    } catch (error) {
      return { ok: false, code: "DURABILITY_UNAVAILABLE", detail: "状态迁移落盘失败: " + String((error as Error).message) }
    }
  }

  // -------------------------------------------------------------------------
  // Rules
  // -------------------------------------------------------------------------

  /**
   * Binding admission rule: ONLY ACTIVE constitutions may be used for NEW
   * execution bindings. SUPERSEDED/DEPRECATED/REVOKED → deny (old executions
   * keep their references; they are read-side, not new bindings).
   */
  async checkBindingAllowed(version: string): Promise<BindingAdmissionCheck> {
    const record = await this.loadRecord(version)
    if (record === null) return { ok: false, reason: "not_found", detail: "constitution 版本不存在: " + version }
    if (record.status !== "ACTIVE") {
      return { ok: false, reason: "not_active", status: record.status, detail: "仅 ACTIVE constitution 可用于新 execution binding;当前状态 " + record.status }
    }
    return { ok: true, record }
  }

  /**
   * Resolve the persisted evidence that established the current ACTIVE record.
   * This is read-only and intentionally fails to resolve when the store was
   * constructed without an evidence store.
   */
  async resolveActiveEvidenceRef(version: string): Promise<string | null> {
    if (!this.evidenceStore) return null
    const immutable = await this.loadImmutable(version)
    const ledger = await this.loadStatusLedger(version)
    if (immutable === null || ledger === null || ledger.status !== "ACTIVE") return null
    const evidence = await this.evidenceStore.findActivation({
      constitutionVersion: immutable.version,
      ...(immutable.supersedes !== undefined ? { previousVersion: immutable.supersedes } : {}),
      digest: immutable.digest,
      actor: ledger.updatedBy,
      at: ledger.updatedAt,
    })
    return evidence?.evidenceId ?? null
  }

  /** Lineage query: successor → supersedes chain → oldest (supersedes 引用必须存在). */
  async resolveLineage(version: string): Promise<LineageResult> {
    if (!isValidVersion(version)) return { ok: false, reason: "not_found", detail: "version 非法: " + String(version) }
    const visited = new Set<string>()
    const lineage: ConstitutionRecord[] = []
    let current: string | undefined = version
    while (current !== undefined) {
      if (visited.has(current)) return { ok: false, reason: "lineage_cycle", detail: "supersedes 链出现环: " + current }
      visited.add(current)
      const record = await this.loadRecord(current)
      if (record === null) return { ok: false, reason: "lineage_break", detail: "supersedes 引用缺失: " + current }
      lineage.push(record)
      current = record.supersedes
    }
    return { ok: true, lineage }
  }
}
