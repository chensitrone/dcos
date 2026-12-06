export type GovernanceSurfaceId = "court_board" | "review_queue" | "decision_ledger" | "execution_explanation" | "task_authority"

export type GovernanceNavigationContext = {
  taskId?: string
  ticketId?: string
  executionId?: string
  capability?: string
}

export type GovernanceSurfaceLink = {
  id: GovernanceSurfaceId
  label: string
  href: string
  authority: "authoritative_state" | "read_only_projection" | "operational_record" | "evidence_explanation" | "compatibility_view"
}

function withParams(pathname: string, params: Record<string, string | undefined>, hash?: string): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    const normalized = value?.trim()
    if (normalized) search.set(key, normalized)
  }
  const query = search.toString()
  return `${pathname}${query ? `?${query}` : ""}${hash ?? ""}`
}

export function buildGovernanceSurfaceLinks(context: GovernanceNavigationContext = {}): GovernanceSurfaceLink[] {
  const boardFocus = context.ticketId?.trim() || context.taskId?.trim() || undefined
  return [
    {
      id: "court_board",
      label: "Court Board",
      href: withParams("/court-board", { taskId: boardFocus }),
      authority: "authoritative_state",
    },
    {
      id: "review_queue",
      label: "Review Queue",
      href: withParams("/court-board", { taskId: boardFocus }, "#review-queue"),
      authority: "read_only_projection",
    },
    {
      id: "decision_ledger",
      label: "Decision Ledger",
      href: withParams("/decisions", { ticketId: context.ticketId }, "#operational-ledger"),
      authority: "operational_record",
    },
    {
      id: "execution_explanation",
      label: "Execution Explanation",
      href: withParams("/executions", { executionId: context.executionId, capability: context.capability }),
      authority: "evidence_explanation",
    },
    {
      id: "task_authority",
      label: "Task Authority",
      href: withParams("/tasks", { taskId: context.taskId }),
      authority: "compatibility_view",
    },
  ]
}

export function executionExplanationHref(executionId: string, capability?: string): string {
  return withParams("/executions", { executionId, capability })
}
