import { describe, expect, it } from "vitest"

import { isReviewerRuntime } from "@/lib/review/reviewer-runtime"
import type { AgentRuntime } from "@/lib/types"

function runtime(overrides: Partial<AgentRuntime>): AgentRuntime {
  return {
    officialId: "censorate",
    runtimeName: "Hermes",
    provider: "deepseek",
    model: "DeepSeek V4 Flash",
    interface: "local-agent-workbench",
    role: "review",
    capabilities: ["review"],
    costLevel: "low",
    executionType: "review",
    enabled: true,
    ...overrides,
  }
}

describe("reviewer runtime identity", () => {
  it("recognizes the enabled censorate review role independent of product", () => {
    expect(isReviewerRuntime(runtime({ runtimeName: "Hermes" }))).toBe(true)
    expect(isReviewerRuntime(runtime({
      runtimeName: "Claude Code",
      provider: "claude-code",
      model: "Claude Max",
      interface: "cli",
      costLevel: "high",
    }))).toBe(true)
  })

  it("rejects non-censorate, non-review, and disabled runtimes", () => {
    expect(isReviewerRuntime(runtime({ officialId: "academy", executionType: "analysis" }))).toBe(false)
    expect(isReviewerRuntime(runtime({ executionType: "analysis" }))).toBe(false)
    expect(isReviewerRuntime(runtime({ enabled: false }))).toBe(false)
  })
})
