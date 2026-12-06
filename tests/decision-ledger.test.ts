import { createHash } from "node:crypto"
import { existsSync, promises as fs } from "node:fs"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createDecisionLedgerGetHandler, createDecisionLedgerPostHandler } from "@/app/api/decisions/ledger/handler"
import { OperationalDecisionLedgerStore } from "@/lib/decision-ledger/store"
import { getOperationalDecisionLedgerProjection } from "@/lib/decision-ledger/runtime"

const WRITE_TOKEN = "wt"

function input(overrides: Record<string, unknown> = {}) {
  return {
    decisionType: "ticket_acceptance",
    actorRole: "human",
    actorId: "censorate-human",
    ticketId: "P2-TRIGGER-REGISTRY-1",
    verdictId: "verdict-trigger-registry-approved",
    evidenceRefs: ["commit:3e42673", "docs:dcos-p2-trigger-registry-1-report.md"],
    decision: "Approve Trigger Registry implementation and release Decision Log integration.",
    scope: "P2 Operational Governance",
    effectiveAt: "2026-08-24T08:53:00+08:00",
    idempotencyKey: "P2-TRIGGER-REGISTRY-1:human-approved",
    ...overrides,
  }
}

function request(method: "GET" | "POST", body?: unknown, token?: string) {
  const headers = new Headers()
  if (body !== undefined) headers.set("content-type", "application/json")
  if (token) headers.set("x-dcos-token", token)
  return new NextRequest("http://localhost/api/decisions/ledger", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function tempStore() {
  const root = await mkdtemp(path.join(tmpdir(), "dcos-decision-ledger-"))
  return { root, store: new OperationalDecisionLedgerStore(path.join(root, "decision-ledger")) }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("OperationalDecisionLedgerStore", () => {
  it("is read-only on an absent root", async () => {
    const root = path.join(await mkdtemp(path.join(tmpdir(), "dcos-decision-ledger-read-")), "missing-ledger")
    const store = new OperationalDecisionLedgerStore(root)
    expect(await store.list()).toEqual([])
    expect(existsSync(root)).toBe(false)
  })

  it("appends immutable evidence-bound records with digest linkage", async () => {
    const { store } = await tempStore()
    const first = await store.append(input())
    const second = await store.append(input({
      decisionType: "phase_gate",
      ticketId: "ND-005",
      verdictId: undefined,
      decision: "Keep ND-002 Scheduled Developer deferred.",
      scope: "ND-002",
      effectiveAt: "2026-08-24T09:00:00+08:00",
      idempotencyKey: "ND-002:remain-deferred:2026-08-24",
      evidenceRefs: ["docs:needs-decision.md"],
    }))

    expect(first.reused).toBe(false)
    expect(first.record.seq).toBe(1)
    expect(first.record.previousDigest).toBeNull()
    expect(first.record.finalTruthAuthority).toBe(false)
    expect(first.record.authority).toBe("operational_decision_only")
    expect(first.record.actorIdentityAuthority).toBe("asserted_by_authenticated_writer")
    expect(first.record.evidenceDigestScope).toBe("reference_set_only")
    expect(first.record.evidenceRefs).toEqual([...first.record.evidenceRefs].sort())
    expect(first.record.evidenceDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(second.record.seq).toBe(2)
    expect(second.record.previousDigest).toBe(first.record.recordDigest)
    expect((await store.list()).map((record) => record.decisionId)).toEqual([first.record.decisionId, second.record.decisionId])
  })

  it("replays the same idempotency key and fails closed on conflicting reuse", async () => {
    const { store } = await tempStore()
    const first = await store.append(input())
    const replay = await store.append(input())
    expect(replay.reused).toBe(true)
    expect(replay.record.recordDigest).toBe(first.record.recordDigest)
    await expect(store.append(input({ decision: "Conflicting decision text." }))).rejects.toMatchObject({ code: "decision-ledger-idempotency-conflict" })
    expect((await store.list())).toHaveLength(1)
  })

  it("serializes concurrent appends without duplicate sequence numbers", async () => {
    const { store } = await tempStore()
    const [left, right] = await Promise.all([
      store.append(input({ idempotencyKey: "concurrent-left", effectiveAt: "2026-08-24T09:20:00+08:00", decision: "left" })),
      store.append(input({ idempotencyKey: "concurrent-right", effectiveAt: "2026-08-24T09:20:01+08:00", decision: "right" })),
    ])
    expect(new Set([left.record.seq, right.record.seq])).toEqual(new Set([1, 2]))
    const records = await store.list()
    expect(records).toHaveLength(2)
    expect(records[1].previousDigest).toBe(records[0].recordDigest)
  })

  it("requires evidence and rejects caller attempts to claim truth authority", async () => {
    const { store } = await tempStore()
    await expect(store.append(input({ evidenceRefs: [] }))).rejects.toMatchObject({ code: "decision-ledger-invalid" })
    await expect(store.append({ ...input(), finalTruthAuthority: true })).rejects.toMatchObject({ code: "decision-ledger-invalid" })
    await expect(store.append({ ...input(), executionId: "exec-1" })).rejects.toMatchObject({ code: "decision-ledger-invalid" })
  })

  it("requires supersedes to reference an existing ledger record", async () => {
    const { store } = await tempStore()
    await expect(store.append(input({ supersedes: "odl-aaaaaaaaaaaaaaaaaaaaaaaa" }))).rejects.toMatchObject({ code: "decision-ledger-invalid" })
    const first = await store.append(input())
    const second = await store.append(input({
      decision: "Supersede the previous ticket acceptance with a narrower scope.",
      scope: "P2 Trigger Registry acceptance only",
      effectiveAt: "2026-08-24T09:10:00+08:00",
      idempotencyKey: "P2-TRIGGER-REGISTRY-1:human-approved:narrower",
      supersedes: first.record.decisionId,
    }))
    expect(second.record.supersedes).toBe(first.record.decisionId)
  })

  it("detects tampering and refuses to return a partially trusted chain", async () => {
    const { root, store } = await tempStore()
    await store.append(input())
    const recordsDir = path.join(root, "decision-ledger", "records")
    const [name] = await fs.readdir(recordsDir)
    const file = path.join(recordsDir, name)
    const record = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
    record.decision = "tampered"
    await writeFile(file, JSON.stringify(record, null, 2), "utf8")
    await expect(store.list()).rejects.toMatchObject({ code: "decision-ledger-corrupt" })
  })

  it("keeps legacy decision_log.json outside the runtime ledger namespace", async () => {
    const source = await readFile(path.join(process.cwd(), "lib", "decision-ledger", "store.ts"), "utf8")
    expect(source).not.toContain("decision_log.json")
    const legacy = await readFile(path.join(process.cwd(), "data", "decision_log.json"))
    const digest = createHash("sha256").update(legacy).digest("hex")
    expect(digest).toMatch(/^[a-f0-9]{64}$/)
  })

  it("keeps legacy memory export on the static legacy source", async () => {
    const dataModule = await readFile(path.join(process.cwd(), "lib", "data.ts"), "utf8")
    const memoryExport = await readFile(path.join(process.cwd(), "lib", "memory-export.ts"), "utf8")
    expect(dataModule).toContain('import decisions from "@/data/decision_log.json"')
    expect(dataModule).not.toContain("decision-ledger")
    expect(memoryExport).toContain("getDecisionLog")
    expect(memoryExport).not.toContain("decision-ledger")
  })

  it("projects authority and legacy compatibility without migration", async () => {
    const { store } = await tempStore()
    await store.append(input())
    const projection = await getOperationalDecisionLedgerProjection(store, new Date("2026-08-24T01:00:00Z"))
    expect(projection.legacyCompatibility).toEqual({
      source: "data/decision_log.json",
      authority: "legacy_memory_only",
      migrated: false,
    })
    expect(projection.authority).toMatchObject({
      mode: "operational_decision_only",
      appendOnly: true,
      evidenceBound: true,
      finalTruthAuthority: false,
      canCreateExecution: false,
      canChangeBoardStatus: false,
      canRunReviewer: false,
      canFinalize: false,
      canMutateScheduler: false,
    })
  })
})

describe("decision ledger API", () => {
  it("requires operator authentication for GET", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", WRITE_TOKEN)
    const { store } = await tempStore()
    const denied = await createDecisionLedgerGetHandler(store)(request("GET"))
    expect(denied.status).toBe(401)
    const allowed = await createDecisionLedgerGetHandler(store)(request("GET", undefined, WRITE_TOKEN))
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({ ledger: { authority: { finalTruthAuthority: false } } })
  })

  it("requires explicit write auth plus the JSON write gate for POST", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", WRITE_TOKEN)
    const { store } = await tempStore()
    const denied = await createDecisionLedgerPostHandler(store)(request("POST", input()))
    expect(denied.status).toBe(401)
    const gated = await createDecisionLedgerPostHandler(store)(request("POST", input(), WRITE_TOKEN))
    expect(gated.status).toBe(503)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const created = await createDecisionLedgerPostHandler(store)(request("POST", input(), WRITE_TOKEN))
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ reused: false, record: { finalTruthAuthority: false } })
    const replay = await createDecisionLedgerPostHandler(store)(request("POST", input(), WRITE_TOKEN))
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ reused: true })
  })

  it("maps conflicting idempotency reuse to HTTP 409", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", WRITE_TOKEN)
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const { store } = await tempStore()
    await createDecisionLedgerPostHandler(store)(request("POST", input(), WRITE_TOKEN))
    const conflict = await createDecisionLedgerPostHandler(store)(request("POST", input({ decision: "different" }), WRITE_TOKEN))
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ code: "decision-ledger-idempotency-conflict" })
  })

  it("has no Board, execution, reviewer, or Scheduler imports in the write handler/store", async () => {
    const handler = await readFile(path.join(process.cwd(), "app", "api", "decisions", "ledger", "handler.ts"), "utf8")
    const store = await readFile(path.join(process.cwd(), "lib", "decision-ledger", "store.ts"), "utf8")
    const combined = `${handler}\n${store}`
    expect(combined).not.toContain("court-board-store")
    expect(combined).not.toContain("execution-dispatch")
    expect(combined).not.toContain("review-orchestrator")
    expect(combined).not.toContain("ScheduledTask")
  })
})
