import { createHash } from "node:crypto"

import { assertHumanIntentWorkflowClassificationCoverageV1 } from "./classification"
import type {
  HumanDecisionRequirementV1,
  WorkflowDependencyV1,
  WorkflowProposalV1,
  WorkflowStepV1,
} from "./types"

const DIGEST_DOMAIN = "DCOS:CANONICAL-PROPOSAL-DIGEST:V1\u0000"

function normalizeText(value: string): string {
  return value.normalize("NFC").replace(/\r\n?/g, "\n")
}

function canonicalStringSet(values: readonly string[]): string[] {
  const normalized = values.map(normalizeText)
  if (new Set(normalized).size !== normalized.length) {
    throw new Error("canonical set-like field contains duplicates")
  }
  return [...normalized].sort()
}

function canonicalDecision(value: HumanDecisionRequirementV1) {
  return {
    actionScope: normalizeText(value.actionScope),
    decisionKind: normalizeText(value.decisionKind),
    targetRefs: canonicalStringSet(value.targetRefs),
  }
}

function canonicalStep(step: WorkflowStepV1) {
  return {
    addedBy: step.addedBy,
    blockedReason: step.blockedReason === null ? null : normalizeText(step.blockedReason),
    credentialClass: step.credentialClass,
    environmentClass: step.environmentClass,
    existingDcosOwner: normalizeText(step.existingDcosOwner),
    expectedOutputCanonical: normalizeText(step.expectedOutput),
    ordinal: step.ordinal,
    purposeCanonical: normalizeText(step.purpose),
    requiredCurrentnessChecks: canonicalStringSet(step.requiredCurrentnessChecks),
    requiredExistingAuthorityRefs: canonicalStringSet(step.requiredExistingAuthorityRefs),
    requiredHumanDecision:
      step.requiredHumanDecision === "none"
        ? "none"
        : canonicalDecision(step.requiredHumanDecision),
    requiredReview:
      step.requiredReview === "none" ? "none" : normalizeText(step.requiredReview),
    reversibilityClass: step.reversibilityClass,
    sideEffectClass: step.sideEffectClass,
    stepClass: step.stepClass,
    stepId: normalizeText(step.stepId),
    stepTargetRefs: canonicalStringSet(step.targetRefs),
    unreleasedCapability:
      step.unreleasedCapability === null
        ? null
        : normalizeText(step.unreleasedCapability),
  }
}

function canonicalDependency(value: WorkflowDependencyV1) {
  return {
    dependencyKind: normalizeText(value.dependencyKind),
    dependencyOrder: value.dependencyOrder,
    fromStepId: normalizeText(value.fromStepId),
    toStepId: normalizeText(value.toStepId),
  }
}

function canonicalizeDependencies(values: readonly WorkflowDependencyV1[]) {
  return values
    .map(canonicalDependency)
    .sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)))
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value)
  }
  if (typeof value === "string") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    return `{${entries.join(",")}}`
  }
  throw new Error("unsupported canonical JSON value")
}

export function canonicalizeWorkflowProposalV1(proposal: WorkflowProposalV1): string {
  assertHumanIntentWorkflowClassificationCoverageV1()

  const orderedSteps = [...proposal.steps]
    .sort((left, right) => left.ordinal - right.ordinal)
    .map(canonicalStep)

  const canonicalInput = {
    authorityEffect: proposal.authorityEffect,
    blockedReasons: canonicalStringSet(proposal.blockedReasons),
    digestSchemaVersion: 1,
    executionAuthority: proposal.executionAuthority,
    expectedHumanOutcomeCanonical: normalizeText(proposal.expectedHumanOutcome),
    finalTruthAuthority: proposal.finalTruthAuthority,
    intentRef: normalizeText(proposal.intentRef),
    orderedSteps,
    proposalDependencies: canonicalizeDependencies(proposal.dependencies),
    proposalId: normalizeText(proposal.proposalId),
    proposalSchemaVersion: proposal.schemaVersion,
    proposalTargetRefs: canonicalStringSet(proposal.targetRefs),
    proposalVersion: proposal.proposalVersion,
    requiredHumanDecisions: proposal.requiredHumanDecisions.map(canonicalDecision),
    assumptions: proposal.assumptions.map(normalizeText),
    supersedesProposalRef:
      proposal.supersedesProposalRef === null
        ? null
        : normalizeText(proposal.supersedesProposalRef),
    taskMutationAuthority: proposal.taskMutationAuthority,
    unreleasedCapabilities: canonicalStringSet(proposal.unreleasedCapabilities),
    unresolvedMaterialQuestions: proposal.unresolvedQuestions.map(normalizeText),
  }

  return canonicalJson(canonicalInput)
}

export function computeCanonicalProposalDigestV1(proposal: WorkflowProposalV1): string {
  return createHash("sha256")
    .update(DIGEST_DOMAIN, "utf8")
    .update(canonicalizeWorkflowProposalV1(proposal), "utf8")
    .digest("hex")
}
