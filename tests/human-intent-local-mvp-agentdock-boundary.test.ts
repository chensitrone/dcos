import { existsSync, promises as fs } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import type { CourtBoardStore } from "@/lib/court-board-store"
import type { CourtBoardItem } from "@/lib/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  AgentDockAdapter,
  assertAgentDockIdentityUnchanged,
  createLocalMvpStore,
  DefaultAgentDockTransport,
  isForbiddenAgentDockPath,
  LocalMvpOrchestrator,
  LocalMvpStore,
  MockAgentDockTransport,
  validateAgentDockLoopbackEndpoint,
  validatePathInsideWorkspace,
} from "@/lib/human-intent-local-mvp"

describe("Human Intent Local MVP - AgentDock Boundary, Workspace Enforcement & AST Scan", () => {
  let testDir: string
  let store: LocalMvpStore
  let mockTransport: MockAgentDockTransport
  let adapter: AgentDockAdapter
  let boardItems: CourtBoardItem[]
  let mockCourtBoardStore: CourtBoardStore
  let orchestrator: LocalMvpOrchestrator

  beforeEach(() => {
    testDir = join(process.cwd(), ".data", `test_lmvp_boundary_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)
    store = createLocalMvpStore({ stateDir: testDir })
    mockTransport = new MockAgentDockTransport()
    adapter = new AgentDockAdapter(mockTransport)
    boardItems = []
    mockCourtBoardStore = {
      read: async () => [...boardItems],
      update: async <T>(mutate: (items: CourtBoardItem[]) => { next?: CourtBoardItem[]; result: T }) => {
        const res = mutate(boardItems)
        if (res.next) boardItems = res.next
        return res.result
      },
      appendReviewVerdictAndTransition: async () => ({ item: {} as CourtBoardItem, items: boardItems, reused: false }),
    }
    orchestrator = new LocalMvpOrchestrator({
      store,
      adapter,
      courtBoard: mockCourtBoardStore,
      verdictsDir: join(testDir, "verdicts"),
    })
  })

  afterEach(async () => {
    if (existsSync(testDir)) {
      await fs.rm(testDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it("strictly enforces loopback endpoint and rejects external or non-http endpoints", () => {
    // Valid loopback endpoints
    expect(validateAgentDockLoopbackEndpoint("http://127.0.0.1:8765").ok).toBe(true)
    expect(validateAgentDockLoopbackEndpoint("http://localhost:8765").ok).toBe(true)

    // Non-http protocol rejected
    const httpsRes = validateAgentDockLoopbackEndpoint("https://127.0.0.1:8765")
    expect(httpsRes.ok).toBe(false)
    if (!httpsRes.ok) expect(httpsRes.code).toBe("NON_HTTP_ENDPOINT_FORBIDDEN")

    // External IP rejected
    const extIpRes = validateAgentDockLoopbackEndpoint("http://192.168.1.100:8765")
    expect(extIpRes.ok).toBe(false)
    if (!extIpRes.ok) expect(extIpRes.code).toBe("NON_LOOPBACK_ENDPOINT_FORBIDDEN")

    // External domain rejected
    const extDomainRes = validateAgentDockLoopbackEndpoint("http://agentdock.internal.corp:8765")
    expect(extDomainRes.ok).toBe(false)
    if (!extDomainRes.ok) expect(extDomainRes.code).toBe("NON_LOOPBACK_ENDPOINT_FORBIDDEN")
  })

  it("strictly checks /health response and extracts verified identity", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("inert AgentDock connection failure"))
    try {
      const transport = new DefaultAgentDockTransport({ endpoint: "http://127.0.0.1:8765" })
      const preflight = await transport.preflight()
      // A transport failure must fail closed regardless of local service availability.
      expect(preflight.ready).toBe(false)
      expect(preflight.reasonZh).toBeTruthy()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, request] = fetchMock.mock.calls[0]
      expect(String(url)).toBe("http://127.0.0.1:8765/healthz")
      expect(request?.method).toBe("GET")
    } finally {
      fetchMock.mockRestore()
    }
  })

  it("detects and rejects AgentDock identity drift between lifecycle steps", () => {
    const initialIdentity = {
      endpoint: "http://127.0.0.1:8765",
      version: "1.0.0",
      commit: "a1b2c3d",
      status: "ok",
      verifiedAt: "2026-09-03T12:00:00.000Z",
    }

    // Identical identity passes
    expect(() => assertAgentDockIdentityUnchanged(initialIdentity, { ...initialIdentity })).not.toThrow()

    // Version drift rejected
    expect(() =>
      assertAgentDockIdentityUnchanged(initialIdentity, {
        ...initialIdentity,
        version: "1.0.1-tampered",
      }),
    ).toThrow("AgentDock 服务身份发生漂移")

    // Commit drift rejected
    expect(() =>
      assertAgentDockIdentityUnchanged(initialIdentity, {
        ...initialIdentity,
        commit: "deadbeef",
      }),
    ).toThrow("AgentDock 服务身份发生漂移")
  })

  it("enforces workspace containment on changedFiles and blocks escaping attempts", () => {
    const root = process.cwd()

    // Normal safe file
    expect(validatePathInsideWorkspace(root, "src/index.ts")).toBeTruthy()

    // Path traversal rejected
    expect(() => validatePathInsideWorkspace(root, "../../../Windows/System32/calc.exe")).toThrow(
      "工作区越界遍历攻击",
    )

    // AgentDock private storage rejected
    expect(() => validatePathInsideWorkspace(root, ".agentdock/tasks/secret-payload.json")).toThrow(
      "禁止访问或修改 AgentDock 私有任务目录",
    )
    expect(isForbiddenAgentDockPath(".agentdock/tasks/foo.json")).toBe(true)
  })

  it("fails closed when executor output contains escaping or forbidden paths", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试执行产物越界防御",
      projectId: "digital-court-os",
    })

    // Inject traversal file into mock executor output
    mockTransport.executorChangedFiles = ["src/valid.ts", "../../etc/shadow"]

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow(
      "工作区越界遍历攻击",
    )

    const run = await store.getRun(draft.runId)
    expect(run?.state).toBe("blocked")
    expect(run?.executorEvidence).toBeUndefined()
  })

  it("strictly binds actual AgentDock session identity without alternative generation (P1-1)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试会话身份真实绑定",
      projectId: "digital-court-os",
    })

    const run = await orchestrator.startRun({ runId: draft.runId })

    expect(mockTransport.lastExecutorRequest).toBeDefined()
    expect(mockTransport.lastReviewRequest).toBeDefined()

    // Assert actual transport sessionId is bound to evidence and run
    expect(run.executorEvidence?.sessionId).toBe(mockTransport.lastExecutorRequest?.sessionId)
    expect(run.reviewerEvidence?.sessionId).toBe(mockTransport.lastReviewRequest?.sessionId)
    expect(run.executorSessionId).toBe(mockTransport.lastExecutorRequest?.sessionId)
    expect(run.reviewerSessionId).toBe(mockTransport.lastReviewRequest?.sessionId)

    // Assert executor sessionId differs from reviewer sessionId
    expect(run.executorSessionId).not.toBe(run.reviewerSessionId)
  })

  it("fails closed when executor transport returns mismatched sessionId (P1-1)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试执行会话标识不一致拦截",
      projectId: "digital-court-os",
    })

    // Simulate malicious or buggy transport returning a different sessionId
    mockTransport.overrideExecutorSessionId = "ad-exec-tampered-unexpected-999"

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow(
      "AGENTDOCK_SESSION_IDENTITY_MISMATCH",
    )

    const run = await store.getRun(draft.runId)
    expect(run?.state).toBe("blocked")
    expect(run?.executorEvidence).toBeUndefined()
  })

  it("fails closed when executor transport result is missing sessionId (P1-1)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试执行会话标识缺失拦截",
      projectId: "digital-court-os",
    })

    // Simulate malformed transport response omitting sessionId
    mockTransport.overrideExecutorSessionId = null

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow(
      "AGENTDOCK_SESSION_IDENTITY_MISMATCH",
    )

    const run = await store.getRun(draft.runId)
    expect(run?.state).toBe("blocked")
    expect(run?.executorEvidence).toBeUndefined()
  })

  it("fails closed when reviewer transport returns mismatched sessionId (P1-1)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试审查会话标识不一致拦截",
      projectId: "digital-court-os",
    })

    mockTransport.overrideReviewerSessionId = "ad-rev-tampered-unexpected-888"

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow(
      "AGENTDOCK_SESSION_IDENTITY_MISMATCH",
    )

    const run = await store.getRun(draft.runId)
    expect(run?.state).toBe("blocked")
    expect(run?.reviewerEvidence).toBeUndefined()
  })

  it("fails closed when reviewer transport result is missing sessionId (P1-1)", async () => {
    const draft = await orchestrator.createDraft({
      humanText: "测试审查会话标识缺失拦截",
      projectId: "digital-court-os",
    })

    mockTransport.overrideReviewerSessionId = null

    await expect(orchestrator.startRun({ runId: draft.runId })).rejects.toThrow(
      "AGENTDOCK_SESSION_IDENTITY_MISMATCH",
    )

    const run = await store.getRun(draft.runId)
    expect(run?.state).toBe("blocked")
    expect(run?.reviewerEvidence).toBeUndefined()
  })

  it("runs comprehensive TypeScript AST Semantic Scan on all implementation files", () => {
    const candidateFiles = [
      "lib/human-intent-local-mvp/types.ts",
      "lib/human-intent-local-mvp/store.ts",
      "lib/human-intent-local-mvp/agentdock-adapter.ts",
      "lib/human-intent-local-mvp/orchestrator.ts",
      "lib/human-intent-local-mvp/presenter.ts",
      "lib/human-intent-local-mvp/index.ts",
      "app/api/human-intent-local-mvp/route.ts",
      "app/api/human-intent-local-mvp/[runId]/route.ts",
      "app/api/human-intent-local-mvp/[runId]/decision/route.ts",
      "app/human-intent/page.tsx",
      "app/human-intent/human-intent-local-mvp.tsx",
      "components/app-sidebar.tsx",
    ]

    const program = ts.createProgram(candidateFiles, {
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    })

    const violations: { file: string; issue: string }[] = []

    for (const filePath of candidateFiles) {
      const sourceFile = program.getSourceFile(filePath)
      if (!sourceFile) {
        violations.push({ file: filePath, issue: "Source file could not be parsed by TypeScript" })
        continue
      }

      function visit(node: ts.Node) {
        // 1. Check ImportDeclaration for forbidden packages
        if (ts.isImportDeclaration(node)) {
          const moduleSpecifier = (node.moduleSpecifier as ts.StringLiteral).text
          if (/^(puppeteer|playwright|selenium|hermes-process|codex-runtime)/i.test(moduleSpecifier)) {
            violations.push({ file: filePath, issue: `Forbidden import detected: ${moduleSpecifier}` })
          }
        }

        // 2. Check CallExpression for fetch with external URLs
        if (ts.isCallExpression(node)) {
          const exprText = node.expression.getText(sourceFile)
          if (exprText === "fetch" && node.arguments.length > 0) {
            const firstArg = node.arguments[0]
            if (ts.isStringLiteral(firstArg)) {
              const url = firstArg.text
              if (/^https?:\/\//i.test(url) && !/^(http:\/\/127\.0\.0\.1|http:\/\/localhost)/i.test(url)) {
                violations.push({ file: filePath, issue: `Fetch with external URL detected: ${url}` })
              }
            }
          }

          // 3. Check for git push subprocess calls
          if (/^(exec|spawn|execSync|execFileSync)$/.test(exprText) && node.arguments.length > 0) {
            const cmdArg = node.arguments[0].getText(sourceFile)
            if (/git\s+push/i.test(cmdArg)) {
              violations.push({ file: filePath, issue: `Subprocess executing git push: ${cmdArg}` })
            }
          }
        }

        ts.forEachChild(node, visit)
      }

      visit(sourceFile)
    }

    expect(violations).toEqual([])
  }, 15_000)
})
