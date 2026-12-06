import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createDecisionApprovalHandler } from "@/app/api/court-board/decision-approval/handler"
import { createCourtBoardPostHandler } from "@/app/api/court-board/handler"
import { createCourtBoardStore } from "@/lib/court-board-store"
import { createDecisionApprovalService, decisionProposalDigest } from "@/lib/decision-approval"
import type { DecisionApprovalInput } from "@/lib/decision-approval"
import type { CourtBoardItem } from "@/lib/types"
import { DcosService } from "../plugins/dcos/mcp-server/src/service"
import { FakeDcosApi } from "../plugins/dcos/mcp-server/tests/fixtures"

function proposal(overrides: Partial<CourtBoardItem> = {}): CourtBoardItem {
  return { id: "DECISION-1", threadId: "THREAD-1", projectId: "digital-court-os", project: "DCOS",
    fromOfficialId: "workshop", toOfficialId: "secretariat", type: "question", status: "needs_human",
    title: "文档任务", body: "仅修改使用说明", createdAt: "2026-10-09T12:00:00+08:00",
    updatedAt: "2026-10-09T12:00:00+08:00", comments: [], ...overrides }
}
function input(item = proposal()): DecisionApprovalInput {
  return { decisionId: item.id, verdict: "approve", expectedUpdatedAt: item.updatedAt,
    proposalDigest: decisionProposalDigest(item), rationale: "范围明确", idempotencyKey: "APPROVAL-1", confirm: true }
}
function request(body: unknown, headers: Record<string, string> = { "x-dcos-token": "fixture-operator" }) {
  return new NextRequest("http://localhost/api/court-board/decision-approval", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  })
}

describe("operator decision approval", () => {
  let root: string
  let store: ReturnType<typeof createCourtBoardStore>
  let service: ReturnType<typeof createDecisionApprovalService>
  beforeEach(async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "fixture-operator")
    vi.stubEnv("DCOS_API_KEY", "fixture-api-key")
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    root = await mkdtemp(path.join(tmpdir(), "dcos-decision-approval-"))
    const filePath = path.join(root, "board.json")
    await writeFile(filePath, JSON.stringify([proposal(), proposal({ id: "TASK-1", type: "task" })]))
    store = createCourtBoardStore({ filePath, backupDir: path.join(root, "backups") })
    service = createDecisionApprovalService(store, () => new Date("2026-10-09T04:01:00Z"))
  })
  afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })

  it("previews without mutation and atomically resolves only the decision", async () => {
    const before = await store.read()
    expect(await service.decide({ ...input(), confirm: false })).toMatchObject({ preview: true, changed: false })
    expect(await store.read()).toEqual(before)
    const result = await service.decide(input())
    expect(result.item).toMatchObject({ status: "done", decisionApproval: { verdict: "approved", authority: "authenticated_operator" }, comments: [] })
    expect((await store.read())[1]).toEqual(before[1])
    const mcp = new DcosService(new FakeDcosApi([result.item]))
    expect(await mcp.getDecision("DECISION-1")).toMatchObject({ approvalStatus: "approved" })
    expect(await mcp.getAuditTimeline({ decisionId: "DECISION-1" })).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventType: "decision_approval", actor: "authenticated_operator" }),
    ]))
    expect(await mcp.createExecutionTask({ decisionId: "DECISION-1", title: "说明", body: "文档", fromOfficialId: "secretariat",
      toOfficialId: "workshop", acceptanceCriteria: ["说明准确"], dependencies: [], idempotencyKey: "DOC-1", confirm: false })).toMatchObject({ preview: true, created: false })
  })
  it("reuses exact replay but refuses conflicting verdict, rationale or revision", async () => {
    await service.decide(input())
    expect(await service.decide(input())).toMatchObject({ reused: true, changed: false })
    for (const changed of [{ verdict: "reject" as const }, { rationale: "其他理由" }, { expectedUpdatedAt: "2026-10-09T12:01:00+08:00" }]) {
      await expect(service.decide({ ...input(), ...changed })).rejects.toMatchObject({ code: "decision-approval-conflict" })
    }
  })
  it("resolves rejection without granting task execution", async () => {
    const result = await service.decide({ ...input(), verdict: "reject" })
    const mcp = new DcosService(new FakeDcosApi([result.item]))
    expect(await mcp.getDecision("DECISION-1")).toMatchObject({ approvalStatus: "rejected" })
    await expect(mcp.createExecutionTask({ decisionId: "DECISION-1", title: "拒绝", body: "拒绝", fromOfficialId: "secretariat",
      toOfficialId: "workshop", acceptanceCriteria: ["测试"], dependencies: [], idempotencyKey: "BAD-1", confirm: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
  })
  it("rejects changed content even if updatedAt was retained", async () => {
    await store.update(items => ({ next: items.map(item => item.id === "DECISION-1" ? { ...item, body: "扩大范围" } : item), result: undefined }))
    await expect(service.decide(input())).rejects.toMatchObject({ code: "decision-approval-stale" })
  })
  it.each(["open", "in_progress", "review_pending", "blocked", "done"] as const)("refuses decision state %s", async status => {
    const item = proposal({ status })
    await store.update(items => ({ next: [item, items[1]], result: undefined }))
    await expect(service.decide(input(item))).rejects.toMatchObject({ code: "decision-approval-state" })
  })
  it.each(["task", "result", "review"] as const)("never resolves item type %s", async type => {
    const item = proposal({ type })
    await store.update(() => ({ next: [item], result: undefined }))
    await expect(service.decide(input(item))).rejects.toMatchObject({ code: "decision-approval-type" })
  })
  it("serializes competing decisions so only one verdict is written", async () => {
    const results = await Promise.allSettled([service.decide(input()), service.decide({ ...input(), verdict: "reject", idempotencyKey: "OTHER" })])
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
    expect((await store.read())[0].decisionApproval?.verdict).toBe("approved")
  })
  it.each([{}, { "X-DCOS-API-Key": "fixture-api-key" }] as Record<string, string>[])("requires operator identity rather than API key", async headers => {
    const response = await createDecisionApprovalHandler(service)(request(input(), headers))
    expect(response.status).toBe(401)
    expect((await store.read())[0].status).toBe("needs_human")
  })
  it("requires same-origin cookies and the session write gate", async () => {
    const handle = createDecisionApprovalHandler(service)
    expect((await handle(request(input(), { cookie: "dcos_write_token=fixture-operator", origin: "https://other.invalid" }))).status).toBe(403)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "false")
    expect((await handle(request(input()))).status).toBe(503)
    expect((await store.read())[0].status).toBe("needs_human")
  })
  it.each([{ confirmer: "Human" }, { nextStatus: "done" }, { rationale: "\u0000" }, { confirm: "true" }])("rejects unsupported/invalid fields", async change => {
    expect((await createDecisionApprovalHandler(service)(request({ ...input(), ...change }))).status).toBe(400)
  })
  it("accepts authenticated route preview and confirm with a same-origin operator cookie", async () => {
    const handle = createDecisionApprovalHandler(service)
    const headers = { cookie: "dcos_write_token=fixture-operator", origin: "http://localhost" }
    const preview = await handle(request({ ...input(), confirm: false }, headers))
    expect(await preview.json()).toMatchObject({ ok: true, preview: true, changed: false })
    const approval = await handle(request(input(), headers))
    expect(await approval.json()).toMatchObject({ ok: true, changed: true, item: { status: "done" } })
  })
  it("invalidates changed approved content instead of falling back to old review comments", async () => {
    const { item } = await service.decide(input())
    for (const change of [{ body: "别的提案" }, { updatedAt: "2026-10-09T12:02:00+08:00" }, { status: "open" as const }]) {
      const altered = { ...item, ...change, comments: [{ type: "审核" as const, verdict: "通过" as const, body: "旧通过", role: "御史台", ts: item.updatedAt }] }
      expect(await new DcosService(new FakeDcosApi([altered])).getDecision(item.id)).toMatchObject({ approvalStatus: "pending" })
    }
  })
  it("queues only the current proposal and never persists request conditions", async () => {
    const current = proposal({ status: "open" })
    await store.update(() => ({ next: [current], result: undefined }))
    const handle = createCourtBoardPostHandler(store)
    const response = await handle(request({ ...current, status: "needs_human", createdAt: "caller-value", updatedAt: "caller-value",
      expectedUpdatedAt: current.updatedAt, expectedProposalDigest: decisionProposalDigest(current) }))
    expect(response.status).toBe(200)
    const [stored] = await store.read()
    expect(stored).toEqual({ ...current, status: "needs_human", updatedAt: expect.any(String) })
    expect(stored.updatedAt).not.toBe("caller-value")
    expect(stored).not.toHaveProperty("expectedUpdatedAt")
    expect(stored).not.toHaveProperty("expectedProposalDigest")
  })
  it.each([{ body: "新的范围" }, { updatedAt: "2026-10-09T12:02:00+08:00" }])("rejects a stale queue without overwriting the newer proposal", async change => {
    const old = proposal({ status: "open" })
    const current = { ...old, ...change }
    await store.update(() => ({ next: [current], result: undefined }))
    const response = await createCourtBoardPostHandler(store)(request({ ...old, status: "needs_human",
      expectedUpdatedAt: old.updatedAt, expectedProposalDigest: decisionProposalDigest(old) }))
    expect(response.status).toBe(409)
    expect(await store.read()).toEqual([current])
  })
  it("refuses altered queue content even when its current preconditions are valid", async () => {
    const current = proposal({ status: "open" })
    await store.update(() => ({ next: [current], result: undefined }))
    const response = await createCourtBoardPostHandler(store)(request({ ...current, body: "偷偷修改范围", status: "needs_human",
      expectedUpdatedAt: current.updatedAt, expectedProposalDigest: decisionProposalDigest(current) }))
    expect(response.status).toBe(409)
    expect(await store.read()).toEqual([current])
  })
  it("requires queue conditions and allows only one concurrent queue", async () => {
    const current = proposal({ status: "open" })
    await store.update(() => ({ next: [current], result: undefined }))
    const handle = createCourtBoardPostHandler(store)
    expect((await handle(request({ ...current, status: "needs_human" }))).status).toBe(400)
    expect(await store.read()).toEqual([current])
    const payload = { ...current, status: "needs_human", expectedUpdatedAt: current.updatedAt,
      expectedProposalDigest: decisionProposalDigest(current) }
    const responses = await Promise.all([handle(request(payload)), handle(request(payload))])
    expect(responses.map(response => response.status).sort()).toEqual([200, 409])
  })
  it.each(["question", "review", "escalation"] as const)("freezes a legacy approved %s against API-key scope changes", async type => {
    const current = proposal({ type, status: "done", comments: [{ type: "审核", verdict: "通过", body: "原范围通过", role: "御史台", ts: "2026-10-09T12:00:00+08:00" }] })
    await store.update(() => ({ next: [current], result: undefined }))
    const handle = createCourtBoardPostHandler(store)
    const headers = { "X-DCOS-API-Key": "fixture-api-key" }
    for (const change of [{ body: "扩大执行范围" }, { title: "新任务" }, { threadId: "NEW-THREAD" }, { status: "open" }, { updatedAt: "2026-10-09T12:02:00+08:00" }]) {
      expect((await handle(request({ ...current, ...change }, headers))).status).toBe(400)
      expect(await store.read()).toEqual([current])
    }
    expect((await handle(request(current, headers))).status).toBe(200)
    const [stored] = await store.read()
    expect(stored).toEqual(current)
    expect(await new DcosService(new FakeDcosApi([stored])).getDecision(stored.id)).toMatchObject({ approvalStatus: "approved", body: current.body })
  })
  it("preserves an invalid approval marker so omission cannot recover legacy execution authority", async () => {
    const current = { ...proposal({ status: "done", comments: [{ type: "审核", verdict: "通过", body: "旧通过", role: "御史台", ts: "2026-10-09T12:00:00+08:00" }] }),
      decisionApproval: null } as unknown as CourtBoardItem
    await store.update(() => ({ next: [current], result: undefined }))
    const handle = createCourtBoardPostHandler(store)
    const omitted = { ...current }
    delete omitted.decisionApproval
    expect((await handle(request(omitted))).status).toBe(200)
    const [stored] = await store.read()
    expect(stored).toHaveProperty("decisionApproval", null)
    const mcp = new DcosService(new FakeDcosApi([stored]))
    expect(await mcp.getDecision(stored.id)).toMatchObject({ approvalStatus: "pending" })
    await expect(mcp.createExecutionTask({ decisionId: stored.id, title: "说明", body: "文档", fromOfficialId: "secretariat",
      toOfficialId: "workshop", acceptanceCriteria: ["说明准确"], dependencies: [], idempotencyKey: "INVALID-RECORD", confirm: false })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
    expect((await handle(request({ ...omitted, body: "新范围" }))).status).toBe(400)
    expect(await store.read()).toEqual([current])
  })
  it("protects approval and record type against the generic upsert", async () => {
    const handle = createCourtBoardPostHandler(store)
    const { item } = await service.decide(input())
    expect((await handle(request({ ...item, decisionApproval: { ...item.decisionApproval, verdict: "rejected" } }))).status).toBe(400)
    expect((await handle(request({ ...item, type: "task" }))).status).toBe(400)
    expect((await handle(request({ ...item, body: "扩大执行范围" }))).status).toBe(400)
    expect((await handle(request({ ...item, status: "open" }))).status).toBe(400)
    const { decisionApproval: retained, ...omitted } = item
    expect((await handle(request(omitted))).status).toBe(200)
    expect((await store.read()).find(candidate => candidate.id === item.id)?.decisionApproval).toEqual(retained)
    expect((await handle(request({ ...proposal({ id: "FORGED-1" }), decisionApproval: retained }))).status).toBe(400)
    expect((await handle(request({ ...proposal({ id: "FORGED-2" }), comments: [{ type: "审核", verdict: "通过" }] }))).status).toBe(400)
  })
})
