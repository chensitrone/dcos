import { createHash } from "node:crypto"
import { canonicalStringify } from "@/lib/authority/canonical"
import { isValidTimestamp } from "@/lib/authority/validators"
import { DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"

export const EVIDENCE_GRAPH_VERSION = 1 as const

export const EVIDENCE_NODE_KINDS = [
  "constitution_registry",
  "constitution_binding",
  "dispatch_constitution_binding",
  "started_constitution_binding",
  "runtime_evidence",
  "verification",
  "reconciliation_evidence",
  "reconciliation_truth",
] as const

export type EvidenceNodeKind = (typeof EVIDENCE_NODE_KINDS)[number]
export type LinkableEvidenceNodeKind = Exclude<EvidenceNodeKind, "reconciliation_truth">

export const EVIDENCE_EDGE_TYPES = [
  "binds",
  "produced-by",
  "reconciles",
  "validates",
  "branches-from",
  "supersedes",
] as const

export type EvidenceEdgeType = (typeof EVIDENCE_EDGE_TYPES)[number]
export type ReconciliationTruthVerdict = "confirmed_not_run" | "confirmed_succeeded" | "confirmed_failed"
export type ReconciliationEvidenceVerdict = ReconciliationTruthVerdict | "unresolved"

export type EvidenceNode = {
  version: 1
  nodeId: string
  executionId: string
  kind: EvidenceNodeKind
  evidenceRef: string
  evidenceDigest: string
  authorityRef?: string
  runtimeRef?: string
  runtimeId?: string
  runtimeVersion?: string
  probeDigest?: string
  policyDigest?: string
  verifierId?: string
  attestation?: string
  verificationStatus?: "VERIFIED" | "FAILED"
  reconciliationVerdict?: ReconciliationEvidenceVerdict
  trustLevel?: "observed"
  recordedAt: string
  digest: string
  finalTruthAuthority: false
}

export type LinkableEvidenceNodeInput = {
  executionId: string
  kind: LinkableEvidenceNodeKind
  evidenceRef: string
  evidenceDigest: string
  authorityRef?: string
  runtimeRef?: string
  runtimeId?: string
  runtimeVersion?: string
  probeDigest?: string
  policyDigest?: string
  verifierId?: string
  attestation?: string
  verificationStatus?: "VERIFIED" | "FAILED"
  reconciliationVerdict?: ReconciliationEvidenceVerdict
  recordedAt: string
}

export type EvidenceEdge = {
  version: 1
  edgeId: string
  executionId: string
  type: EvidenceEdgeType
  fromNodeId: string
  toNodeId: string
  recordedAt: string
  digest: string
  finalTruthAuthority: false
}

export type EvidenceEdgeInput = Omit<EvidenceEdge, "version" | "edgeId" | "digest" | "finalTruthAuthority">

export type EvidenceGraphGap = {
  code: string
  detail: string
}

export type EvidenceGraphFacet = {
  status: "LINKED" | "GAP"
  nodeIds: string[]
  evidenceRefs: string[]
}

export type EvidenceGraphQuery = {
  executionId: string
  status: "COMPLETE" | "GAP"
  intent: EvidenceGraphFacet
  authority: EvidenceGraphFacet & { authorityRefs: string[] }
  constitution: EvidenceGraphFacet
  runtime: EvidenceGraphFacet
  execution: EvidenceGraphFacet
  reconciliation: EvidenceGraphFacet
  gaps: EvidenceGraphGap[]
  nodes: EvidenceNode[]
  edges: EvidenceEdge[]
  finalTruthAuthority: false
}

const NODE_KEYS = new Set([
  "version", "nodeId", "executionId", "kind", "evidenceRef", "evidenceDigest",
  "authorityRef", "runtimeRef", "runtimeId", "runtimeVersion", "probeDigest", "policyDigest", "verifierId",
  "attestation", "verificationStatus", "reconciliationVerdict", "trustLevel", "recordedAt", "digest", "finalTruthAuthority",
])

const EDGE_KEYS = new Set([
  "version", "edgeId", "executionId", "type", "fromNodeId", "toNodeId",
  "recordedAt", "digest", "finalTruthAuthority",
])

function fail(detail: string): never {
  throw new DurableStoreError("evidence graph validation failed: " + detail, "store-corrupt")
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

function rejectUnknownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(record)) if (!allowed.has(key)) fail("unknown field " + key)
}

function canonicalNodeFacts(input: {
  executionId: string
  kind: EvidenceNodeKind
  evidenceRef: string
  evidenceDigest: string
  authorityRef?: string
  runtimeRef?: string
  runtimeId?: string
  runtimeVersion?: string
  probeDigest?: string
  policyDigest?: string
  verifierId?: string
  attestation?: string
  verificationStatus?: "VERIFIED" | "FAILED"
  reconciliationVerdict?: ReconciliationEvidenceVerdict
  recordedAt: string
}): Record<string, unknown> {
  return {
    version: EVIDENCE_GRAPH_VERSION,
    executionId: input.executionId,
    kind: input.kind,
    evidenceRef: input.evidenceRef,
    evidenceDigest: input.evidenceDigest,
    ...(input.authorityRef !== undefined ? { authorityRef: input.authorityRef } : {}),
    ...(input.runtimeRef !== undefined ? { runtimeRef: input.runtimeRef } : {}),
    ...(input.runtimeId !== undefined ? { runtimeId: input.runtimeId } : {}),
    ...(input.runtimeVersion !== undefined ? { runtimeVersion: input.runtimeVersion } : {}),
    ...(input.probeDigest !== undefined ? { probeDigest: input.probeDigest } : {}),
    ...(input.policyDigest !== undefined ? { policyDigest: input.policyDigest } : {}),
    ...(input.verifierId !== undefined ? { verifierId: input.verifierId } : {}),
    ...(input.attestation !== undefined ? { attestation: input.attestation } : {}),
    ...(input.verificationStatus !== undefined ? { verificationStatus: input.verificationStatus } : {}),
    ...(input.reconciliationVerdict !== undefined ? { reconciliationVerdict: input.reconciliationVerdict } : {}),
    ...(input.kind === "runtime_evidence" ? { trustLevel: "observed" } : {}),
    recordedAt: input.recordedAt,
    finalTruthAuthority: false,
  }
}

function nodeDigest(input: Parameters<typeof canonicalNodeFacts>[0]): string {
  return createHash("sha256").update(canonicalStringify(canonicalNodeFacts(input)), "utf8").digest("hex")
}

function canonicalEdgeFacts(input: EvidenceEdgeInput): Record<string, unknown> {
  return {
    version: EVIDENCE_GRAPH_VERSION,
    executionId: input.executionId,
    type: input.type,
    fromNodeId: input.fromNodeId,
    toNodeId: input.toNodeId,
    recordedAt: input.recordedAt,
    finalTruthAuthority: false,
  }
}

function edgeDigest(input: EvidenceEdgeInput): string {
  return createHash("sha256").update(canonicalStringify(canonicalEdgeFacts(input)), "utf8").digest("hex")
}

export function createEvidenceNode(input: LinkableEvidenceNodeInput): EvidenceNode {
  const facts = canonicalNodeFacts(input)
  const digest = nodeDigest(input)
  return validateEvidenceNode({ ...facts, nodeId: digest, digest })
}

export function createReconciliationTruthNode(input: {
  reconciliationNode: EvidenceNode
  recordedAt: string
}): EvidenceNode {
  const reconciliationNode = validateEvidenceNode(input.reconciliationNode)
  if (reconciliationNode.kind !== "reconciliation_evidence") {
    fail("truth node source must be reconciliation evidence")
  }
  const verdict = reconciliationNode.reconciliationVerdict
  if (verdict === undefined || verdict === "unresolved") {
    fail("truth node source must carry a confirmed reconciliation verdict")
  }
  const facts = {
    executionId: reconciliationNode.executionId,
    kind: "reconciliation_truth" as const,
    evidenceRef: reconciliationNode.nodeId,
    evidenceDigest: reconciliationNode.digest,
    reconciliationVerdict: verdict,
    recordedAt: input.recordedAt,
  }
  const digest = nodeDigest(facts)
  return validateEvidenceNode({ version: 1, ...facts, nodeId: digest, digest, finalTruthAuthority: false })
}

export function validateEvidenceNode(value: unknown): EvidenceNode {
  if (!isPlainObject(value)) fail("node must be an object")
  rejectUnknownKeys(value, NODE_KEYS)
  if (value.version !== EVIDENCE_GRAPH_VERSION) fail("unsupported node version")
  const nodeId = requireDigest(value, "nodeId")
  const executionId = requireString(value, "executionId")
  const kind = requireString(value, "kind") as EvidenceNodeKind
  if (!(EVIDENCE_NODE_KINDS as readonly string[]).includes(kind)) fail("unsupported node kind")
  const evidenceRef = requireDigest(value, "evidenceRef")
  const evidenceDigest = requireDigest(value, "evidenceDigest")
  const authorityRefValue = value.authorityRef
  if (authorityRefValue !== undefined && (typeof authorityRefValue !== "string" || !authorityRefValue)) fail("authorityRef must be a non-empty string")
  const authorityRef = authorityRefValue as string | undefined
  if (authorityRef !== undefined && kind !== "constitution_binding") fail("authorityRef is only valid on constitution binding nodes")
  const runtimeRefValue = value.runtimeRef
  if (runtimeRefValue !== undefined && (typeof runtimeRefValue !== "string" || !runtimeRefValue)) fail("runtimeRef must be a non-empty string")
  const runtimeRef = runtimeRefValue as string | undefined
  if (runtimeRef !== undefined && kind !== "runtime_evidence") fail("runtimeRef is only valid on runtime evidence nodes")
  const verificationFields = ["runtimeId", "runtimeVersion", "verifierId", "attestation"] as const
  const verificationStrings: Partial<Record<(typeof verificationFields)[number], string>> = {}
  for (const key of verificationFields) {
    const field = value[key]
    if (kind === "verification") verificationStrings[key] = requireString(value, key)
    else if (field !== undefined) fail(key + " is only valid on verification nodes")
  }
  const verificationDigests = ["probeDigest", "policyDigest"] as const
  const digestFields: Partial<Record<(typeof verificationDigests)[number], string>> = {}
  for (const key of verificationDigests) {
    const field = value[key]
    if (kind === "verification") digestFields[key] = requireDigest(value, key)
    else if (field !== undefined) fail(key + " is only valid on verification nodes")
  }
  const verificationStatusValue = value.verificationStatus
  if (kind === "verification") {
    if (verificationStatusValue !== "VERIFIED" && verificationStatusValue !== "FAILED") fail("verification node requires a valid status")
  } else if (verificationStatusValue !== undefined) {
    fail("verificationStatus is only valid on verification nodes")
  }
  const verdictValue = value.reconciliationVerdict
  const truthVerdicts: readonly string[] = ["confirmed_not_run", "confirmed_succeeded", "confirmed_failed"]
  const reconciliationVerdicts: readonly string[] = [...truthVerdicts, "unresolved"]
  if (kind === "reconciliation_truth") {
    if (typeof verdictValue !== "string" || !truthVerdicts.includes(verdictValue)) fail("truth node requires a confirmed reconciliation verdict")
  } else if (kind === "reconciliation_evidence") {
    if (verdictValue !== undefined && (typeof verdictValue !== "string" || !reconciliationVerdicts.includes(verdictValue))) {
      fail("reconciliation evidence verdict is invalid")
    }
  } else if (verdictValue !== undefined) {
    fail("only reconciliation truth nodes may carry a verdict")
  }
  if (kind === "runtime_evidence") {
    if (value.trustLevel !== "observed") fail("runtime evidence must remain an observed node")
  } else if (value.trustLevel !== undefined) {
    fail("only runtime evidence may carry observed trustLevel")
  }
  const recordedAt = requireString(value, "recordedAt")
  if (!isValidTimestamp(recordedAt)) fail("recordedAt must be an ISO timestamp")
  const digest = requireDigest(value, "digest")
  if (value.finalTruthAuthority !== false) fail("finalTruthAuthority must be false")
  const facts = {
    executionId,
    kind,
    evidenceRef,
    evidenceDigest,
    ...(authorityRef !== undefined ? { authorityRef } : {}),
    ...(runtimeRef !== undefined ? { runtimeRef } : {}),
    ...(kind === "verification" ? {
      runtimeId: verificationStrings.runtimeId as string,
      runtimeVersion: verificationStrings.runtimeVersion as string,
      probeDigest: digestFields.probeDigest as string,
      policyDigest: digestFields.policyDigest as string,
      verifierId: verificationStrings.verifierId as string,
      attestation: verificationStrings.attestation as string,
      verificationStatus: verificationStatusValue as "VERIFIED" | "FAILED",
    } : {}),
    ...(verdictValue !== undefined ? { reconciliationVerdict: verdictValue as ReconciliationEvidenceVerdict } : {}),
    recordedAt,
  }
  const expected = nodeDigest(facts)
  if (digest !== expected || nodeId !== expected) fail("node digest mismatch (tamper)")
  return value as unknown as EvidenceNode
}

export function createEvidenceEdge(input: EvidenceEdgeInput): EvidenceEdge {
  const digest = edgeDigest(input)
  return validateEvidenceEdge({ version: 1, ...input, edgeId: digest, digest, finalTruthAuthority: false })
}

export function validateEvidenceEdge(value: unknown): EvidenceEdge {
  if (!isPlainObject(value)) fail("edge must be an object")
  rejectUnknownKeys(value, EDGE_KEYS)
  if (value.version !== EVIDENCE_GRAPH_VERSION) fail("unsupported edge version")
  const edgeId = requireDigest(value, "edgeId")
  const executionId = requireString(value, "executionId")
  const type = requireString(value, "type") as EvidenceEdgeType
  if (!(EVIDENCE_EDGE_TYPES as readonly string[]).includes(type)) fail("unsupported edge type")
  const fromNodeId = requireDigest(value, "fromNodeId")
  const toNodeId = requireDigest(value, "toNodeId")
  if (fromNodeId === toNodeId) fail("self edges are forbidden")
  const recordedAt = requireString(value, "recordedAt")
  if (!isValidTimestamp(recordedAt)) fail("recordedAt must be an ISO timestamp")
  const digest = requireDigest(value, "digest")
  if (value.finalTruthAuthority !== false) fail("finalTruthAuthority must be false")
  const facts = { executionId, type, fromNodeId, toNodeId, recordedAt }
  const expected = edgeDigest(facts)
  if (digest !== expected || edgeId !== expected) fail("edge digest mismatch (tamper)")
  return value as unknown as EvidenceEdge
}
