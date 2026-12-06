import type {
  ProposalFieldClassification,
  WorkflowProposalV1,
  WorkflowStepV1,
} from "./types"

export const WORKFLOW_PROPOSAL_FIELD_CLASSIFICATION_V1 = {
  schemaVersion: "A",
  proposalId: "A",
  proposalVersion: "A",
  intentRef: "A",
  supersedesProposalRef: "A",
  createdAt: "B",
  summary: "B",
  expectedHumanOutcome: "A",
  steps: "A",
  dependencies: "A",
  assumptions: "A",
  unresolvedQuestions: "A",
  targetRefs: "A",
  observedContextRef: "C",
  observedTargetStateRefs: "C",
  observedAt: "C",
  requiredHumanDecisions: "A",
  unreleasedCapabilities: "A",
  blockedReasons: "A",
  proposalDigest: "A",
  authorityEffect: "A",
  taskMutationAuthority: "A",
  executionAuthority: "A",
  finalTruthAuthority: "A",
} as const satisfies Record<keyof WorkflowProposalV1, ProposalFieldClassification>

export const WORKFLOW_STEP_FIELD_CLASSIFICATION_V1 = {
  stepId: "A",
  ordinal: "A",
  title: "B",
  purpose: "A",
  stepClass: "A",
  expectedOutput: "A",
  targetRefs: "A",
  sideEffectClass: "A",
  environmentClass: "A",
  credentialClass: "A",
  reversibilityClass: "A",
  existingDcosOwner: "A",
  requiredExistingAuthorityRefs: "A",
  requiredHumanDecision: "A",
  requiredReview: "A",
  requiredCurrentnessChecks: "A",
  blockedReason: "A",
  unreleasedCapability: "A",
  addedBy: "A",
} as const satisfies Record<keyof WorkflowStepV1, ProposalFieldClassification>

const PROPOSAL_FIELDS = [
  "schemaVersion",
  "proposalId",
  "proposalVersion",
  "intentRef",
  "supersedesProposalRef",
  "createdAt",
  "summary",
  "expectedHumanOutcome",
  "steps",
  "dependencies",
  "assumptions",
  "unresolvedQuestions",
  "targetRefs",
  "observedContextRef",
  "observedTargetStateRefs",
  "observedAt",
  "requiredHumanDecisions",
  "unreleasedCapabilities",
  "blockedReasons",
  "proposalDigest",
  "authorityEffect",
  "taskMutationAuthority",
  "executionAuthority",
  "finalTruthAuthority",
] as const satisfies readonly (keyof WorkflowProposalV1)[]

const STEP_FIELDS = [
  "stepId",
  "ordinal",
  "title",
  "purpose",
  "stepClass",
  "expectedOutput",
  "targetRefs",
  "sideEffectClass",
  "environmentClass",
  "credentialClass",
  "reversibilityClass",
  "existingDcosOwner",
  "requiredExistingAuthorityRefs",
  "requiredHumanDecision",
  "requiredReview",
  "requiredCurrentnessChecks",
  "blockedReason",
  "unreleasedCapability",
  "addedBy",
] as const satisfies readonly (keyof WorkflowStepV1)[]

function countClasses(values: readonly ProposalFieldClassification[]) {
  return values.reduce(
    (counts, value) => {
      counts[value] += 1
      return counts
    },
    { A: 0, B: 0, C: 0 } satisfies Record<ProposalFieldClassification, number>,
  )
}

function assertExactRegistry(
  registry: Readonly<Record<string, ProposalFieldClassification>>,
  fields: readonly string[],
  expected: Readonly<Record<ProposalFieldClassification, number>>,
  label: string,
): void {
  const registryKeys = Object.keys(registry).sort()
  const expectedKeys = [...fields].sort()
  if (
    registryKeys.length !== expectedKeys.length ||
    registryKeys.some((key, index) => key !== expectedKeys[index])
  ) {
    throw new Error(`${label} classification registry field coverage mismatch`)
  }

  const counts = countClasses(Object.values(registry))
  if (counts.A !== expected.A || counts.B !== expected.B || counts.C !== expected.C) {
    throw new Error(`${label} classification registry class-count mismatch`)
  }
}

export function assertHumanIntentWorkflowClassificationCoverageV1(): void {
  assertExactRegistry(
    WORKFLOW_PROPOSAL_FIELD_CLASSIFICATION_V1,
    PROPOSAL_FIELDS,
    { A: 19, B: 2, C: 3 },
    "WorkflowProposalV1",
  )
  assertExactRegistry(
    WORKFLOW_STEP_FIELD_CLASSIFICATION_V1,
    STEP_FIELDS,
    { A: 18, B: 1, C: 0 },
    "WorkflowStepV1",
  )
}
