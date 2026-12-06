import { createHash } from "node:crypto"

import { externalActionPolicyDigest } from "@/lib/external-bridge/action-admission"
import type { ExternalActionEffect, TrustedExternalActionPolicy } from "@/lib/external-bridge/action-admission-types"
import {
  PRODUCTION_EXTERNAL_ACTION_AUTHORITY_POLICY_VERSION,
  PRODUCTION_EXTERNAL_ACTION_AUTHORITY_VERSION,
  type ProductionExternalActionAuthorityArtifact,
  type ProductionExternalActionAuthorityDecisionState,
  type ProductionExternalActionAuthorityLimits,
} from "@/lib/external-bridge/production-authority-types"
import type { OperationalDecisionRecord } from "@/lib/decision-ledger/types"

const ID = /^[A-Za-z0-9._:@/-]{1,240}$/
const DECISION_ID = /^odl-[a-f0-9]{24}$/
const DIGEST = /^[a-f0-9]{64}$/
const EFFECTS = new Set<ExternalActionEffect>(["local_json_mutation", "external_publish"])

const PRODUCTION_AUTHORITY_LIMITS: ProductionExternalActionAuthorityLimits = {
  canPerformRequestedEffect: true,
  canCreateExecution: false,
  canChangeBoardStatus: false,
  canFinalize: false,
  canInvokeProvider: false,
  canRunReviewer: false,
  canMutateScheduler: false,
  canActivateCanary: false,
  finalTruthAuthority: false,
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonical(value), "utf8").digest("hex")
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`production-authority-invalid:${label}`)
  return value as Record<string, unknown>
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const expected = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!expected.has(key)) throw new Error(`production-authority-invalid:${label}.${key}`)
  }
}

function text(value: unknown, label: string, max = 1000): string {
  if (typeof value !== "string") throw new Error(`production-authority-invalid:${label}`)
  const normalized = value.trim()
  if (!normalized || normalized.length > max) throw new Error(`production-authority-invalid:${label}`)
  return normalized
}

function id(value: unknown, label: string): string {
  const normalized = text(value, label, 240)
  if (!ID.test(normalized)) throw new Error(`production-authority-invalid:${label}`)
  return normalized
}

function iso(value: unknown, label: string): string {
  const normalized = text(value, label, 80)
  if (!Number.isFinite(Date.parse(normalized))) throw new Error(`production-authority-invalid:${label}`)
  return normalized
}

function refs(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) throw new Error(`production-authority-invalid:${label}`)
  const normalized = [...new Set(value.map((item, index) => text(item, `${label}[${index}]`, 500)))].sort()
  if (normalized.length < 1) throw new Error(`production-authority-invalid:${label}`)
  return normalized
}

function digest(value: unknown, label: string): string {
  const normalized = text(value, label, 64)
  if (!DIGEST.test(normalized)) throw new Error(`production-authority-invalid:${label}`)
  return normalized
}

function normalizePolicy(value: unknown): TrustedExternalActionPolicy {
  const record = object(value, "policy")
  exactKeys(record, [
    "version", "policyRef", "state", "approvedBy", "source", "ticketId", "actorId", "bridgeId",
    "effect", "resourceRef", "approvedAt", "expiresAt", "provenanceRefs",
  ], "policy")
  if (record.version !== 1 || record.state !== "approved" || record.approvedBy !== "human" || record.source !== "trusted_policy_resolver") {
    throw new Error("production-authority-invalid:policy-authority")
  }
  const effect = text(record.effect, "policy.effect") as ExternalActionEffect
  if (!EFFECTS.has(effect)) throw new Error("production-authority-invalid:policy.effect")
  const policy: TrustedExternalActionPolicy = {
    version: 1,
    policyRef: id(record.policyRef, "policy.policyRef"),
    state: "approved",
    approvedBy: "human",
    source: "trusted_policy_resolver",
    ticketId: id(record.ticketId, "policy.ticketId"),
    actorId: id(record.actorId, "policy.actorId"),
    bridgeId: id(record.bridgeId, "policy.bridgeId"),
    effect,
    resourceRef: text(record.resourceRef, "policy.resourceRef", 1000),
    approvedAt: iso(record.approvedAt, "policy.approvedAt"),
    expiresAt: iso(record.expiresAt, "policy.expiresAt"),
    provenanceRefs: refs(record.provenanceRefs, "policy.provenanceRefs"),
  }
  if (Date.parse(policy.approvedAt) > Date.parse(policy.expiresAt)) throw new Error("production-authority-invalid:policy-time-range")
  return policy
}

function normalizeLimits(value: unknown): ProductionExternalActionAuthorityLimits {
  const record = object(value, "authority")
  exactKeys(record, [
    "canPerformRequestedEffect", "canCreateExecution", "canChangeBoardStatus", "canFinalize", "canInvokeProvider",
    "canRunReviewer", "canMutateScheduler", "canActivateCanary", "finalTruthAuthority",
  ], "authority")
  for (const [key, expected] of Object.entries(PRODUCTION_AUTHORITY_LIMITS)) {
    if (record[key] !== expected) throw new Error(`production-authority-escalation:${key}`)
  }
  return { ...PRODUCTION_AUTHORITY_LIMITS }
}

export function productionExternalActionDecisionScope(policyRef: string): string {
  return `production-external-action:${id(policyRef, "policyRef")}`
}

export function productionExternalActionPolicyEvidenceRef(policyDigest: string): string {
  return `external-action-policy:${digest(policyDigest, "policyDigest")}`
}

export function productionExternalActionAuthorityEvidenceRef(authorityDigest: string): string {
  return `production-authority:${digest(authorityDigest, "authorityDigest")}`
}

export function productionExternalActionAuthorityDigest(input: {
  authorityRef: string
  policy: TrustedExternalActionPolicy
  policyDigest: string
  issuedAt: string
  expiresAt: string
  provenanceRefs: readonly string[]
}): string {
  return sha256({
    version: PRODUCTION_EXTERNAL_ACTION_AUTHORITY_VERSION,
    policyVersion: PRODUCTION_EXTERNAL_ACTION_AUTHORITY_POLICY_VERSION,
    authorityRef: input.authorityRef,
    policyRef: input.policy.policyRef,
    policyDigest: input.policyDigest,
    ticketId: input.policy.ticketId,
    actorId: input.policy.actorId,
    bridgeId: input.policy.bridgeId,
    effect: input.policy.effect,
    resourceRef: input.policy.resourceRef,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    provenanceRefs: [...input.provenanceRefs].sort(),
    authority: PRODUCTION_AUTHORITY_LIMITS,
  })
}

export function createProductionExternalActionAuthorityArtifact(input: {
  authorityRef: string
  approvalDecisionId: string
  policy: TrustedExternalActionPolicy
  issuedAt?: string
  provenanceRefs: readonly string[]
}): ProductionExternalActionAuthorityArtifact {
  const policy = normalizePolicy(input.policy)
  const authorityRef = id(input.authorityRef, "authorityRef")
  const approvalDecisionId = text(input.approvalDecisionId, "approvalDecisionId", 64)
  if (!DECISION_ID.test(approvalDecisionId)) throw new Error("production-authority-invalid:approvalDecisionId")
  const issuedAt = iso(input.issuedAt ?? policy.approvedAt, "issuedAt")
  if (issuedAt !== policy.approvedAt) throw new Error("production-authority-invalid:issuedAt-binding")
  const provenanceRefs = refs(input.provenanceRefs, "provenanceRefs")
  const policyDigest = externalActionPolicyDigest(policy)
  const authorityDigest = productionExternalActionAuthorityDigest({
    authorityRef,
    policy,
    policyDigest,
    issuedAt,
    expiresAt: policy.expiresAt,
    provenanceRefs,
  })
  return {
    version: PRODUCTION_EXTERNAL_ACTION_AUTHORITY_VERSION,
    policyVersion: PRODUCTION_EXTERNAL_ACTION_AUTHORITY_POLICY_VERSION,
    authorityRef,
    approvalDecisionId,
    policy,
    policyDigest,
    issuedAt,
    expiresAt: policy.expiresAt,
    provenanceRefs,
    authority: { ...PRODUCTION_AUTHORITY_LIMITS },
    authorityDigest,
  }
}

export function normalizeProductionExternalActionAuthorityArtifact(value: unknown): ProductionExternalActionAuthorityArtifact {
  const record = object(value, "artifact")
  exactKeys(record, [
    "version", "policyVersion", "authorityRef", "approvalDecisionId", "policy", "policyDigest", "issuedAt",
    "expiresAt", "provenanceRefs", "authority", "authorityDigest",
  ], "artifact")
  if (record.version !== PRODUCTION_EXTERNAL_ACTION_AUTHORITY_VERSION || record.policyVersion !== PRODUCTION_EXTERNAL_ACTION_AUTHORITY_POLICY_VERSION) {
    throw new Error("production-authority-invalid:version")
  }
  const policy = normalizePolicy(record.policy)
  const authorityRef = id(record.authorityRef, "authorityRef")
  const approvalDecisionId = text(record.approvalDecisionId, "approvalDecisionId", 64)
  if (!DECISION_ID.test(approvalDecisionId)) throw new Error("production-authority-invalid:approvalDecisionId")
  const policyDigest = digest(record.policyDigest, "policyDigest")
  if (policyDigest !== externalActionPolicyDigest(policy)) throw new Error("production-authority-policy-digest-mismatch")
  const issuedAt = iso(record.issuedAt, "issuedAt")
  const expiresAt = iso(record.expiresAt, "expiresAt")
  if (issuedAt !== policy.approvedAt || expiresAt !== policy.expiresAt) throw new Error("production-authority-time-binding-mismatch")
  const provenanceRefs = refs(record.provenanceRefs, "provenanceRefs")
  const authority = normalizeLimits(record.authority)
  const authorityDigest = digest(record.authorityDigest, "authorityDigest")
  const expectedAuthorityDigest = productionExternalActionAuthorityDigest({
    authorityRef,
    policy,
    policyDigest,
    issuedAt,
    expiresAt,
    provenanceRefs,
  })
  if (authorityDigest !== expectedAuthorityDigest) throw new Error("production-authority-digest-mismatch")
  return {
    version: PRODUCTION_EXTERNAL_ACTION_AUTHORITY_VERSION,
    policyVersion: PRODUCTION_EXTERNAL_ACTION_AUTHORITY_POLICY_VERSION,
    authorityRef,
    approvalDecisionId,
    policy,
    policyDigest,
    issuedAt,
    expiresAt,
    provenanceRefs,
    authority,
    authorityDigest,
  }
}

function hasApprovalEvidence(record: OperationalDecisionRecord, artifact: ProductionExternalActionAuthorityArtifact): boolean {
  return record.evidenceRefs.includes(productionExternalActionPolicyEvidenceRef(artifact.policyDigest))
    && record.evidenceRefs.includes(productionExternalActionAuthorityEvidenceRef(artifact.authorityDigest))
}

function validateApprovalDecision(record: OperationalDecisionRecord, artifact: ProductionExternalActionAuthorityArtifact): void {
  if (
    record.decisionType !== "operational_policy"
    || record.actorRole !== "human"
    || record.decision !== "APPROVED"
    || record.scope !== productionExternalActionDecisionScope(artifact.policy.policyRef)
    || record.ticketId !== artifact.policy.ticketId
    || record.effectiveAt !== artifact.policy.approvedAt
    || record.finalTruthAuthority !== false
    || !hasApprovalEvidence(record, artifact)
  ) {
    throw new Error("production-authority-approval-mismatch")
  }
}

export function resolveProductionExternalActionAuthorityDecisionState(
  artifact: ProductionExternalActionAuthorityArtifact,
  records: readonly OperationalDecisionRecord[],
): ProductionExternalActionAuthorityDecisionState {
  const approval = records.find((record) => record.decisionId === artifact.approvalDecisionId)
  if (!approval) throw new Error("production-authority-approval-not-found")
  validateApprovalDecision(approval, artifact)

  const scope = productionExternalActionDecisionScope(artifact.policy.policyRef)
  const scopedHumanDecisions = records
    .filter((record) => record.decisionType === "operational_policy" && record.actorRole === "human" && record.scope === scope)
    .sort((left, right) => left.seq - right.seq)
  const latest = scopedHumanDecisions.at(-1)
  if (!latest) throw new Error("production-authority-approval-not-found")
  if (latest.decisionId === approval.decisionId) return "approved"
  if (latest.seq <= approval.seq) throw new Error("production-authority-decision-order-invalid")

  if (
    latest.decision === "REVOKED"
    && latest.supersedes === approval.decisionId
    && latest.ticketId === artifact.policy.ticketId
    && latest.finalTruthAuthority === false
    && hasApprovalEvidence(latest, artifact)
    && Date.parse(latest.effectiveAt) >= Date.parse(approval.effectiveAt)
  ) {
    return "revoked"
  }

  throw new Error("production-authority-stale-or-superseded")
}
