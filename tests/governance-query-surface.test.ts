import { existsSync } from "node:fs"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createGovernanceQueryGetHandler } from "@/app/api/governance-query/handler"
import { GOVERNANCE_QUESTIONS, type GovernanceAnswer, type GovernanceQuery } from "@/lib/governance-query"
import { createProductionGovernanceQueryEngine } from "@/lib/governance-query/runtime"

const TOKEN = "operator-token"

function request(params: Record<string, string>, token?: string) {
  const url = new URL("http://localhost/api/governance-query")
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  const headers = new Headers()
  if (token) headers.set("x-dcos-token", token)
  return new NextRequest(url, { headers })
}

function answer(query: GovernanceQuery): GovernanceAnswer {
  return {
    executionId: query.executionId,
    question: query.question,
    status: "GAP",
    answerCode: "TEST_GAP",
    summary: "test",
    evidencePath: { nodes: [], edges: [], evidenceRefs: [] },
    trust: { basis: "insufficient", statement: "test", limits: ["test limit"], finalTruthAuthority: false },
    gaps: [{ code: "TEST_GAP", detail: "test" }],
    finalTruthAuthority: false,
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("P3 execution explanation surface", () => {
  it("requires operator authentication and remains GET-only", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    const engine = { query: vi.fn(async (query: GovernanceQuery) => answer(query)) }
    const denied = await createGovernanceQueryGetHandler(engine)(request({ executionId: "exec-1", question: "why_allowed" }))
    expect(denied.status).toBe(401)
    expect(engine.query).not.toHaveBeenCalled()

    const allowed = await createGovernanceQueryGetHandler(engine)(request({ executionId: "exec-1", question: "why_allowed" }, TOKEN))
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({
      answer: { executionId: "exec-1", question: "why_allowed", finalTruthAuthority: false },
      authority: {
        mode: "read_only_explanation",
        canCreateExecution: false,
        canChangeBoardStatus: false,
        canRunReviewer: false,
        canInvokeProvider: false,
        canMutateScheduler: false,
        canFinalize: false,
        finalTruthAuthority: false,
      },
    })
  })

  it("validates executionId, question, and capability without invoking the engine", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    const engine = { query: vi.fn(async (query: GovernanceQuery) => answer(query)) }
    const handler = createGovernanceQueryGetHandler(engine)

    expect((await handler(request({ question: "why_allowed" }, TOKEN))).status).toBe(400)
    expect((await handler(request({ executionId: "exec-1", question: "invented" }, TOKEN))).status).toBe(400)
    expect((await handler(request({ executionId: "exec-1", question: "why_allowed", capability: "shell" }, TOKEN))).status).toBe(400)
    expect(engine.query).not.toHaveBeenCalled()
  })

  it("passes only the bounded canonical query to the existing engine", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    const engine = { query: vi.fn(async (query: GovernanceQuery) => answer(query)) }
    const response = await createGovernanceQueryGetHandler(engine)(request({ executionId: "  exec-2  ", question: "within_authority", capability: "  filesystem.read  " }, TOKEN))
    expect(response.status).toBe(200)
    expect(engine.query).toHaveBeenCalledWith({ executionId: "exec-2", question: "within_authority", capability: "filesystem.read" })
  })

  it("reads an absent production graph as explicit GAP without creating storage", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "dcos-governance-query-runtime-"))
    const graphRoot = path.join(projectRoot, "data", "evidence_graph")
    const engine = createProductionGovernanceQueryEngine(projectRoot)
    const result = await engine.query({ executionId: "missing-execution", question: "why_allowed" })
    expect(result.status).toBe("GAP")
    expect(result.finalTruthAuthority).toBe(false)
    expect(existsSync(graphRoot)).toBe(false)
  })

  it("wires all seven questions into a canonical UI and exposes no mutating route", async () => {
    const route = await readFile(path.join(process.cwd(), "app", "api", "governance-query", "route.ts"), "utf8")
    const handler = await readFile(path.join(process.cwd(), "app", "api", "governance-query", "handler.ts"), "utf8")
    const runtime = await readFile(path.join(process.cwd(), "lib", "governance-query", "runtime.ts"), "utf8")
    const page = await readFile(path.join(process.cwd(), "app", "executions", "execution-explanation-workspace.tsx"), "utf8")
    const sidebar = await readFile(path.join(process.cwd(), "components", "app-sidebar.tsx"), "utf8")

    expect(route).toContain("GET")
    expect(route).not.toMatch(/\bPOST\b|\bPUT\b|\bPATCH\b|\bDELETE\b/)
    expect(handler).toContain("checkDcosOperatorAccess")
    expect(handler).not.toContain("court-board-store")
    expect(handler).not.toContain("execution-dispatch")
    expect(handler).not.toContain("review-orchestrator")
    expect(handler).not.toContain("provider")
    expect(handler).not.toContain("scheduler")
    expect(runtime).toContain('"data", "evidence_graph"')
    expect(runtime).not.toContain("EvidenceGraphProjector")
    for (const question of GOVERNANCE_QUESTIONS) expect(page).toContain(`value: "${question}"`)
    expect(page).toContain("finalTruthAuthority")
    expect(page).toContain("Explicit GAPs")
    expect(sidebar).toContain('href: "/executions"')
  })
})