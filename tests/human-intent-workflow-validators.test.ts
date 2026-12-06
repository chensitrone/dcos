import { describe, expect, it } from "vitest"

import {
  computeCanonicalProposalDigestV1,
  validateHumanIntentDraftV1,
  validateWorkflowProposalV1,
  type HumanIntentDraftV1,
  type WorkflowProposalV1,
} from "@/lib/human-intent-workflow"

function proposalFixture(): WorkflowProposalV1 {
  const proposal: WorkflowProposalV1 = {
    schemaVersion: 1,
    proposalId: "proposal:p-1",
    proposalVersion: 1,
    intentRef: "intent:i-1",
    supersedesProposalRef: null,
    createdAt: "2026-08-31T06:00:00.000Z",
    summary: "Inspect",
    expectedHumanOutcome: "Observed result",
    steps: [
      {
        stepId: "step:s-1",
        ordinal: 1,
        title: "Inspect",
        purpose: "Inspect exact state",
        stepClass: "read_only_observation",
        expectedOutput: "Observed facts",
        targetRefs: ["target:repo"],
        sideEffectClass: "local_read",
        environmentClass: "local",
        credentialClass: "none",
        reversibilityClass: "reversible",
        existingDcosOwner: "owner:governed-work",
        requiredExistingAuthorityRefs: [],
        requiredHumanDecision: "none",
        requiredReview: "none",
        requiredCurrentnessChecks: ["check:target-currentness"],
        blockedReason: null,
        unreleasedCapability: null,
        addedBy: "human_explicit",
      },
    ],
    dependencies: [],
    assumptions: [],
    unresolvedQuestions: [],
    targetRefs: ["target:repo"],
    observedContextRef: "snapshot:ctx-1",
    observedTargetStateRefs: ["state:repo-1"],
    observedAt: "2026-08-31T06:00:00.000Z",
    requiredHumanDecisions: [],
    unreleasedCapabilities: [],
    blockedReasons: [],
    proposalDigest: "0".repeat(64),
    authorityEffect: "none",
    taskMutationAuthority: false,
    executionAuthority: false,
    finalTruthAuthority: false,
  }
  return { ...proposal, proposalDigest: computeCanonicalProposalDigestV1(proposal) }
}

function intentFixture(): HumanIntentDraftV1 {
  return {
    schemaVersion: 1,
    intentId: "intent:i-1",
    sourceRef: "interaction:msg-1",
    sourceKind: "chat",
    sourceActorRef: "human:operator-1",
    capturedAt: "2026-08-31T06:00:00.000Z",
    humanGoal: "Inspect repository state",
    requestedOutcome: "A read-only explanation",
    requestedGovernanceVerb: "inspect",
    explicitActions: ["Inspect exact repository state"],
    explicitConstraints: ["Do not mutate"],
    explicitExclusions: ["No external write"],
    referencedProjectRefs: ["project:dcos"],
    referencedTaskRefs: [],
    referencedTicketRefs: [],
    referencedProposalRefs: [],
    derivedAssumptions: [],
    ambiguities: [],
    inferredDependencies: [],
    prohibitedOrUnreleasedNeeds: [],
    effectExpectation: "read_only",
    environmentExpectation: "local",
    credentialExpectation: "none",
    destructiveExpectation: false,
    observedContextRef: "snapshot:ctx-1",
    observedAt: "2026-08-31T06:00:00.000Z",
    authorityEffect: "none",
    finalTruthAuthority: false,
  }
}

describe("human intent workflow strict validators", () => {
  it("accepts an exact valid proposal and recomputes its digest", () => {
    const proposal = proposalFixture()
    expect(validateWorkflowProposalV1(proposal)).toEqual(proposal)
  })

  it("rejects unknown authority-looking proposal fields", () => {
    const proposal = { ...proposalFixture(), authorized: true }
    expect(() => validateWorkflowProposalV1(proposal)).toThrow(/unknown, missing, or unclassified/)
  })

  it("rejects changed A semantics under a stale digest", () => {
    const proposal = { ...proposalFixture(), expectedHumanOutcome: "Changed outcome" }
    expect(() => validateWorkflowProposalV1(proposal)).toThrow(/does not match canonical proposal semantics/)
  })

  it("rejects any attempt to elevate fixed authority bits", () => {
    const proposal = { ...proposalFixture(), executionAuthority: true }
    expect(() => validateWorkflowProposalV1(proposal)).toThrow(/cannot carry authority/)
  })

  it("rejects raw secret-shaped Human text", () => {
    const intent = { ...intentFixture(), humanGoal: "Use API_KEY=super-secret-value to inspect" }
    expect(() => validateHumanIntentDraftV1(intent)).toThrow(/secret-like material/)
  })

  it("rejects a source reference that is only a stable SHA-256-like fingerprint", () => {
    const intent = { ...intentFixture(), sourceRef: "a".repeat(64) }
    expect(() => validateHumanIntentDraftV1(intent)).toThrow(/secret-derived digest ref/)
  })

  it("rejects unknown HumanIntentDraft fields instead of ignoring them", () => {
    const intent = { ...intentFixture(), canExecute: true }
    expect(() => validateHumanIntentDraftV1(intent)).toThrow(/unknown, missing, or unclassified/)
  })
})
