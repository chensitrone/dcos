import { describe, expect, it } from "vitest"

import {
  WORKFLOW_PROPOSAL_FIELD_CLASSIFICATION_V1,
  WORKFLOW_STEP_FIELD_CLASSIFICATION_V1,
  type ProposalFieldClassification,
} from "@/lib/human-intent-workflow"
import { assertHumanIntentWorkflowClassificationCoverageV1 } from "@/lib/human-intent-workflow/classification"

describe("human intent workflow exhaustive classification", () => {
  it("covers WorkflowProposalV1 24/24 with A19/B2/C3", () => {
    expect(() => assertHumanIntentWorkflowClassificationCoverageV1()).not.toThrow()
    const values = Object.values(WORKFLOW_PROPOSAL_FIELD_CLASSIFICATION_V1)
    expect(Object.keys(WORKFLOW_PROPOSAL_FIELD_CLASSIFICATION_V1)).toHaveLength(24)
    expect(values.filter((value) => value === "A")).toHaveLength(19)
    expect(values.filter((value) => value === "B")).toHaveLength(2)
    expect(values.filter((value) => value === "C")).toHaveLength(3)
  })

  it("covers WorkflowStepV1 19/19 with A18/B1/C0", () => {
    const values: ProposalFieldClassification[] = Object.values(WORKFLOW_STEP_FIELD_CLASSIFICATION_V1)
    expect(Object.keys(WORKFLOW_STEP_FIELD_CLASSIFICATION_V1)).toHaveLength(19)
    expect(values.filter((value) => value === "A")).toHaveLength(18)
    expect(values.filter((value) => value === "B")).toHaveLength(1)
    expect(values.filter((value) => value === "C")).toHaveLength(0)
  })

  it("has no missing, extra, duplicate, unclassified, or multiply-classified runtime rows", () => {
    const combined = [
      ...Object.entries(WORKFLOW_PROPOSAL_FIELD_CLASSIFICATION_V1).map(([field, cls]) => [`proposal:${field}`, cls]),
      ...Object.entries(WORKFLOW_STEP_FIELD_CLASSIFICATION_V1).map(([field, cls]) => [`step:${field}`, cls]),
    ]
    expect(combined).toHaveLength(43)
    expect(new Set(combined.map(([field]) => field)).size).toBe(43)
    expect(combined.every(([, cls]) => cls === "A" || cls === "B" || cls === "C")).toBe(true)
  })
})
