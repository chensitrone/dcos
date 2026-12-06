export const OPERATIONAL_DECISION_LEDGER_VERSION = 1 as const
export const OPERATIONAL_DECISION_POLICY_VERSION = "operational-decision-ledger/v1" as const

export type OperationalDecisionType =
  | "phase_gate"
  | "ticket_acceptance"
  | "operational_policy"
  | "trigger_governance"
  | "other"

export type OperationalDecisionActorRole = "human" | "reviewer" | "coordinator" | "operator" | "system"

export type OperationalDecisionInput = {
  decisionType: OperationalDecisionType
  actorRole: OperationalDecisionActorRole
  actorId: string
  ticketId?: string
  snapshotId?: string
  verdictId?: string
  evidenceRefs: string[]
  decision: string
  scope: string
  effectiveAt: string
  supersedes?: string
  idempotencyKey: string
}

export type OperationalDecisionRecord = {
  version: typeof OPERATIONAL_DECISION_LEDGER_VERSION
  seq: number
  decisionId: string
  decisionType: OperationalDecisionType
  actorRole: OperationalDecisionActorRole
  actorId: string
  actorIdentityAuthority: "asserted_by_authenticated_writer"
  ticketId?: string
  snapshotId?: string
  verdictId?: string
  evidenceRefs: string[]
  evidenceDigest: string
  evidenceDigestScope: "reference_set_only"
  decision: string
  scope: string
  effectiveAt: string
  policyVersion: typeof OPERATIONAL_DECISION_POLICY_VERSION
  supersedes?: string
  idempotencyKey: string
  semanticDigest: string
  previousDigest: string | null
  recordDigest: string
  authority: "operational_decision_only"
  finalTruthAuthority: false
}

export type OperationalDecisionLedgerProjection = {
  schemaVersion: 1
  generatedAt: string
  legacyCompatibility: {
    source: "data/decision_log.json"
    authority: "legacy_memory_only"
    migrated: false
  }
  authority: {
    mode: "operational_decision_only"
    appendOnly: true
    evidenceBound: true
    finalTruthAuthority: false
    canCreateExecution: false
    canChangeBoardStatus: false
    canRunReviewer: false
    canFinalize: false
    canMutateScheduler: false
  }
  metrics: {
    total: number
    latestSeq: number
    evidenceBound: number
    superseding: number
  }
  records: OperationalDecisionRecord[]
}

export type AppendOperationalDecisionResult = {
  record: OperationalDecisionRecord
  reused: boolean
}
