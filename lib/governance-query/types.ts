import type { EvidenceEdge, EvidenceGraphGap, EvidenceNode } from "@/lib/evidence-graph"

export const GOVERNANCE_QUESTIONS = [
  "why_allowed",
  "within_authority",
  "which_runtime",
  "runtime_verified",
  "truth_support",
  "why_fallback",
  "why_rejected",
] as const

export type GovernanceQuestionType = (typeof GOVERNANCE_QUESTIONS)[number]

export type GovernanceQuery = {
  executionId: string
  question: GovernanceQuestionType
  capability?: string
}

export type EvidencePath = {
  nodes: Array<Pick<EvidenceNode, "nodeId" | "kind" | "evidenceRef">>
  edges: Array<Pick<EvidenceEdge, "edgeId" | "type" | "fromNodeId" | "toNodeId">>
  evidenceRefs: string[]
}

export type TrustExplanation = {
  basis: "authority-lineage" | "runtime-observation" | "capability-verification" | "reconciliation-confirmed" | "fallback-lineage" | "insufficient"
  statement: string
  limits: string[]
  finalTruthAuthority: false
}

export type GovernanceAnswer = {
  executionId: string
  question: GovernanceQuestionType
  status: "EXPLAINED" | "SUPPORTED" | "GAP"
  answerCode: string
  summary: string
  evidencePath: EvidencePath
  trust: TrustExplanation
  gaps: EvidenceGraphGap[]
  finalTruthAuthority: false
}
