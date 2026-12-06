import { describe, expect, it } from "vitest"

import {
  buildWorkflowProposalV1,
  classifyHumanIntentAmbiguityV1,
  type HumanIntentDraftV1,
  type HumanIntentContextSnapshotV1,
} from "@/lib/human-intent-workflow"

function draft(overrides: Partial<HumanIntentDraftV1> = {}): HumanIntentDraftV1 {
  return {
    schemaVersion: 1,
    intentId: "intent:i-1",
    sourceRef: "interaction:msg-1",
    sourceKind: "chat",
    sourceActorRef: "human:operator-1",
    capturedAt: "2026-08-31T06:00:00.000Z",
    humanGoal: "Inspect target",
    requestedOutcome: "Verified facts",
    requestedGovernanceVerb: "inspect",
    explicitActions: ["Inspect exact target"],
    explicitConstraints: [],
    explicitExclusions: [],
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
    ...overrides,
  }
}

function context(): HumanIntentContextSnapshotV1 {
  return {
    schemaVersion: 1,
    snapshotRef: "snapshot:ctx-1",
    observedAt: "2026-08-31T06:00:00.000Z",
    targetRefs: ["target:repo"],
    targetStateRefs: ["state:repo-1"],
    authorityRefs: [],
    reviewRefs: [],
    evidenceRefs: [],
    facts: [],
  }
}

describe("human intent proposal and ambiguity classification", () => {
  it("builds an authority-free read-only proposal from explicit Human action", () => {
    const proposal = buildWorkflowProposalV1(draft(), context(), {
      proposalId: "proposal:p-1",
      proposalVersion: 1,
      supersedesProposalRef: null,
      createdAt: "2026-08-31T06:01:00.000Z",
      targetRefs: ["target:repo"],
      existingDcosOwner: "owner:governed-work",
    })

    expect(proposal.steps).toHaveLength(1)
    expect(proposal.steps[0].addedBy).toBe("human_explicit")
    expect(proposal.steps[0].stepClass).toBe("read_only_observation")
    expect(proposal.steps[0].sideEffectClass).toBe("local_read")
    expect(proposal.authorityEffect).toBe("none")
    expect(proposal.taskMutationAuthority).toBe(false)
    expect(proposal.executionAuthority).toBe(false)
    expect(proposal.finalTruthAuthority).toBe(false)
  })

  it("requires clarification for ambiguous continue", () => {
    const candidate = draft({
      requestedGovernanceVerb: "continue",
      referencedTaskRefs: ["task:a", "task:b"],
    })
    const result = classifyHumanIntentAmbiguityV1(candidate)
    expect(result.requiresClarification).toBe(true)
    expect(result.reasons).toContain("continue_requires_one_exact_bounded_target")
  })

  it("classifies production mutation as descriptive risk without granting mutation authority", () => {
    const candidate = draft({
      humanGoal: "Deploy an approved change",
      requestedOutcome: "Deployment requested through governed owner",
      requestedGovernanceVerb: "execute",
      explicitActions: ["Deploy update to production"],
      effectExpectation: "governed_mutation_requested",
      environmentExpectation: "production",
      destructiveExpectation: false,
    })
    const proposal = buildWorkflowProposalV1(candidate, context(), {
      proposalId: "proposal:p-2",
      proposalVersion: 1,
      supersedesProposalRef: null,
      createdAt: "2026-08-31T06:02:00.000Z",
      targetRefs: ["target:repo"],
      existingDcosOwner: "owner:governed-work",
      requiredExistingAuthorityRefs: ["authority:production-write"],
    })

    expect(proposal.steps[0].sideEffectClass).toBe("production_write")
    expect(proposal.steps[0].requiredExistingAuthorityRefs).toEqual(["authority:production-write"])
    expect(proposal.steps[0].requiredHumanDecision).not.toBe("none")
    expect(proposal.taskMutationAuthority).toBe(false)
    expect(proposal.executionAuthority).toBe(false)
  })

  it("fails closed when target identity is absent from caller-supplied context", () => {
    expect(() =>
      buildWorkflowProposalV1(draft(), context(), {
        proposalId: "proposal:p-3",
        proposalVersion: 1,
        supersedesProposalRef: null,
        createdAt: "2026-08-31T06:03:00.000Z",
        targetRefs: ["target:other"],
        existingDcosOwner: "owner:governed-work",
      }),
    ).toThrow(/not present in the caller-supplied context snapshot/)
  })
})
