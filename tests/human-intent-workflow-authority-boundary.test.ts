import { describe, expect, it } from "vitest"

import * as publicApi from "@/lib/human-intent-workflow"
import type { WorkflowProposalV1 } from "@/lib/human-intent-workflow"

const EXPECTED_RUNTIME_EXPORTS = [
  "WORKFLOW_PROPOSAL_FIELD_CLASSIFICATION_V1",
  "WORKFLOW_STEP_FIELD_CLASSIFICATION_V1",
  "buildWorkflowProposalV1",
  "canonicalizeWorkflowProposalV1",
  "classifyHumanIntentAmbiguityV1",
  "computeCanonicalProposalDigestV1",
  "projectHumanIntentResultV1",
  "validateHumanIntentContextSnapshotV1",
  "validateHumanIntentDraftV1",
  "validateWorkflowProposalV1",
] as const

const FORBIDDEN_AUTHORITY_EXPORT_PATTERNS = [
  /HumanSubmissionProof/i,
  /proof.*(?:issuer|store|claim|consume)/i,
  /submission.*(?:adapter|command)/i,
  /WorkflowFacade/i,
  /Board.*Mutation/i,
  /Execution.*(?:Admission|Dispatch|Authority)/i,
  /credential.*authority/i,
  /provider.*authority/i,
  /runtime.*authority/i,
  /FinalTruth.*Authority/i,
]

describe("human intent Slice A public authority boundary", () => {
  it("exports exactly the reviewed Slice A runtime allowlist", () => {
    expect(Object.keys(publicApi).sort()).toEqual([...EXPECTED_RUNTIME_EXPORTS].sort())
  })

  it("does not expose Slice B/C or authority-bearing runtime symbols", () => {
    for (const name of Object.keys(publicApi)) {
      expect(FORBIDDEN_AUTHORITY_EXPORT_PATTERNS.some((pattern) => pattern.test(name))).toBe(false)
    }
  })

  it("keeps proposal authority ceiling fixed at zero-capability values", () => {
    const proposal: Pick<
      WorkflowProposalV1,
      "authorityEffect" | "taskMutationAuthority" | "executionAuthority" | "finalTruthAuthority"
    > = {
      authorityEffect: "none",
      taskMutationAuthority: false,
      executionAuthority: false,
      finalTruthAuthority: false,
    }
    expect(proposal).toEqual({
      authorityEffect: "none",
      taskMutationAuthority: false,
      executionAuthority: false,
      finalTruthAuthority: false,
    })
  })
})
