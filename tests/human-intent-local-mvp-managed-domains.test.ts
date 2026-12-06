import { promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

import { handlePost } from "@/app/api/human-intent-local-mvp/route"
import { AgentDockAdapter, ManagedDomainHttpClient, MockAgentDockTransport } from "@/lib/human-intent-local-mvp/agentdock-adapter"
import { LocalMvpOrchestrator } from "@/lib/human-intent-local-mvp/orchestrator"
import { LocalMvpStore } from "@/lib/human-intent-local-mvp/store"
import type { ManagedAcceptanceRegistration, LocalMvpRun } from "@/lib/human-intent-local-mvp/types"
import * as durable from "@/lib/harness/callback/durable/atomic-write"

// Unit/HTTP-contract fixtures below are not real Agent identities or acceptance
// evidence. The separate integration test uses the existing Go TEST process.
const token = "unit-test-only-managed-token"
const dirs: string[] = []
const proposalDigest = "a".repeat(64)
const policyDigest = "b".repeat(64)
const isolationRunId = "1".repeat(32)

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "dcos-managed-unit-"))
  dirs.push(root)
  const store = new LocalMvpStore({ stateDir: root })
  const run = await store.createDraft({
    intentInput: "Creation-only unit acceptance fixture", workspaceRef: "unit-project",
    workspaceRoot: root, realWorkspaceRoot: root, proposalDigest, initialState: "ready",
  })
  const registration: ManagedAcceptanceRegistration = {
    endpoint: "http://127.0.0.1:8765", runId: run.runId, proposalDigest, policyDigest,
    reservationId: "unit-reservation-1", ownerId: "dcos-unit-test", role: "executor",
    attemptId: "unit-attempt-1", registrationId: "unit-registration-1",
    expiresAt: new Date(Date.now() + 3600000).toISOString(), isolationRunId,
  }
  const file = join(store.getRunsDir(), `${run.runId}.json`)
  return { root, store, run, registration, file }
}

function wire(registration: ManagedAcceptanceRegistration, patch: Record<string, unknown> = {}) {
  return {
    reservation_id: registration.reservationId, owner_id: registration.ownerId, role: registration.role,
    attempt_id: registration.attemptId, registration_id: registration.registrationId,
    domain_id: "mdom_unit_fixture", state: "created_inactive",
    session_id: "acps_unit_fixture", remote_session_id: "remote_unit_fixture",
    ...(registration.isolationRunId ? { isolation_run_id: registration.isolationRunId } : {}), ...patch,
  }
}

function reply(registration: ManagedAcceptanceRegistration, patch: Record<string, unknown> = {}): Response {
  return Response.json({ ok: true, observation: wire(registration, patch) })
}

function controller(store: LocalMvpStore, registration: ManagedAcceptanceRegistration, fetcher: typeof fetch, timeoutMs?: number) {
  const client = new ManagedDomainHttpClient({ registration, bearerToken: token, fetcher, timeoutMs })
  const adapter = new AgentDockAdapter(new MockAgentDockTransport())
  const orchestrator = new LocalMvpOrchestrator({ store, managedClient: client, adapter })
  return { client, adapter, orchestrator }
}

function request(action: string, runId: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost:3000/api/human-intent-local-mvp", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ action, runId, ...extra }),
  })
}

describe("managed creation startup and authentication", () => {
  it("reports disabled without dispatching when startup registration is absent", async () => {
    const response = await handlePost(request("create_managed_domain", "acceptance-run"), { checkAuth: () => null })
    expect(response.status).toBe(503)
    expect((await response.json()).code).toBe("AGENTDOCK_MANAGED_NOT_CONFIGURED")
  })

  it("requires isolationRunId for every new create before claim or fetch", async () => {
    const f = await fixture()
    const legacy = { ...f.registration, isolationRunId: undefined }
    const fetcher = vi.fn<typeof fetch>()
    const client = new ManagedDomainHttpClient({ registration: legacy, bearerToken: token, fetcher })
    const orchestrator = new LocalMvpOrchestrator({ store: f.store, managedClient: client })
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "AGENTDOCK_MANAGED_ISOLATION_NOT_CONFIGURED" })
    expect(fetcher).not.toHaveBeenCalled()
    expect((await f.store.getRun(f.run.runId))?.managedCreation).toBeUndefined()
  })

  it("requires outbound registration and authentication before claiming or fetching", async () => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>()
    for (const [options, code] of [
      [{ fetcher }, "AGENTDOCK_MANAGED_NOT_CONFIGURED"],
      [{ registration: f.registration, fetcher }, "AGENTDOCK_MANAGED_AUTH_NOT_CONFIGURED"],
    ] as const) {
      const client = new ManagedDomainHttpClient(options)
      const orchestrator = new LocalMvpOrchestrator({ store: f.store, managedClient: client })
      const response = await handlePost(request("create_managed_domain", f.run.runId), { orchestrator, checkAuth: () => null })
      expect(response.status).toBe(503)
      expect((await response.json()).code).toBe(code)
      expect((await f.store.getRun(f.run.runId))?.managedCreation).toBeUndefined()
    }
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("reuses real DCOS write authentication and denies unauthenticated callers", async () => {
    const f = await fixture()
    vi.stubEnv("DCOS_API_KEY", "unit-inbound-key")
    vi.stubEnv("DCOS_WRITE_TOKEN", "")
    const fetcher = vi.fn<typeof fetch>(async () => reply(f.registration))
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    const denied = await handlePost(request("create_managed_domain", f.run.runId), { orchestrator })
    expect(denied.status).toBe(401)
    expect(fetcher).not.toHaveBeenCalled()
    const accepted = await handlePost(request("create_managed_domain", f.run.runId, {}, { "x-dcos-api-key": "unit-inbound-key" }), { orchestrator })
    expect(accepted.status).toBe(200)
    expect((await accepted.json()).state).toBe("created_inactive")
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it.each(["command", "env", "cwd", "state_root", "reservationId", "trusted", "ownerId", "bearerToken"])("rejects request-supplied %s before persistence", async (field) => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>()
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    const response = await handlePost(request("create_managed_domain", f.run.runId, { [field]: "untrusted" }), { orchestrator, checkAuth: () => null })
    expect(response.status).toBe(400)
    expect(fetcher).not.toHaveBeenCalled()
    expect((await f.store.getRun(f.run.runId))?.managedCreation).toBeUndefined()
  })

  it("freezes startup inputs and cannot use later environment mutation to enable an absent registration", async () => {
    const f = await fixture()
    vi.stubEnv("DCOS_AGENTDOCK_MANAGED_ACCEPTANCE_JSON", "")
    vi.stubEnv("DCOS_AGENTDOCK_MANAGED_AUTH_TOKEN", "")
    const disabled = new ManagedDomainHttpClient()
    vi.stubEnv("DCOS_AGENTDOCK_MANAGED_ACCEPTANCE_JSON", JSON.stringify(f.registration))
    vi.stubEnv("DCOS_AGENTDOCK_MANAGED_AUTH_TOKEN", token)
    expect(() => disabled.getRegistration()).toThrowError(/未配置/)
    const copy = { ...f.registration }
    const configured = new ManagedDomainHttpClient({ registration: copy, bearerToken: token })
    copy.attemptId = "changed-after-construction"
    expect(configured.getRegistration().attemptId).toBe(f.registration.attemptId)
    expect(JSON.stringify(configured)).not.toContain(token)
  })

  it.each(["https://127.0.0.1:8765", "http://example.com", "http://127.0.0.1:8765/redirect", "http://name:password@127.0.0.1:8765"])("refuses an unsafe endpoint %s", async (endpoint) => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>()
    const client = new ManagedDomainHttpClient({ registration: { ...f.registration, endpoint }, bearerToken: token, fetcher })
    expect(() => client.getRegistration()).toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe("managed creation persistence and one-shot dispatch", () => {
  it("reads back the claim before the only POST and explicitly reads back the inactive result", async () => {
    const f = await fixture()
    const readback = vi.spyOn(durable, "readJsonFile")
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const persisted = JSON.parse(await fs.readFile(f.file, "utf8")) as LocalMvpRun
      expect(persisted.managedCreation?.state).toBe("create_claimed")
      expect(persisted.managedCreation?.registration).toEqual(f.registration)
      expect(readback.mock.calls.some(([path]) => path === f.file)).toBe(true)
      expect(String(url)).toBe(f.registration.endpoint + "/internal/runtime/managed-domains")
      expect(init?.method).toBe("POST")
      expect(init?.redirect).toBe("error")
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token}`)
      expect(JSON.parse(String(init?.body))).toEqual({
        reservation_id: f.registration.reservationId, attempt_id: f.registration.attemptId,
        registration_id: f.registration.registrationId,
      })
      return reply(f.registration)
    })
    const { orchestrator, adapter } = controller(f.store, f.registration, fetcher)
    const execute = vi.spyOn(adapter, "execute")
    const review = vi.spyOn(adapter, "review")
    const result = await orchestrator.createManagedDomain({ runId: f.run.runId })
    expect(result.managedCreation?.state).toBe("created_inactive")
    expect(result.state).toBe("ready")
    expect(result.executorSessionId).toBeUndefined()
    expect(result.reviewerSessionId).toBeUndefined()
    expect(result.managedCreation?.observation?.agentDockSessionId).toBe("acps_unit_fixture")
    const fresh = new LocalMvpStore({ stateDir: f.root })
    expect(await fresh.getRun(f.run.runId)).toEqual(result)
    expect(readback.mock.calls.filter(([path]) => path === f.file).length).toBeGreaterThanOrEqual(4)
    expect(await fs.readFile(f.file, "utf8")).not.toContain(token)
    await expect(orchestrator.startRun({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_EXECUTION_NOT_ENABLED" })
    expect(execute).not.toHaveBeenCalled()
    expect(review).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("allows one concurrent creator across store instances and denies replay after reload", async () => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>(async () => reply(f.registration))
    const a = controller(f.store, f.registration, fetcher).orchestrator
    const b = controller(new LocalMvpStore({ stateDir: f.root }), f.registration, fetcher).orchestrator
    const results = await Promise.allSettled([a.createManagedDomain({ runId: f.run.runId }), b.createManagedDomain({ runId: f.run.runId })])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1)
    await expect(b.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_CREATE_ALREADY_CLAIMED" })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("does not send on a failed claim write", async () => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>()
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    vi.spyOn(durable, "atomicWriteJson").mockRejectedValueOnce(new Error("unit-disk-full"))
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_STORE_PERSIST_FAILED" })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("does not send when the claim was written but explicit readback fails; the attempt remains consumed", async () => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>()
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    const realWrite = durable.atomicWriteJson
    const realRead = durable.readJsonFile
    let written = false
    vi.spyOn(durable, "atomicWriteJson").mockImplementation(async (path, value) => {
      await realWrite(path, value)
      if (path === f.file) written = true
    })
    const readSpy = vi.spyOn(durable, "readJsonFile").mockImplementation(async (path) => {
      if (path === f.file && written) throw new Error("unit-readback-failure")
      return realRead(path)
    })
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_STORE_READBACK_FAILED" })
    expect(fetcher).not.toHaveBeenCalled()
    readSpy.mockRestore()
    expect((await f.store.getRun(f.run.runId))?.managedCreation?.state).toBe("create_claimed")
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_CREATE_ALREADY_CLAIMED" })
  })

  it("preserves a used attempt on result persistence failure and later saves only a queried observation", async () => {
    const f = await fixture()
    const methods: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => { methods.push(init?.method ?? "GET"); return reply(f.registration) })
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    const realWrite = durable.atomicWriteJson
    let rejectResult = true
    vi.spyOn(durable, "atomicWriteJson").mockImplementation(async (path, value) => {
      if (path === f.file && (value as LocalMvpRun).managedCreation?.state === "created_inactive" && rejectResult) {
        rejectResult = false
        throw new Error("unit-result-save-failure")
      }
      await realWrite(path, value)
    })
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_STORE_PERSIST_FAILED" })
    expect((await f.store.getRun(f.run.runId))?.managedCreation?.state).toBe("uncertain")
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_CREATE_ALREADY_CLAIMED" })
    const recovered = await orchestrator.inspectManagedDomain({ runId: f.run.runId })
    expect(recovered.managedCreation?.state).toBe("created_inactive")
    expect(methods).toEqual(["POST", "GET"])
  })

  it("rejects an ordinary start that read ready before the managed claim won the store lock", async () => {
    const f = await fixture()
    const ordinaryRead = await f.store.getRun(f.run.runId)
    expect(ordinaryRead?.state).toBe("ready")
    await f.store.claimManagedCreation(f.registration)
    // Simulate the existing startRun's delayed transition after its stale read.
    await expect(f.store.transition(f.run.runId, "human_started")).rejects.toMatchObject({ code: "MANAGED_EXECUTION_NOT_ENABLED" })
    expect((await f.store.getRun(f.run.runId))?.state).toBe("ready")
  })

  it("does not let ordinary transitions or external sync overwrite managed evidence", async () => {
    const f = await fixture()
    await f.store.claimManagedCreation(f.registration)
    const record = (await f.store.getRun(f.run.runId))!.managedCreation!
    await expect(f.store.transition(f.run.runId, "human_started", { managedCreation: record })).rejects.toMatchObject({ code: "MANAGED_RECORD_PATCH_FORBIDDEN" })
    await expect(f.store.syncExternalState(f.run.runId, { managedCreation: record } as never)).rejects.toThrow()
  })
})

describe("uncertainty, observation correlation, and no retry", () => {
  it.each(["timeout", "disconnect"])("retains the attempt after %s and resumes with GET only", async (mode) => {
    const f = await fixture()
    const methods: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      methods.push(init?.method ?? "GET")
      if (init?.method === "GET") return reply(f.registration)
      if (mode === "disconnect") throw new Error(`unit-network-error-with-${token}`)
      return new Promise<Response>(() => { /* the deadline must cover uncooperative transports */ })
    })
    const first = controller(f.store, f.registration, fetcher, 25).orchestrator
    await expect(first.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "AGENTDOCK_MANAGED_RESULT_UNCERTAIN" })
    expect((await f.store.getRun(f.run.runId))?.managedCreation?.state).toBe("uncertain")
    expect(await fs.readFile(f.file, "utf8")).not.toContain(token)
    const resumed = controller(new LocalMvpStore({ stateDir: f.root }), f.registration, fetcher).orchestrator
    await expect(resumed.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_CREATE_ALREADY_CLAIMED" })
    expect((await resumed.inspectManagedDomain({ runId: f.run.runId })).managedCreation?.state).toBe("created_inactive")
    expect(methods).toEqual(["POST", "GET"])
  })

  it.each([
    ["reservation_id", "other"], ["owner_id", "other"], ["role", "reviewer"],
    ["attempt_id", "other"], ["registration_id", "other"], ["isolation_run_id", "2".repeat(32)], ["state", "bound"],
    ["remote_session_id", ""], ["backendIdentityVerified", true],
  ])("rejects mismatched/decorated observation field %s without clearing the attempt", async (key, value) => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>(async () => reply(f.registration, { [key as string]: value }))
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toThrow()
    const saved = await f.store.getRun(f.run.runId)
    expect(saved?.managedCreation?.state).toBe("uncertain")
    expect(saved?.managedCreation?.observation).toBeUndefined()
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_CREATE_ALREADY_CLAIMED" })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("rejects cross-run or proposal-digest substitution before POST", async () => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>()
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    await expect(orchestrator.createManagedDomain({ runId: "different-run" })).rejects.toMatchObject({ code: "MANAGED_REGISTRATION_MISMATCH" })
    const wrong = controller(f.store, { ...f.registration, proposalDigest: "c".repeat(64) }, fetcher).orchestrator
    await expect(wrong.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_REGISTRATION_MISMATCH" })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("does not replace observed identities or recover a terminal backend observation", async () => {
    const f = await fixture()
    let patch: Record<string, unknown> = {}
    const fetcher = vi.fn<typeof fetch>(async () => reply(f.registration, patch))
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    await orchestrator.createManagedDomain({ runId: f.run.runId })
    patch = { session_id: "acps_other_fixture" }
    await expect(orchestrator.inspectManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_OBSERVATION_MISMATCH" })
    patch = { state: "uncertain", reason: "process_ownership_lost" }
    expect((await orchestrator.inspectManagedDomain({ runId: f.run.runId })).managedCreation?.state).toBe("uncertain")
    patch = {}
    await expect(orchestrator.inspectManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_OBSERVATION_REGRESSION" })
  })

  it("reads legacy missing isolationRunId without backfill and refuses to upgrade it through GET", async () => {
    const f = await fixture()
    const legacyRegistration = { ...f.registration, isolationRunId: undefined }
    const legacyObservation = {
      reservationId: legacyRegistration.reservationId, ownerId: legacyRegistration.ownerId, role: legacyRegistration.role,
      attemptId: legacyRegistration.attemptId, registrationId: legacyRegistration.registrationId, domainId: "mdom_legacy",
      state: "created_inactive" as const, agentDockSessionId: "acps_legacy", remoteSessionId: "remote_legacy",
    }
    const legacyRun = { ...f.run, managedCreation: {
      registration: legacyRegistration, state: "created_inactive" as const, claimedAt: new Date().toISOString(),
      observation: legacyObservation, observedAt: new Date().toISOString(),
    } }
    await fs.writeFile(f.file, JSON.stringify(legacyRun), "utf8")
    const loaded = await new LocalMvpStore({ stateDir: f.root }).getRun(f.run.runId)
    expect(loaded?.managedCreation?.observation?.isolationRunId).toBeUndefined()
    const fetcher = vi.fn<typeof fetch>(async () => reply(legacyRegistration))
    const orchestrator = controller(new LocalMvpStore({ stateDir: f.root }), legacyRegistration, fetcher).orchestrator
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "AGENTDOCK_MANAGED_ISOLATION_NOT_CONFIGURED" })
    await expect(orchestrator.inspectManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "MANAGED_ISOLATION_UNVERIFIED" })
    const after = await new LocalMvpStore({ stateDir: f.root }).getRun(f.run.runId)
    expect(after).toEqual(loaded)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("bounds response consumption and never stores an arbitrary remote error", async () => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>(async () => new Response("x".repeat(16385)))
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    await expect(orchestrator.createManagedDomain({ runId: f.run.runId })).rejects.toMatchObject({ code: "AGENTDOCK_MANAGED_RESULT_UNCERTAIN" })
    expect(fetcher).toHaveBeenCalledTimes(1)
    const raw = await fs.readFile(f.file, "utf8")
    expect(raw).not.toContain("x".repeat(100))
    expect(raw).not.toContain(token)
  })

  it("permits observation after expiry but not another create", async () => {
    const f = await fixture()
    const client = new ManagedDomainHttpClient({ registration: { ...f.registration, expiresAt: new Date(Date.now() - 1000).toISOString() }, bearerToken: token })
    expect(() => client.getRegistration(true)).toThrow()
    expect(client.getRegistration(false).reservationId).toBe(f.registration.reservationId)
  })

  it("validates loaded records instead of treating disk evidence as an execution capability", async () => {
    const f = await fixture()
    const fetcher = vi.fn<typeof fetch>(async () => reply(f.registration))
    const { orchestrator } = controller(f.store, f.registration, fetcher)
    await orchestrator.createManagedDomain({ runId: f.run.runId })
    const raw = JSON.parse(await fs.readFile(f.file, "utf8"))
    raw.managedCreation.observation.trusted = true
    await fs.writeFile(f.file, JSON.stringify(raw))
    await expect(new LocalMvpStore({ stateDir: f.root }).getRun(f.run.runId)).rejects.toMatchObject({ code: "MANAGED_RECORD_CORRUPT" })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
