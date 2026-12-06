import { describe, expect, it } from "vitest"

import {
  computeCanonicalProposalDigestV1,
  projectHumanIntentResultV1,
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
    expectedHumanOutcome: "Observed facts",
    steps: [
      {
        stepId: "step:s-1",
        ordinal: 1,
        title: "Inspect",
        purpose: "Inspect exact state",
        stepClass: "read_only_observation",
        expectedOutput: "Facts",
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

describe("human intent result projection", () => {
  it("does not promote runtime/provider reported success into Final Truth", () => {
    const projection = projectHumanIntentResultV1(proposalFixture(), {
      workState: "running",
      executionTruth: "reported_success",
      reviewState: "pending",
      humanAttention: "reconciliation_required",
    })
    expect(projection.finalGovernedOutcome).toBe("not_established")
    expect(projection.finalTruthAuthority).toBe(false)
  })

  it("projects caller-supplied reconciled success without gaining Final Truth authority", () => {
    const projection = projectHumanIntentResultV1(proposalFixture(), {
      workState: "controlled_closed",
      executionTruth: "reconciled_success",
      reviewState: "pass",
      humanAttention: "none",
    })
    expect(projection.finalGovernedOutcome).toBe("reconciled_success")
    expect(projection.finalTruthAuthority).toBe(false)
  })

  it("keeps review PASS separate from Human attention and work state", () => {
    const projection = projectHumanIntentResultV1(proposalFixture(), {
      workState: "blocked",
      executionTruth: "not_started",
      reviewState: "pass",
      humanAttention: "decision_required",
    })
    expect(projection.reviewState).toBe("pass")
    expect(projection.workState).toBe("blocked")
    expect(projection.humanAttention).toBe("decision_required")
    expect(projection.finalGovernedOutcome).toBe("not_established")
  })
})
