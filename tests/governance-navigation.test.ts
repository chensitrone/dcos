import { describe, expect, it } from "vitest"

import { buildGovernanceSurfaceLinks, executionExplanationHref } from "@/lib/governance-navigation"

describe("P3 governance navigation contracts", () => {
  it("builds explicit task/ticket/execution deep links without changing identifier domains", () => {
    const links = buildGovernanceSurfaceLinks({
      taskId: "TASK A/1",
      ticketId: "TICKET B/2",
      executionId: "EXEC C/3",
      capability: "repo:read",
    })
    expect(links.find((link) => link.id === "court_board")?.href).toBe("/court-board?taskId=TICKET+B%2F2")
    expect(links.find((link) => link.id === "review_queue")?.href).toBe("/court-board?taskId=TICKET+B%2F2#review-queue")
    expect(links.find((link) => link.id === "decision_ledger")?.href).toBe("/decisions?ticketId=TICKET+B%2F2#operational-ledger")
    expect(links.find((link) => link.id === "execution_explanation")?.href).toBe("/executions?executionId=EXEC+C%2F3&capability=repo%3Aread")
    expect(links.find((link) => link.id === "task_authority")?.href).toBe("/tasks?taskId=TASK+A%2F1")
  })

  it("does not infer ticketId from taskId for the Decision Ledger", () => {
    const links = buildGovernanceSurfaceLinks({ taskId: "TASK-ONLY" })
    expect(links.find((link) => link.id === "decision_ledger")?.href).toBe("/decisions#operational-ledger")
    expect(links.find((link) => link.id === "task_authority")?.href).toBe("/tasks?taskId=TASK-ONLY")
  })

  it("does not infer taskId from ticketId for the Task Authority surface", () => {
    const links = buildGovernanceSurfaceLinks({ ticketId: "TICKET-ONLY" })
    expect(links.find((link) => link.id === "task_authority")?.href).toBe("/tasks")
    expect(links.find((link) => link.id === "court_board")?.href).toBe("/court-board?taskId=TICKET-ONLY")
  })

  it("keeps surface authority roles distinct", () => {
    const roles = Object.fromEntries(buildGovernanceSurfaceLinks().map((link) => [link.id, link.authority]))
    expect(roles).toEqual({
      court_board: "authoritative_state",
      review_queue: "read_only_projection",
      decision_ledger: "operational_record",
      execution_explanation: "evidence_explanation",
      task_authority: "compatibility_view",
    })
  })

  it("creates a shareable execution URL only from an explicit executionId", () => {
    expect(executionExplanationHref("EXEC-1", "repo:read")).toBe("/executions?executionId=EXEC-1&capability=repo%3Aread")
  })
})
