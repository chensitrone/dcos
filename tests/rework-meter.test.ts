import { afterEach, describe, expect, it, vi } from "vitest"

import {
  buildReworkMeter,
  computeElapsedMs,
  countBlockingFindings,
  countPriorReturnRounds,
  DEFAULT_MAX_REVIEW_ROUNDS,
  formatReworkMeterLine,
  resolveMaxReviewRounds,
} from "@/lib/review/rework-meter"
import type { ReviewVerdict } from "@/lib/review/types"
import type { CourtBoardItem } from "@/lib/types"

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("rework-meter pure helpers", () => {
  it("resolves maxReviewRounds from explicit config, env, or default", () => {
    expect(resolveMaxReviewRounds(5)).toBe(5)
    expect(resolveMaxReviewRounds(0)).toBe(DEFAULT_MAX_REVIEW_ROUNDS)
    vi.stubEnv("DCOS_MAX_REVIEW_ROUNDS", "4")
    expect(resolveMaxReviewRounds()).toBe(4)
    vi.stubEnv("DCOS_MAX_REVIEW_ROUNDS", "invalid")
    expect(resolveMaxReviewRounds()).toBe(DEFAULT_MAX_REVIEW_ROUNDS)
  })

  it("counts prior return rounds, blocking findings, and elapsedMs deterministically", () => {
    const item: Pick<CourtBoardItem, "comments" | "claimedAt" | "createdAt" | "lastReview"> = {
      createdAt: "2026-12-14T10:00:00+08:00",
      claimedAt: "2026-12-14T10:05:00+08:00",
      comments: [
        { ts: "2026-12-14T10:06:00+08:00", role: "工部", type: "汇报", body: "提交" },
        { ts: "2026-12-14T10:07:00+08:00", role: "御史台", type: "审核", verdict: "打回", body: "R1" },
        { ts: "2026-12-14T10:08:00+08:00", role: "御史台", type: "审核", verdict: "通过", body: "PASS" },
      ],
      lastReview: {
        verdict: "REJECT",
        reasonCodes: ["missing_verification"],
        findings: [
          { file: "lib/a.ts", line: 10, severity: "critical", issue: "missing lock" },
          { file: "lib/b.ts", line: 20, severity: "high", issue: "unbounded loop" },
          { file: "lib/c.ts", line: null, severity: "low", issue: "typo" },
        ],
        reviewerId: "codex-reviewer",
        reviewedAt: "2026-12-14T10:07:00+08:00",
        requiresHumanConfirmation: true,
      },
    }

    expect(countPriorReturnRounds(item.comments)).toBe(1)
    expect(countBlockingFindings({ findings: item.lastReview?.findings })).toEqual({ blocking: 2, total: 3 })
    expect(computeElapsedMs(item, new Date("2026-12-14T10:10:12+08:00"))).toBe(312_000)

    const meter = buildReworkMeter({
      item,
      now: new Date("2026-12-14T10:10:12+08:00"),
      maxReviewRounds: 3,
      budget: {
        currency: "USD",
        maximumMicrousd: "1000000",
        remainingMicrousd: "750000",
      },
    })
    expect(meter).toEqual({
      round: 1,
      maxReviewRounds: 3,
      remainingRounds: 2,
      exhausted: false,
      elapsedMs: 312_000,
      blockingFindingsCount: 2,
      totalFindingsCount: 3,
      budget: {
        currency: "USD",
        maximumMicrousd: "1000000",
        remainingMicrousd: "750000",
      },
    })
    expect(formatReworkMeterLine(meter)).toBe(
      "[Meter] round=1/3 (remaining=2) | elapsed=5m12s | blocking=2/3 | budget=$0.75/$1.00",
    )
  })

  it("counts high risks and requiredFixes from ReviewVerdict and marks exhausted at limit", () => {
    const verdict: ReviewVerdict = {
      schemaVersion: 1,
      snapshotId: "snap-1",
      verdict: "needs-revision",
      summary: "fix required",
      evidence: [],
      risks: [
        { severity: "high", finding: "race condition" },
        { severity: "medium", finding: "verbose log" },
      ],
      requiredFixes: ["add lock"],
      suggestions: [],
    }
    const meter = buildReworkMeter({
      item: {
        createdAt: "2026-12-14T10:00:00+08:00",
        comments: [],
      },
      now: new Date("2026-12-14T10:00:45+08:00"),
      maxReviewRounds: 2,
      roundOverride: 2,
      verdict,
    })
    expect(meter.exhausted).toBe(true)
    expect(meter.remainingRounds).toBe(0)
    expect(meter.blockingFindingsCount).toBe(2)
    expect(meter.totalFindingsCount).toBe(3)
    expect(formatReworkMeterLine(meter)).toContain("round=2/2 (remaining=0, EXHAUSTED)")
  })
})
