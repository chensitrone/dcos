/**
 * DCOS-AUTHORITY-EXECUTION-BINDING-PHASE-A-1
 * Minimal authority-decision evidence store.
 *
 * One file per evidence record, keyed by a content-derived evidenceId
 * (SHA-256 over canonical stable facts). Writes are idempotent (same facts →
 * same id → same content) and atomic (atomicWriteJson temp+rename); there is
 * no read-modify-write race. Unknown fields / corrupt content fail closed.
 */
import { createHash } from "node:crypto"
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { canonicalStringify } from "@/lib/authority/canonical"
import { isValidTimestamp } from "@/lib/authority/validators"
import { AUTHORITY_DECISION_EVIDENCE_VERSION, type AuthorityDecisionEvidence } from "./types"

const ALLOWED_EVIDENCE_KEYS = [
  "version", "evidenceId", "outcome", "code", "detail",
  "grantId", "authorityDigest", "executionId", "principalId", "actorId",
  "repositoryId", "worktreeId", "at",
] as const

const OUTCOMES: ReadonlySet<string> = new Set(["AUTHORIZED", "DENIED"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("authority decision evidence 校验失败: " + label, "store-corrupt")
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

/** Content-derived evidence id over the stable decision facts. */
export function authorityDecisionEvidenceId(input: {
  outcome: AuthorityDecisionEvidence["outcome"]
  code?: string
  grantId: string
  authorityDigest: string
  executionId: string
  principalId: string
  actorId: string
  repositoryId: string
  worktreeId: string
  at: string
}): string {
  return createHash("sha256")
    .update(canonicalStringify({
      outcome: input.outcome,
      ...(input.code !== undefined ? { code: input.code } : {}),
      grantId: input.grantId,
      authorityDigest: input.authorityDigest,
      executionId: input.executionId,
      principalId: input.principalId,
      actorId: input.actorId,
      repositoryId: input.repositoryId,
      worktreeId: input.worktreeId,
      at: input.at,
    }), "utf8")
    .digest("hex")
}

export function validateAuthorityDecisionEvidence(value: unknown): AuthorityDecisionEvidence {
  if (!isPlainObject(value)) fail("evidence 必须是对象")
  const record = value
  rejectUnknownKeys(record, ALLOWED_EVIDENCE_KEYS, "evidence")
  if (record.version !== AUTHORITY_DECISION_EVIDENCE_VERSION) fail("evidence version 未知")
  nonEmptyString(record, "evidenceId", "evidence")
  const outcome = nonEmptyString(record, "outcome", "evidence")
  if (!OUTCOMES.has(outcome)) fail("evidence.outcome 非法: " + outcome)
  optionalString(record, "code", "evidence")
  optionalString(record, "detail", "evidence")
  // grantId/executionId are always known at admission; digest/identity fields may
  // be unknown for early DENIED (e.g. GRANT_NOT_FOUND) and are recorded as-is.
  for (const key of ["grantId", "executionId"]) {
    nonEmptyString(record, key, "evidence")
  }
  for (const key of ["authorityDigest", "principalId", "actorId", "repositoryId", "worktreeId"]) {
    optionalString(record, key, "evidence")
  }
  const at = nonEmptyString(record, "at", "evidence")
  if (!isValidTimestamp(at)) fail("evidence.at 非法时间戳")
  const evidence = record as unknown as AuthorityDecisionEvidence
  if (evidence.evidenceId !== authorityDecisionEvidenceId(evidence)) {
    fail("evidence.evidenceId 与内容不一致")
  }
  return evidence
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class AuthorityDecisionEvidenceStore {
  constructor(private readonly root: string) {}

  private pathFor(evidenceId: string): string {
    return safeJoin(this.root, "decisions", evidenceId + ".json")
  }

  /** Idempotent append: same facts → same evidenceId → same file content. */
  async append(input: Omit<AuthorityDecisionEvidence, "evidenceId">): Promise<AuthorityDecisionEvidence> {
    const evidenceId = authorityDecisionEvidenceId({
      outcome: input.outcome,
      ...(input.code !== undefined ? { code: input.code } : {}),
      grantId: input.grantId,
      authorityDigest: input.authorityDigest,
      executionId: input.executionId,
      principalId: input.principalId,
      actorId: input.actorId,
      repositoryId: input.repositoryId,
      worktreeId: input.worktreeId,
      at: input.at,
    })
    const record: AuthorityDecisionEvidence = { ...input, evidenceId }
    const validated = validateAuthorityDecisionEvidence(record)
    await atomicWriteJson(this.pathFor(evidenceId), validated)
    return validated
  }

  async load(evidenceId: string): Promise<AuthorityDecisionEvidence | null> {
    const value = await readJsonFile<unknown>(this.pathFor(evidenceId))
    if (value === null) return null
    return validateAuthorityDecisionEvidence(value)
  }
}