import { validateWorkflowProposalV1 } from "./validators"
import type {
  HumanIntentExecutionTruth,
  HumanIntentHumanAttention,
  HumanIntentResultProjectionV1,
  HumanIntentReviewState,
  HumanIntentWorkState,
} from "./types"

function finalOutcomeFor(executionTruth: HumanIntentExecutionTruth) {
  if (executionTruth === "reconciled_success") return "reconciled_success" as const
  if (executionTruth === "reconciled_failure") return "reconciled_failure" as const
  if (executionTruth === "reconciled_uncertain") return "reconciled_uncertain" as const
  return "not_established" as const
}

export function projectHumanIntentResultV1(
  proposalInput: unknown,
  state: {
    workState: HumanIntentWorkState
    executionTruth: HumanIntentExecutionTruth
    reviewState: HumanIntentReviewState
    humanAttention: HumanIntentHumanAttention
  },
): HumanIntentResultProjectionV1 {
  const proposal = validateWorkflowProposalV1(proposalInput)
  return Object.freeze({
    proposalId: proposal.proposalId,
    proposalVersion: proposal.proposalVersion,
    proposalDigest: proposal.proposalDigest,
    workState: state.workState,
    executionTruth: state.executionTruth,
    reviewState: state.reviewState,
    humanAttention: state.humanAttention,
    finalGovernedOutcome: finalOutcomeFor(state.executionTruth),
    finalTruthAuthority: false,
  })
}
