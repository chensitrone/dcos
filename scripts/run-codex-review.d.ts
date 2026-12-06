import type { CourtBoardReviewFinding, CourtBoardReviewSummary, CourtBoardStatus } from "@/lib/types"
import type { RejectionReasonCode } from "@/lib/review/rejection-taxonomy"

export const REJECTION_TAXONOMY: ReadonlyArray<{
  code: RejectionReasonCode
  label: string
  hint: string
}>

export class CodexReviewRunnerError extends Error {
  readonly code: string
  constructor(code: string, message: string, options?: { cause?: unknown })
}

export interface ReviewCliOptions {
  taskId: string
  base: string
  boardPath: string
  reviewerId: string
  timeoutMs: number
  codexBin: string
  dryRun: boolean
  help: boolean
}

export interface ValidatedCodexReviewPayload {
  verdict: "PASS" | "REJECT"
  reasonCodes: RejectionReasonCode[]
  findings: CourtBoardReviewFinding[]
}

export function usageText(): string

export function parseReviewCliArgs(argv: string[]): ReviewCliOptions

export function resolveCodexBin(explicitBin?: string): string

export function validateCodexReviewPayload(rawOutput: unknown): ValidatedCodexReviewPayload

export function buildCodexReviewPrompt(input: {
  task: {
    id: string
    title: string
    projectId: string
    status: CourtBoardStatus
    claimedBy?: string
    nextAction?: string
    body: string
  }
  baseRef: string
  diffText: string
  statusText: string
}): string

export function runCodexReview(
  options: Partial<ReviewCliOptions> & { taskId: string },
  deps?: {
    cwd?: string
    boardPath?: string
    now?: () => Date
    collectGitDiff?: (
      cwd: string,
      baseRef: string,
    ) => Promise<{ effectiveBase: string; statusText: string; diffText: string }>
    invokeCodex?: (params: {
      codexBin: string
      cwd: string
      prompt: string
      timeoutMs: number
    }) => Promise<{ stdout: string; stderr: string }>
  },
): Promise<{
  taskId: string
  status: CourtBoardStatus
  dryRun: boolean
  requiresHumanConfirmation: true
  review: CourtBoardReviewSummary
}>
