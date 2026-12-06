import "server-only"

import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

import { DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import {
  OPERATIONAL_DECISION_LEDGER_VERSION,
  OPERATIONAL_DECISION_POLICY_VERSION,
  type AppendOperationalDecisionResult,
  type OperationalDecisionActorRole,
  type OperationalDecisionInput,
  type OperationalDecisionRecord,
  type OperationalDecisionType,
} from "@/lib/decision-ledger/types"

const ID = /^[A-Za-z0-9._:@/-]{1,240}$/
const RECORD_FILE = /^(\d{9})-(odl-[a-f0-9]{24})\.json$/
const DECISION_TYPES = new Set<OperationalDecisionType>(["phase_gate", "ticket_acceptance", "operational_policy", "trigger_governance", "other"])
const ACTOR_ROLES = new Set<OperationalDecisionActorRole>(["human", "reviewer", "coordinator", "operator", "system"])
const MAX_TEXT = 8_000
const MAX_REFS = 64

type Env = Record<string, string | undefined>

type StoredSemantic = OperationalDecisionInput

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`
}

function fail(message: string, code = "decision-ledger-corrupt"): never {
  throw new DurableStoreError(message, code)
}

function bounded(value: unknown, label: string, max = 240): string {
  if (typeof value !== "string") fail(`${label} must be a string`, "decision-ledger-invalid")
  const text = value.trim()
  if (!text || text.length > max) fail(`${label} is invalid`, "decision-ledger-invalid")
  return text
}

function optionalId(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  const text = bounded(value, label)
  if (!ID.test(text)) fail(`${label} contains unsupported characters`, "decision-ledger-invalid")
  return text
}

function requiredId(value: unknown, label: string): string {
  const text = bounded(value, label)
  if (!ID.test(text)) fail(`${label} contains unsupported characters`, "decision-ledger-invalid")
  return text
}

function iso(value: unknown, label: string): string {
  const text = bounded(value, label, 80)
  if (!Number.isFinite(Date.parse(text))) fail(`${label} must be an ISO-compatible timestamp`, "decision-ledger-invalid")
  return text
}

function evidenceRefs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_REFS) {
    fail("evidenceRefs must contain 1-64 refs", "decision-ledger-invalid")
  }
  const normalized = [...new Set(value.map((item, index) => bounded(item, `evidenceRefs[${index}]`, 500)))].sort()
  if (normalized.length < 1) fail("evidenceRefs cannot be empty", "decision-ledger-invalid")
  return normalized
}

export function normalizeOperationalDecisionInput(value: unknown): OperationalDecisionInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("decision input must be an object", "decision-ledger-invalid")
  const record = value as Record<string, unknown>
  const allowed = new Set(["decisionType", "actorRole", "actorId", "ticketId", "snapshotId", "verdictId", "evidenceRefs", "decision", "scope", "effectiveAt", "supersedes", "idempotencyKey"])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) fail(`decision input contains unauthorized field: ${key}`, "decision-ledger-invalid")
  }
  const decisionType = bounded(record.decisionType, "decisionType") as OperationalDecisionType
  if (!DECISION_TYPES.has(decisionType)) fail("decisionType is unsupported", "decision-ledger-invalid")
  const actorRole = bounded(record.actorRole, "actorRole") as OperationalDecisionActorRole
  if (!ACTOR_ROLES.has(actorRole)) fail("actorRole is unsupported", "decision-ledger-invalid")
  return {
    decisionType,
    actorRole,
    actorId: requiredId(record.actorId, "actorId"),
    ...(record.ticketId !== undefined ? { ticketId: optionalId(record.ticketId, "ticketId") } : {}),
    ...(record.snapshotId !== undefined ? { snapshotId: optionalId(record.snapshotId, "snapshotId") } : {}),
    ...(record.verdictId !== undefined ? { verdictId: optionalId(record.verdictId, "verdictId") } : {}),
    evidenceRefs: evidenceRefs(record.evidenceRefs),
    decision: bounded(record.decision, "decision", MAX_TEXT),
    scope: bounded(record.scope, "scope", 1_000),
    effectiveAt: iso(record.effectiveAt, "effectiveAt"),
    ...(record.supersedes !== undefined ? { supersedes: optionalId(record.supersedes, "supersedes") } : {}),
    idempotencyKey: requiredId(record.idempotencyKey, "idempotencyKey"),
  }
}

function semantic(record: OperationalDecisionInput): StoredSemantic {
  return {
    decisionType: record.decisionType,
    actorRole: record.actorRole,
    actorId: record.actorId,
    ...(record.ticketId ? { ticketId: record.ticketId } : {}),
    ...(record.snapshotId ? { snapshotId: record.snapshotId } : {}),
    ...(record.verdictId ? { verdictId: record.verdictId } : {}),
    evidenceRefs: record.evidenceRefs,
    decision: record.decision,
    scope: record.scope,
    effectiveAt: record.effectiveAt,
    ...(record.supersedes ? { supersedes: record.supersedes } : {}),
    idempotencyKey: record.idempotencyKey,
  }
}

export function operationalDecisionEvidenceDigest(refs: string[]): string {
  return sha256(canonical([...refs].sort()))
}

export function operationalDecisionSemanticDigest(input: OperationalDecisionInput): string {
  return sha256(canonical(semantic(input)))
}

export function operationalDecisionRecordDigest(record: Omit<OperationalDecisionRecord, "recordDigest">): string {
  return sha256(canonical(record))
}

function resolveRuntimeRoot(env: Env): string {
  const explicit = env.DCOS_RUNTIME_DIR?.trim()
  if (explicit) return path.resolve(explicit)
  if (process.platform === "win32") {
    const local = env.LOCALAPPDATA?.trim() || path.join(homedir(), "AppData", "Local")
    return path.resolve(local, "digital-court-os")
  }
  const home = env.HOME?.trim() || homedir()
  return path.resolve(home, ".local", "state", "digital-court-os")
}

export function resolveOperationalDecisionLedgerRoot(env: Env = process.env): string {
  return path.join(resolveRuntimeRoot(env), "decision-ledger")
}

async function assertDirectoryNotLink(dir: string, allowMissing: boolean): Promise<boolean> {
  try {
    const stat = await fs.lstat(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`unsafe decision ledger directory: ${dir}`, "decision-ledger-unsafe-path")
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && allowMissing) return false
    throw error
  }
}

async function assertFileNotLink(file: string): Promise<void> {
  const stat = await fs.lstat(file)
  if (stat.isSymbolicLink() || !stat.isFile()) fail(`unsafe decision ledger record: ${file}`, "decision-ledger-unsafe-path")
}

function validateRecordShape(value: unknown): OperationalDecisionRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("decision ledger record must be an object")
  const record = value as Record<string, unknown>
  const allowed = new Set(["version", "seq", "decisionId", "decisionType", "actorRole", "actorId", "actorIdentityAuthority", "ticketId", "snapshotId", "verdictId", "evidenceRefs", "evidenceDigest", "evidenceDigestScope", "decision", "scope", "effectiveAt", "policyVersion", "supersedes", "idempotencyKey", "semanticDigest", "previousDigest", "recordDigest", "authority", "finalTruthAuthority"])
  for (const key of Object.keys(record)) if (!allowed.has(key)) fail(`decision ledger record contains unauthorized field: ${key}`)
  if (record.version !== OPERATIONAL_DECISION_LEDGER_VERSION) fail("unknown decision ledger version")
  if (typeof record.seq !== "number" || !Number.isInteger(record.seq) || record.seq < 1) fail("invalid decision ledger seq")
  requiredId(record.decisionId, "decisionId")
  normalizeOperationalDecisionInput({
    decisionType: record.decisionType,
    actorRole: record.actorRole,
    actorId: record.actorId,
    ...(record.ticketId !== undefined ? { ticketId: record.ticketId } : {}),
    ...(record.snapshotId !== undefined ? { snapshotId: record.snapshotId } : {}),
    ...(record.verdictId !== undefined ? { verdictId: record.verdictId } : {}),
    evidenceRefs: record.evidenceRefs,
    decision: record.decision,
    scope: record.scope,
    effectiveAt: record.effectiveAt,
    ...(record.supersedes !== undefined ? { supersedes: record.supersedes } : {}),
    idempotencyKey: record.idempotencyKey,
  })
  if (record.actorIdentityAuthority !== "asserted_by_authenticated_writer") fail("decision ledger actor identity overclaim detected")
  if (record.evidenceDigestScope !== "reference_set_only") fail("decision ledger evidence digest scope overclaim detected")
  if (record.policyVersion !== OPERATIONAL_DECISION_POLICY_VERSION) fail("unknown decision ledger policy version")
  if (record.authority !== "operational_decision_only") fail("decision ledger authority escalation detected")
  if (record.finalTruthAuthority !== false) fail("decision ledger cannot claim final truth authority")
  for (const key of ["evidenceDigest", "semanticDigest", "recordDigest"] as const) {
    if (typeof record[key] !== "string" || !/^[a-f0-9]{64}$/.test(record[key] as string)) fail(`invalid ${key}`)
  }
  if (!(record.previousDigest === null || (typeof record.previousDigest === "string" && /^[a-f0-9]{64}$/.test(record.previousDigest)))) fail("invalid previousDigest")
  return record as unknown as OperationalDecisionRecord
}

async function readRecord(file: string): Promise<OperationalDecisionRecord> {
  await assertFileNotLink(file)
  let value: unknown
  try {
    value = JSON.parse(await fs.readFile(file, "utf8"))
  } catch (error) {
    fail(`decision ledger record unreadable: ${(error as Error).message}`)
  }
  return validateRecordShape(value)
}

export class OperationalDecisionLedgerStore {
  private readonly root: string
  private readonly recordsDir: string
  private readonly lockPath: string

  constructor(root = resolveOperationalDecisionLedgerRoot()) {
    this.root = path.resolve(root)
    this.recordsDir = path.join(this.root, "records")
    this.lockPath = path.join(this.root, ".append.lock")
  }

  async list(): Promise<OperationalDecisionRecord[]> {
    const rootExists = await assertDirectoryNotLink(this.root, true)
    if (!rootExists) return []
    const recordsExists = await assertDirectoryNotLink(this.recordsDir, true)
    if (!recordsExists) return []
    const names = (await fs.readdir(this.recordsDir)).filter((name) => name.endsWith(".json")).sort()
    const records: OperationalDecisionRecord[] = []
    let previousDigest: string | null = null
    for (let index = 0; index < names.length; index += 1) {
      const name = names[index]
      const match = RECORD_FILE.exec(name)
      if (!match) fail(`unexpected decision ledger record filename: ${name}`)
      const record = await readRecord(path.join(this.recordsDir, name))
      if (record.seq !== index + 1 || Number(match[1]) !== record.seq || match[2] !== record.decisionId) fail("decision ledger sequence/filename mismatch")
      if (record.previousDigest !== previousDigest) fail("decision ledger digest chain broken")
      const { recordDigest, ...withoutDigest } = record
      if (operationalDecisionRecordDigest(withoutDigest) !== recordDigest) fail("decision ledger record digest mismatch")
      if (operationalDecisionEvidenceDigest(record.evidenceRefs) !== record.evidenceDigest) fail("decision ledger evidence digest mismatch")
      const normalized = normalizeOperationalDecisionInput({
        decisionType: record.decisionType,
        actorRole: record.actorRole,
        actorId: record.actorId,
        ...(record.ticketId ? { ticketId: record.ticketId } : {}),
        ...(record.snapshotId ? { snapshotId: record.snapshotId } : {}),
        ...(record.verdictId ? { verdictId: record.verdictId } : {}),
        evidenceRefs: record.evidenceRefs,
        decision: record.decision,
        scope: record.scope,
        effectiveAt: record.effectiveAt,
        ...(record.supersedes ? { supersedes: record.supersedes } : {}),
        idempotencyKey: record.idempotencyKey,
      })
      if (operationalDecisionSemanticDigest(normalized) !== record.semanticDigest) fail("decision ledger semantic digest mismatch")
      records.push(record)
      previousDigest = record.recordDigest
    }
    return records
  }

  private async withAppendLock<T>(fn: () => Promise<T>): Promise<T> {
    await fs.mkdir(this.root, { recursive: true })
    await assertDirectoryNotLink(this.root, false)
    await fs.mkdir(this.recordsDir, { recursive: true })
    await assertDirectoryNotLink(this.recordsDir, false)
    let handle: fs.FileHandle | null = null
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        handle = await fs.open(this.lockPath, "wx")
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    if (!handle) fail("decision ledger append lock timeout", "decision-ledger-lock-timeout")
    try {
      return await fn()
    } finally {
      await handle.close().catch(() => undefined)
      await fs.unlink(this.lockPath).catch(() => undefined)
    }
  }

  async append(rawInput: unknown): Promise<AppendOperationalDecisionResult> {
    const input = normalizeOperationalDecisionInput(rawInput)
    const semanticDigest = operationalDecisionSemanticDigest(input)
    return this.withAppendLock(async () => {
      const records = await this.list()
      const byKey = records.find((record) => record.idempotencyKey === input.idempotencyKey)
      if (byKey) {
        if (byKey.semanticDigest !== semanticDigest) fail("idempotency key conflict", "decision-ledger-idempotency-conflict")
        return { record: byKey, reused: true }
      }
      if (input.supersedes && !records.some((record) => record.decisionId === input.supersedes)) {
        fail("supersedes target does not exist", "decision-ledger-invalid")
      }
      const seq = records.length + 1
      const decisionId = `odl-${sha256(input.idempotencyKey).slice(0, 24)}`
      if (records.some((record) => record.decisionId === decisionId)) fail("decisionId collision", "decision-ledger-idempotency-conflict")
      const previousDigest = records.at(-1)?.recordDigest ?? null
      const withoutDigest = {
        version: OPERATIONAL_DECISION_LEDGER_VERSION,
        seq,
        decisionId,
        ...input,
        actorIdentityAuthority: "asserted_by_authenticated_writer" as const,
        evidenceDigest: operationalDecisionEvidenceDigest(input.evidenceRefs),
        evidenceDigestScope: "reference_set_only" as const,
        policyVersion: OPERATIONAL_DECISION_POLICY_VERSION,
        semanticDigest,
        previousDigest,
        authority: "operational_decision_only" as const,
        finalTruthAuthority: false as const,
      }
      const record: OperationalDecisionRecord = {
        ...withoutDigest,
        recordDigest: operationalDecisionRecordDigest(withoutDigest),
      }
      const file = path.join(this.recordsDir, `${String(seq).padStart(9, "0")}-${decisionId}.json`)
      try {
        await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("append-only record collision", "decision-ledger-append-conflict")
        throw error
      }
      return { record, reused: false }
    })
  }
}
