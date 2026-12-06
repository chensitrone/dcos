import { computeCanonicalProposalDigestV1 } from "./canonical"
import { normalizeHumanIntentContextSnapshotV1 } from "./context"
import { validateHumanIntentDraftV1, validateWorkflowProposalV1 } from "./validators"
import type {
  HumanDecisionRequirementV1,
  HumanIntentDraftV1,
  WorkflowEnvironmentClass,
  WorkflowProposalV1,
  WorkflowReversibilityClass,
  WorkflowSideEffectClass,
  WorkflowStepClass,
  WorkflowStepV1,
} from "./types"

export function classifyHumanIntentAmbiguityV1(input: unknown): {
  requiresClarification: boolean
  reasons: readonly string[]
} {
  const draft = validateHumanIntentDraftV1(input)
  const reasons = new Set(draft.ambiguities)

  const boundedRefs = [
    ...draft.referencedTaskRefs,
    ...draft.referencedTicketRefs,
    ...draft.referencedProposalRefs,
  ]
  if (draft.requestedGovernanceVerb === "continue" && boundedRefs.length !== 1) {
    reasons.add("continue_requires_one_exact_bounded_target")
  }
  if (
    draft.effectExpectation === "governed_mutation_requested" &&
    draft.environmentExpectation === "unspecified"
  ) {
    reasons.add("governed_mutation_requires_exact_environment")
  }
  if (draft.effectExpectation === "unknown") reasons.add("effect_classification_unknown")
  if (
    draft.effectExpectation === "governed_mutation_requested" &&
    draft.destructiveExpectation === "unknown"
  ) {
    reasons.add("destructive_effect_requires_clarification")
  }
  if (draft.requestedGovernanceVerb === "unknown") reasons.add("governance_verb_unknown")

  return {
    requiresClarification: reasons.size > 0,
    reasons: Object.freeze([...reasons]),
  }
}

function stepClassFor(draft: HumanIntentDraftV1): WorkflowStepClass {
  if (draft.effectExpectation === "information_only") return "information"
  if (draft.effectExpectation === "read_only") return "read_only_observation"
  if (draft.effectExpectation === "governed_mutation_requested") return "propose_governed_work"
  return "human_decision"
}

function environmentClassFor(draft: HumanIntentDraftV1): WorkflowEnvironmentClass {
  return draft.environmentExpectation === "unspecified" ? "unknown" : draft.environmentExpectation
}

function sideEffectClassFor(draft: HumanIntentDraftV1, action: string): WorkflowSideEffectClass {
  if (draft.effectExpectation === "information_only") return "none"
  if (draft.effectExpectation === "read_only") return "local_read"
  if (draft.effectExpectation !== "governed_mutation_requested") return "unknown"

  const normalized = action.toLowerCase()
  if (draft.destructiveExpectation === true || /\b(delete|destroy|remove|drop|erase)\b/.test(normalized)) {
    return "destructive_or_irreversible"
  }
  if (
    draft.environmentExpectation === "production" &&
    /\b(deploy|write|update|publish|release|change|modify)\b/.test(normalized)
  ) {
    return "production_write"
  }
  if (draft.credentialExpectation !== "none") return "credential_bearing"
  if (/\b(board|task|ticket|control plane)\b/.test(normalized)) return "board_or_control_plane_write"
  if (/\b(write|update|modify|commit|create)\b/.test(normalized)) return "repository_write"
  return "unknown"
}

function reversibilityFor(
  draft: HumanIntentDraftV1,
  sideEffectClass: WorkflowSideEffectClass,
): WorkflowReversibilityClass {
  if (sideEffectClass === "destructive_or_irreversible" || draft.destructiveExpectation === true) {
    return "irreversible"
  }
  if (draft.effectExpectation === "information_only" || draft.effectExpectation === "read_only") {
    return "reversible"
  }
  return "unknown"
}

function humanDecisionFor(
  draft: HumanIntentDraftV1,
  targetRefs: readonly string[],
  requiresClarification: boolean,
): HumanDecisionRequirementV1 | "none" {
  if (requiresClarification) {
    return {
      decisionKind: "clarify_material_intent",
      actionScope: draft.requestedGovernanceVerb,
      targetRefs,
    }
  }
  if (["submit", "approve", "release", "execute", "finalize"].includes(draft.requestedGovernanceVerb)) {
    return {
      decisionKind: "confirm_exact_governance_action",
      actionScope: draft.requestedGovernanceVerb,
      targetRefs,
    }
  }
  return "none"
}

export function buildWorkflowProposalV1(
  intentInput: unknown,
  contextInput: unknown,
  options: {
    proposalId: string
    proposalVersion: number
    supersedesProposalRef: string | null
    createdAt: string
    targetRefs: readonly string[]
    existingDcosOwner: string
    requiredExistingAuthorityRefs?: readonly string[]
    requiredReview?: string | "none"
    requiredCurrentnessChecks?: readonly string[]
    unreleasedCapabilityRefs?: readonly string[]
  },
): WorkflowProposalV1 {
  const draft = validateHumanIntentDraftV1(intentInput)
  const context = normalizeHumanIntentContextSnapshotV1(contextInput)
  const ambiguity = classifyHumanIntentAmbiguityV1(draft)

  const contextTargets = new Set(context.targetRefs)
  for (const targetRef of options.targetRefs) {
    if (!contextTargets.has(targetRef)) {
      throw new Error(`target ${targetRef} is not present in the caller-supplied context snapshot`)
    }
  }

  const actions = draft.explicitActions.length > 0 ? [...draft.explicitActions] : [draft.humanGoal]
  const steps: WorkflowStepV1[] = actions.map((action, index) => {
    const sideEffectClass = sideEffectClassFor(draft, action)
    const requiredHumanDecision = humanDecisionFor(draft, options.targetRefs, ambiguity.requiresClarification)
    return {
      stepId: `${options.proposalId}-step-${index + 1}`,
      ordinal: index + 1,
      title: action,
      purpose: action,
      stepClass: draft.explicitActions.length > 0 ? stepClassFor(draft) : "human_decision",
      expectedOutput: draft.requestedOutcome,
      targetRefs: [...options.targetRefs],
      sideEffectClass,
      environmentClass: environmentClassFor(draft),
      credentialClass: draft.credentialExpectation === "none" ? "none" : "required",
      reversibilityClass: reversibilityFor(draft, sideEffectClass),
      existingDcosOwner: options.existingDcosOwner,
      requiredExistingAuthorityRefs: [...(options.requiredExistingAuthorityRefs ?? [])],
      requiredHumanDecision,
      requiredReview: options.requiredReview ?? "none",
      requiredCurrentnessChecks: [...(options.requiredCurrentnessChecks ?? ["target_currentness"])],
      blockedReason: ambiguity.requiresClarification ? ambiguity.reasons.join(";") : null,
      unreleasedCapability: options.unreleasedCapabilityRefs?.[0] ?? null,
      addedBy: draft.explicitActions.length > 0 ? "human_explicit" : "machine_derived",
    }
  })

  const requiredHumanDecisions = steps
    .map((step) => step.requiredHumanDecision)
    .filter((decision): decision is HumanDecisionRequirementV1 => decision !== "none")

  const proposalWithoutDigest: WorkflowProposalV1 = {
    schemaVersion: 1,
    proposalId: options.proposalId,
    proposalVersion: options.proposalVersion,
    intentRef: draft.intentId,
    supersedesProposalRef: options.supersedesProposalRef,
    createdAt: options.createdAt,
    summary: draft.humanGoal,
    expectedHumanOutcome: draft.requestedOutcome,
    steps,
    dependencies: [],
    assumptions: [...draft.derivedAssumptions],
    unresolvedQuestions: [...ambiguity.reasons],
    targetRefs: [...options.targetRefs],
    observedContextRef: context.snapshotRef,
    observedTargetStateRefs: [...context.targetStateRefs],
    observedAt: context.observedAt,
    requiredHumanDecisions,
    unreleasedCapabilities: [...(options.unreleasedCapabilityRefs ?? [])],
    blockedReasons: [
      ...draft.prohibitedOrUnreleasedNeeds,
      ...(ambiguity.requiresClarification ? ["clarification_required"] : []),
    ],
    proposalDigest: "0".repeat(64),
    authorityEffect: "none",
    taskMutationAuthority: false,
    executionAuthority: false,
    finalTruthAuthority: false,
  }

  const proposal: WorkflowProposalV1 = {
    ...proposalWithoutDigest,
    proposalDigest: computeCanonicalProposalDigestV1(proposalWithoutDigest),
  }
  return validateWorkflowProposalV1(proposal)
}
