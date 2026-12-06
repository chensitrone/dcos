import type { AgentRuntime } from "@/lib/types"

export function isReviewerRuntime(runtime: AgentRuntime | null | undefined): boolean {
  return Boolean(
    runtime
    && runtime.enabled === true
    && runtime.officialId === "censorate"
    && runtime.executionType === "review",
  )
}
