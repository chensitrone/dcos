import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import { join } from "node:path"
import { canonicalStringify } from "@/lib/authority/canonical"
import { isValidTimestamp } from "@/lib/authority/validators"
import { atomicWriteJson, DurableStoreError, readJsonFile } from "@/lib/harness/callback/durable/atomic-write"

export const RUNTIME_VERIFICATION_EVIDENCE_VERSION = 1 as const
export const RUNTIME_VERIFICATION_STATUSES = ["VERIFIED", "FAILED"] as const

export type RuntimeVerificationStatus = (typeof RUNTIME_VERIFICATION_STATUSES)[number]

export type RuntimeVerificationEvidenceInput = {
  runtimeId: string
  runtimeVersion: string
  probeDigest: string
  policyDigest: string
  verifierId: string
  attestation: string
  verificationStatus: RuntimeVerificationStatus
  verifiedAt: string
}

export type RuntimeVerificationEvidence = RuntimeVerificationEvidenceInput & {
  version: 1
  verificationId: string
  evidenceType: "runtime_verification"
  finalTruthAuthority: false
}

const ALLOWED_KEYS = new Set([
  "version", "verificationId", "runtimeId", "runtimeVersion", "probeDigest", "policyDigest",
  "verifierId", "attestation", "verificationStatus", "verifiedAt", "evidenceType", "finalTruthAuthority",
])

function fail(detail: string): never {
  throw new DurableStoreError("runtime verification evidence validation failed: " + detail, "store-corrupt")
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== "string" || value.length === 0) fail(key + " must be a non-empty string")
  return value
}

function requireDigest(record: Record<string, unknown>, key: string): string {
  const value = requireString(record, key)
  if (!/^[0-9a-f]{64}$/.test(value)) fail(key + " must be a SHA-256 digest")
  return value
}

function facts(input: RuntimeVerificationEvidenceInput): Record<string, unknown> {
  return {
    version: RUNTIME_VERIFICATION_EVIDENCE_VERSION,
    runtimeId: input.runtimeId,
    runtimeVersion: input.runtimeVersion,
    probeDigest: input.probeDigest,
    policyDigest: input.policyDigest,
    verifierId: input.verifierId,
    attestation: input.attestation,
    verificationStatus: input.verificationStatus,
    verifiedAt: input.verifiedAt,
    evidenceType: "runtime_verification",
    finalTruthAuthority: false,
  }
}

export function runtimeVerificationEvidenceId(input: RuntimeVerificationEvidenceInput): string {
  return createHash("sha256").update(canonicalStringify(facts(input)), "utf8").digest("hex")
}

export function createRuntimeVerificationEvidence(input: RuntimeVerificationEvidenceInput): RuntimeVerificationEvidence {
  return validateRuntimeVerificationEvidence({ ...facts(input), verificationId: runtimeVerificationEvidenceId(input) })
}

export function validateRuntimeVerificationEvidence(value: unknown): RuntimeVerificationEvidence {
  if (!isPlainObject(value)) fail("evidence must be an object")
  for (const key of Object.keys(value)) if (!ALLOWED_KEYS.has(key)) fail("unknown field " + key)
  if (value.version !== RUNTIME_VERIFICATION_EVIDENCE_VERSION) fail("unsupported version")
  const verificationId = requireDigest(value, "verificationId")
  const runtimeId = requireString(value, "runtimeId")
  const runtimeVersion = requireString(value, "runtimeVersion")
  const probeDigest = requireDigest(value, "probeDigest")
  const policyDigest = requireDigest(value, "policyDigest")
  const verifierId = requireString(value, "verifierId")
  const attestation = requireString(value, "attestation")
  const verificationStatus = requireString(value, "verificationStatus") as RuntimeVerificationStatus
  if (!(RUNTIME_VERIFICATION_STATUSES as readonly string[]).includes(verificationStatus)) fail("invalid verificationStatus")
  const verifiedAt = requireString(value, "verifiedAt")
  if (!isValidTimestamp(verifiedAt)) fail("verifiedAt must be an ISO timestamp")
  if (value.evidenceType !== "runtime_verification") fail("invalid evidenceType")
  if (value.finalTruthAuthority !== false) fail("finalTruthAuthority must be false")
  const evidence: RuntimeVerificationEvidence = {
    version: 1,
    verificationId,
    runtimeId,
    runtimeVersion,
    probeDigest,
    policyDigest,
    verifierId,
    attestation,
    verificationStatus,
    verifiedAt,
    evidenceType: "runtime_verification",
    finalTruthAuthority: false,
  }
  if (runtimeVerificationEvidenceId(evidence) !== verificationId) fail("verificationId digest mismatch (tamper)")
  return evidence
}

function safeJoin(root: string, ...parts: string[]): string {
  const path = join(root, ...parts)
  if (!path.startsWith(root)) throw new DurableStoreError("runtime verification path escaped root", "store-io")
  return path
}

export class RuntimeVerificationEvidenceStore {
  constructor(private readonly root: string) {}

  private pathFor(verificationId: string): string {
    return safeJoin(this.root, "evidence", verificationId + ".json")
  }

  async append(evidence: RuntimeVerificationEvidence): Promise<RuntimeVerificationEvidence> {
    const validated = validateRuntimeVerificationEvidence(evidence)
    const existing = await this.load(validated.verificationId)
    if (existing) {
      if (canonicalStringify(existing) !== canonicalStringify(validated)) fail("append-only conflict")
      return existing
    }
    await atomicWriteJson(this.pathFor(validated.verificationId), validated)
    return validated
  }

  async load(verificationId: string): Promise<RuntimeVerificationEvidence | null> {
    const value = await readJsonFile<unknown>(this.pathFor(verificationId))
    return value === null ? null : validateRuntimeVerificationEvidence(value)
  }

  async listByRuntimeId(runtimeId: string): Promise<RuntimeVerificationEvidence[]> {
    const directory = safeJoin(this.root, "evidence")
    let names: string[]
    try {
      names = await fs.readdir(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("runtime verification evidence directory read failed", "store-io")
    }
    const records: RuntimeVerificationEvidence[] = []
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue
      const record = await this.load(name.slice(0, -".json".length))
      if (record?.runtimeId === runtimeId) records.push(record)
    }
    return records.sort((a, b) => a.verificationId.localeCompare(b.verificationId))
  }
}
