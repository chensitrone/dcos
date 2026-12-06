import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import { basename, isAbsolute, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("server-only", () => ({}))

import { handlePost } from "@/app/api/human-intent-local-mvp/route"
import { ManagedDomainHttpClient } from "@/lib/human-intent-local-mvp/agentdock-adapter"
import { LocalMvpOrchestrator } from "@/lib/human-intent-local-mvp/orchestrator"
import { LocalMvpStore } from "@/lib/human-intent-local-mvp/store"
import type { ManagedAcceptanceRegistration } from "@/lib/human-intent-local-mvp/types"

// Cross-repository integration with production Go Runtime/HTTP/registry/storage
// and the EXISTING TestACPHelperProcess only. Neither executable is an installed
// AgentDock service or real ACP Adapter; these results never prove real-Agent
// acceptance, backend identity equivalence, binding or inference authorization.
const peerPath = process.env.AGENTDOCK_MANAGED_HTTP_TEST_PEER
const helperPath = process.env.AGENTDOCK_MANAGED_TEST_HELPER
const testBearer = "test-only-managed-token" // matches only the Go TEST fixture
const inboundKey = "test-only-dcos-inbound-key"
const roots: string[] = []

interface PeerReady {
  kind: "test-process-only"
  endpoint: string
  reservationId: string
  attemptId: string
  registrationId: string
  ownerId: string
  role: "executor" | "reviewer"
  expiresAt: string
}
interface PeerClosed {
  kind: "test-process-only"
  state: string
  posts: number
  gets: number
  methods: Record<string, number>
}
interface IsolationPeerReady {
  kind: "isolation-runtime-test"
  endpoint: string
  reservationId: string
  attemptId: string
  registrationId: string
  ownerId: string
  role: "executor" | "reviewer"
  expiresAt: string
  isolationRunId: string
}
interface IsolationPeerClosed {
  kind: "isolation-runtime-test"
  stateBeforeClose: "created_inactive"
  isolationRunId: string
  agentDockSessionId: string
  remoteSessionId: string
  posts: number
  gets: number
  backendLaunch: boolean
  backendCreate: boolean
  backendObservation: boolean
}

async function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}

async function startTestPeer(dropResponse: boolean) {
  for (const path of [peerPath, helperPath]) {
    if (!path || !isAbsolute(path) || !/\.test(?:\.exe)?$/i.test(basename(path))) {
      throw new Error("Only explicitly compiled local Go TEST binaries are permitted")
    }
    await fs.access(path)
  }
  const child = spawn(peerPath!, ["-test.run=^TestManagedHTTPPeer$", "-test.timeout=45s"], {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env, GO_WANT_MANAGED_HTTP_TEST_PEER: "1", GO_WANT_ACP_HELPER: "0",
      AGENTDOCK_MANAGED_TEST_HELPER: helperPath!,
      AGENTDOCK_MANAGED_TEST_DROP_RESPONSE: dropResponse ? "1" : "0",
      AGENTDOCK_TEST_ACP_COMMAND: "",
    },
  })
  let stdout = ""
  let stderr = ""
  let pending = ""
  let closed: PeerClosed | undefined
  let resolveReady!: (value: PeerReady) => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<PeerReady>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    stdout = (stdout + chunk).slice(-65536)
    pending += chunk
    for (;;) {
      const newline = pending.indexOf("\n")
      if (newline === -1) break
      const line = pending.slice(0, newline).trim()
      pending = pending.slice(newline + 1)
      try {
        if (line.startsWith("MANAGED_TEST_PEER_READY ")) {
          const value = JSON.parse(line.slice("MANAGED_TEST_PEER_READY ".length)) as PeerReady
          if (value.kind !== "test-process-only") throw new Error("invalid test peer marker")
          resolveReady(value)
        }
        if (line.startsWith("MANAGED_TEST_PEER_CLOSED ")) closed = JSON.parse(line.slice("MANAGED_TEST_PEER_CLOSED ".length)) as PeerClosed
      } catch {
        rejectReady(new Error("Malformed test-process report"))
      }
    }
  })
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-16384) })
  const finished = new Promise<number | null>((resolve) => {
    child.once("error", (error) => { rejectReady(error); resolve(-1) })
    child.once("close", (code) => {
      rejectReady(new Error(`TEST peer exited before readiness: ${code}; ${stderr}`))
      resolve(code)
    })
  })
  let stopped = false
  async function stop(): Promise<PeerClosed> {
    if (!stopped) {
      stopped = true
      child.stdin.end("stop\n") // real Runtime.Close, not an OS-wide process kill
    }
    const exit = await bounded(finished, 10000, "Test peer did not release its owned helper")
    expect(exit, stdout + stderr).toBe(0)
    expect(closed?.kind).toBe("test-process-only")
    return closed!
  }
  try {
    const observed = await bounded(ready, 15000, "TEST HTTP peer readiness timed out")
    return { ready: observed, stop }
  } catch (error) {
    await stop().catch(() => undefined)
    throw error
  }
}

async function startIsolationPositivePeer() {
  if (!peerPath || !isAbsolute(peerPath) || !/\.test(?:\.exe)?$/i.test(basename(peerPath))) {
    throw new Error("Tagged isolation peer must be an explicitly compiled local Go TEST binary")
  }
  await fs.access(peerPath)
  const child = spawn(peerPath, ["-test.run=^TestManagedIsolationHTTPPeer$", "-test.timeout=45s"], {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GO_WANT_MANAGED_ISOLATION_HTTP_TEST_PEER: "1", AGENTDOCK_TEST_ACP_COMMAND: "" },
  })
  let stdout = ""
  let stderr = ""
  let pending = ""
  let closed: IsolationPeerClosed | undefined
  let resolveReady!: (value: IsolationPeerReady) => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<IsolationPeerReady>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    stdout = (stdout + chunk).slice(-65536)
    pending = (pending + chunk).slice(-65536)
    for (;;) {
      const newline = pending.indexOf("\n")
      if (newline === -1) break
      const line = pending.slice(0, newline).trim()
      pending = pending.slice(newline + 1)
      try {
        if (line.startsWith("MANAGED_ISOLATION_TEST_PEER_READY ")) {
          const value = JSON.parse(line.slice("MANAGED_ISOLATION_TEST_PEER_READY ".length)) as IsolationPeerReady
          if (value.kind !== "isolation-runtime-test" || !/^[a-f0-9]{32}$/.test(value.isolationRunId)) throw new Error("invalid tagged isolation marker")
          resolveReady(value)
        }
        if (line.startsWith("MANAGED_ISOLATION_TEST_PEER_CLOSED ")) {
          closed = JSON.parse(line.slice("MANAGED_ISOLATION_TEST_PEER_CLOSED ".length)) as IsolationPeerClosed
        }
      } catch {
        rejectReady(new Error("Malformed tagged isolation TEST report"))
      }
    }
  })
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-16384) })
  const finished = new Promise<number | null>((resolve) => {
    child.once("error", (error) => { rejectReady(error); resolve(-1) })
    child.once("close", (code) => {
      rejectReady(new Error(`Tagged isolation TEST peer exited before readiness: ${code}; ${stderr}`))
      resolve(code)
    })
  })
  let stopped = false
  async function stop(): Promise<IsolationPeerClosed> {
    if (!stopped) {
      stopped = true
      child.stdin.end("stop\n")
    }
    const exit = await bounded(finished, 10000, "Tagged isolation TEST peer did not release its owned process")
    expect(exit, stdout + stderr).toBe(0)
    expect(closed?.kind).toBe("isolation-runtime-test")
    return closed!
  }
  try {
    const observed = await bounded(ready, 15000, "Tagged isolation TEST HTTP readiness timed out")
    return { ready: observed, stop }
  } catch (error) {
    await stop().catch(() => undefined)
    throw error
  }
}

async function localRun() {
  const root = await fs.mkdtemp(join(tmpdir(), "dcos-managed-http-integration-"))
  roots.push(root)
  const store = new LocalMvpStore({ stateDir: root })
  const run = await store.createDraft({
    intentInput: "Create-only cross-repository TEST task", workspaceRef: "test-project",
    workspaceRoot: root, realWorkspaceRoot: root, proposalDigest: "a".repeat(64), initialState: "ready",
  })
  return { root, store, run }
}

function actionRequest(action: string, runId: string) {
  return new NextRequest("http://localhost:3000/api/human-intent-local-mvp", {
    method: "POST", headers: { "Content-Type": "application/json", "x-dcos-api-key": inboundKey },
    body: JSON.stringify({ action, runId }),
  })
}

function registrationFor(ready: PeerReady, runId: string): ManagedAcceptanceRegistration {
  return {
    endpoint: ready.endpoint, runId, proposalDigest: "a".repeat(64), policyDigest: "b".repeat(64),
    reservationId: ready.reservationId, attemptId: ready.attemptId, registrationId: ready.registrationId,
    ownerId: ready.ownerId, role: ready.role, expiresAt: new Date(ready.expiresAt).toISOString(), isolationRunId: "1".repeat(32),
  }
}

function isolationRegistrationFor(ready: IsolationPeerReady, runId: string): ManagedAcceptanceRegistration {
  return {
    endpoint: ready.endpoint, runId, proposalDigest: "a".repeat(64), policyDigest: "b".repeat(64),
    reservationId: ready.reservationId, attemptId: ready.attemptId, registrationId: ready.registrationId,
    ownerId: ready.ownerId, role: ready.role, expiresAt: new Date(ready.expiresAt).toISOString(),
    isolationRunId: ready.isolationRunId,
  }
}

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true })
})

describe.skipIf(!peerPath)("DCOS -> real Runtime/HTTP isolation correlation -> durable created_inactive", () => {
  it("persists and reads back the real AgentDock-generated isolation correlation", async () => {
    const local = await localRun()
    const peer = await startIsolationPositivePeer()
    try {
      vi.stubEnv("DCOS_API_KEY", inboundKey)
      vi.stubEnv("DCOS_WRITE_TOKEN", "")
      const registration = isolationRegistrationFor(peer.ready, local.run.runId)
      vi.stubEnv("DCOS_AGENTDOCK_MANAGED_ACCEPTANCE_JSON", JSON.stringify(registration))
      vi.stubEnv("DCOS_AGENTDOCK_MANAGED_AUTH_TOKEN", testBearer)
      const orchestrator = new LocalMvpOrchestrator({ store: local.store, managedClient: new ManagedDomainHttpClient() })
      const response = await handlePost(actionRequest("create_managed_domain", local.run.runId), { orchestrator })
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.state).toBe("created_inactive")
      const observation = body.run.managedCreation.observation
      expect(observation.isolationRunId).toBe(registration.isolationRunId)
      expect(observation.agentDockSessionId).toMatch(/^acps_[a-f0-9]{24}$/)
      expect(observation.remoteSessionId).toBe("native_isolation_positive")
      expect(observation.agentDockSessionId).not.toBe(observation.remoteSessionId)
      const fresh = await new LocalMvpStore({ stateDir: local.root }).getRun(local.run.runId)
      expect(fresh).toEqual(body.run)
      expect(fresh?.managedCreation?.state).toBe("created_inactive")
      expect(fresh?.managedCreation?.registration.isolationRunId).toBe(registration.isolationRunId)
      expect(fresh?.managedCreation?.observation?.isolationRunId).toBe(registration.isolationRunId)
      const inspected = await handlePost(actionRequest("inspect_managed_domain", local.run.runId), {
        orchestrator: new LocalMvpOrchestrator({ store: new LocalMvpStore({ stateDir: local.root }), managedClient: new ManagedDomainHttpClient() }),
      })
      expect(inspected.status).toBe(200)
      const inspectedBody = await inspected.json()
      expect(inspectedBody.state).toBe("created_inactive")
      expect(inspectedBody.run.managedCreation.observation.isolationRunId).toBe(registration.isolationRunId)
      const duplicate = await handlePost(actionRequest("create_managed_domain", local.run.runId), { orchestrator })
      expect(duplicate.status).toBe(409)
      expect((await duplicate.json()).code).toBe("MANAGED_CREATE_ALREADY_CLAIMED")
      const closed = await peer.stop()
      expect(closed.stateBeforeClose).toBe("created_inactive")
      expect(closed.isolationRunId).toBe(registration.isolationRunId)
      expect(closed.agentDockSessionId).toBe(observation.agentDockSessionId)
      expect(closed.remoteSessionId).toBe(observation.remoteSessionId)
      expect(closed.posts).toBe(1)
      expect(closed.gets).toBe(1)
      expect(closed.backendLaunch).toBe(true)
      expect(closed.backendCreate).toBe(true)
      expect(closed.backendObservation).toBe(true)
    } finally {
      await peer.stop()
    }
  }, 40000)
})

describe.skipIf(!peerPath || !helperPath)("DCOS -> actual Runtime HTTP -> registry -> existing ACP TEST helper", () => {
  it.each([false, true])("rejects the legacy non-isolated Go TEST observation, responseLost=%s, without retry", async (dropResponse) => {
    const local = await localRun()
    const peer = await startTestPeer(dropResponse)
    try {
      vi.stubEnv("DCOS_API_KEY", inboundKey)
      vi.stubEnv("DCOS_WRITE_TOKEN", "")
      // Exercise production startup-client configuration, never request-supplied
      // launch or credentials. The values below are exclusively test fixtures.
      const registration = registrationFor(peer.ready, local.run.runId)
      vi.stubEnv("DCOS_AGENTDOCK_MANAGED_ACCEPTANCE_JSON", JSON.stringify(registration))
      vi.stubEnv("DCOS_AGENTDOCK_MANAGED_AUTH_TOKEN", testBearer)
      const client = new ManagedDomainHttpClient()
      const orchestrator = new LocalMvpOrchestrator({ store: local.store, managedClient: client })
      const response = await handlePost(actionRequest("create_managed_domain", local.run.runId), { orchestrator })
      expect(response.status).toBe(dropResponse ? 504 : 409)
      const result = await response.json()
      expect(result.code).toBe(dropResponse ? "AGENTDOCK_MANAGED_RESULT_UNCERTAIN" : "AGENTDOCK_MANAGED_IDENTITY_MISMATCH")
      const beforeQuery = await new LocalMvpStore({ stateDir: local.root }).getRun(local.run.runId)
      expect(beforeQuery?.managedCreation?.state).toBe("uncertain")
      expect(beforeQuery?.managedCreation?.registration).toEqual(registration)
      expect(beforeQuery?.managedCreation?.observation).toBeUndefined()
      const resumed = new LocalMvpOrchestrator({ store: new LocalMvpStore({ stateDir: local.root }), managedClient: new ManagedDomainHttpClient() })
      const duplicate = await handlePost(actionRequest("create_managed_domain", local.run.runId), { orchestrator: resumed })
      expect(duplicate.status).toBe(409)
      expect((await duplicate.json()).code).toBe("MANAGED_CREATE_ALREADY_CLAIMED")
      const queried = await handlePost(actionRequest("inspect_managed_domain", local.run.runId), { orchestrator: resumed })
      expect(queried.status).toBe(409)
      expect((await queried.json()).code).toBe("AGENTDOCK_MANAGED_IDENTITY_MISMATCH")
      const readback = await new LocalMvpStore({ stateDir: local.root }).getRun(local.run.runId)
      expect(readback?.managedCreation?.state).toBe("uncertain")
      expect(readback?.managedCreation?.observation).toBeUndefined()
      expect(JSON.stringify(readback)).not.toContain(testBearer)
      const closed = await peer.stop()
      expect(closed.state).toBe("closed")
      expect(closed.posts).toBe(1)
      expect(closed.gets).toBe(1)
      expect(closed.methods["process/start"]).toBe(1)
      expect(closed.methods["session/new"]).toBe(1)
      expect(closed.methods["session/prompt"] ?? 0).toBe(0)
      expect(closed.methods.authenticate ?? 0).toBe(0)
    } finally {
      await peer.stop()
    }
  }, 40000)

  it("missing outbound authentication sends no request and starts no ACP test process", async () => {
    const local = await localRun()
    const peer = await startTestPeer(false)
    try {
      vi.stubEnv("DCOS_API_KEY", inboundKey)
      vi.stubEnv("DCOS_WRITE_TOKEN", "")
      const client = new ManagedDomainHttpClient({ registration: registrationFor(peer.ready, local.run.runId) })
      const orchestrator = new LocalMvpOrchestrator({ store: local.store, managedClient: client })
      const response = await handlePost(actionRequest("create_managed_domain", local.run.runId), { orchestrator })
      expect(response.status).toBe(503)
      expect((await response.json()).code).toBe("AGENTDOCK_MANAGED_AUTH_NOT_CONFIGURED")
      expect((await local.store.getRun(local.run.runId))?.managedCreation).toBeUndefined()
      const closed = await peer.stop()
      expect(closed.posts).toBe(0)
      expect(closed.gets).toBe(0)
      expect(closed.methods["process/start"] ?? 0).toBe(0)
      expect(closed.state).toBe("not_created")
    } finally {
      await peer.stop()
    }
  }, 40000)
})
