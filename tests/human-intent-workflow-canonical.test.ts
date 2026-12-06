import { describe, expect, it } from "vitest"

import {
  canonicalizeWorkflowProposalV1,
  computeCanonicalProposalDigestV1,
  type WorkflowProposalV1,
} from "@/lib/human-intent-workflow"

function fixture(): WorkflowProposalV1 {
  const proposal: WorkflowProposalV1 = {
    schemaVersion: 1,
    proposalId: "proposal:p-1",
    proposalVersion: 1,
    intentRef: "intent:i-1",
    supersedesProposalRef: null,
    createdAt: "2026-08-31T06:00:00.000Z",
    summary: "Inspect repository state",
    expectedHumanOutcome: "A verified read-only explanation",
    steps: [
      {
        stepId: "step:s-1",
        ordinal: 1,
        title: "Inspect",
        purpose: "Inspect the exact target",
        stepClass: "read_only_observation",
        expectedOutput: "Observed non-authoritative facts",
        targetRefs: ["target:repo", "target:task"],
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
    assumptions: ["Target identity is explicit"],
    unresolvedQuestions: [],
    targetRefs: ["target:task", "target:repo"],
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

describe("CanonicalProposalDigestV1", () => {
  it("is deterministic and domain-stable for the same canonical A semantics", () => {
    const proposal = fixture()
    expect(computeCanonicalProposalDigestV1(proposal)).toBe(proposal.proposalDigest)
    expect(canonicalizeWorkflowProposalV1(proposal)).toBe(canonicalizeWorkflowProposalV1(structuredClone(proposal)))
  })

  it("changes when A semantics change", () => {
    const proposal = fixture()
    const changed = {
      ...proposal,
      expectedHumanOutcome: "A different Human-approved outcome",
    }
    expect(computeCanonicalProposalDigestV1(changed)).not.toBe(proposal.proposalDigest)
  })

  it("does not change for B-only presentation fields", () => {
    const proposal = fixture()
    const changed = {
      ...proposal,
      createdAt: "2026-08-31T07:00:00.000Z",
      summary: "Cosmetic summary",
      steps: proposal.steps.map((step) => ({ ...step, title: "Cosmetic title" })),
    }
    expect(computeCanonicalProposalDigestV1(changed)).toBe(proposal.proposalDigest)
  })

  it("does not freeze C currentness snapshots into the digest", () => {
    const proposal = fixture()
    const changed = {
      ...proposal,
      observedContextRef: "snapshot:ctx-2",
      observedTargetStateRefs: ["state:repo-2"],
      observedAt: "2026-08-31T08:00:00.000Z",
    }
    expect(computeCanonicalProposalDigestV1(changed)).toBe(proposal.proposalDigest)
  })

  it("canonicalizes set-like target ordering but preserves ordered assumptions", () => {
    const proposal = fixture()
    const targetReordered = {
      ...proposal,
      targetRefs: [...proposal.targetRefs].reverse(),
      steps: proposal.steps.map((step) => ({ ...step, targetRefs: [...step.targetRefs].reverse() })),
    }
    expect(computeCanonicalProposalDigestV1(targetReordered)).toBe(proposal.proposalDigest)

    const assumptionChanged = {
      ...proposal,
      assumptions: ["First", "Second"],
    }
    const assumptionReordered = {
      ...proposal,
      assumptions: ["Second", "First"],
    }
    expect(computeCanonicalProposalDigestV1(assumptionChanged)).not.toBe(
      computeCanonicalProposalDigestV1(assumptionReordered),
    )
  })
})
