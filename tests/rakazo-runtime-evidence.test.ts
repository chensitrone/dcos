import { describe, expect, it } from "vitest"

import { RakazoClient, RakazoClientError, type RakazoRuntimeIdentity } from "@/lib/runtimes/rakazo-client"
import { RakazoAdapter } from "@/lib/runtimes/rakazo-runtime"
import { createRuntimeEvidenceFacet } from "@/lib/runtime-evidence"

type FakeClient = {
  readRuntimeIdentity: () => Promise<RakazoRuntimeIdentity | null>
  login: () => Promise<void>
  resolveBotId: () => Promise<string>
  sendTask: () => Promise<{ taskId: string; runId: string; seq: number }>
  pollForBotReply: () => Promise<string>
}

function fakeClient(overrides: Partial<FakeClient> = {}): RakazoClient {
  const base: FakeClient = {
    readRuntimeIdentity: async () => ({ version: "0.1.0" }),
    login: async () => undefined,
    resolveBotId: async () => "bot-1",
    sendTask: async () => ({ taskId: "provider-task-1", runId: "run-1", seq: 42 }),
    pollForBotReply: async () => "DONE",
  }
  return { ...base, ...overrides } as unknown as RakazoClient
}

function adapter(client: RakazoClient): RakazoAdapter {
  return new RakazoAdapter({
    baseUrl: "http://127.0.0.1:3100",
    email: "test@example.invalid",
    password: "x",
    client,
  })
}

describe("DCOS-RAKAZO-RUNTIME-EVIDENCE-METADATA-1", () => {
  it("reads runtime-owned version from public /rpc/health", async () => {
    const client = new RakazoClient({
      baseUrl: "http://127.0.0.1:3100",
      email: "test@example.invalid",
      password: "x",
      fetchImpl: (async (url, init) => {
        expect(String(url)).toBe("http://127.0.0.1:3100/rpc/health")
        expect(init?.method).toBe("POST")
        return new Response(JSON.stringify({ json: { ok: true, version: "0.1.0" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }) as typeof fetch,
    })

    await expect(client.readRuntimeIdentity()).resolves.toEqual({ version: "0.1.0" })
  })

  it("treats missing/unavailable/invalid RPC health version as metadata GAP instead of inventing a version", async () => {
    const missing = new RakazoClient({
      baseUrl: "http://127.0.0.1:3100",
      email: "test@example.invalid",
      password: "x",
      fetchImpl: (async () => new Response(JSON.stringify({ json: { ok: true } }), { status: 200 })) as typeof fetch,
    })
    const unavailable = new RakazoClient({
      baseUrl: "http://127.0.0.1:3100",
      email: "test@example.invalid",
      password: "x",
      fetchImpl: (async () => {
        throw new TypeError("offline")
      }) as typeof fetch,
    })

    const placeholder = new RakazoClient({
      baseUrl: "http://127.0.0.1:3100",
      email: "test@example.invalid",
      password: "x",
      fetchImpl: (async () => new Response(JSON.stringify({ json: { ok: true, version: "unknown" } }), { status: 200 })) as typeof fetch,
    })

    await expect(missing.readRuntimeIdentity()).resolves.toBeNull()
    await expect(unavailable.readRuntimeIdentity()).resolves.toBeNull()
    await expect(placeholder.readRuntimeIdentity()).resolves.toBeNull()
  })

  it("emits Rakazo observation metadata only when runtime revision and provider run identity both exist", async () => {
    const result = await adapter(fakeClient()).execute({
      externalExecutionId: "exec-rakazo-1",
      taskId: "TASK-RAKAZO-1",
      instruction: "reply DONE",
    })

    expect(result.status).toBe("succeeded")
    expect(result.providerExecutionRef).toBe("run-1")
    expect(result.runtimeEvidence).toEqual({
      runtimeVersion: "0.1.0",
      sessionRef: "rakazo-run://run-1",
      adapterId: "rakazo",
      sourceEvidenceRef: "rakazo-run://run-1",
      adapterExtension: {
        taskId: "provider-task-1",
        seq: 42,
        versionSource: "/rpc/health",
      },
    })

    const metadata = result.runtimeEvidence!
    const facet = createRuntimeEvidenceFacet({
      executionId: result.executionId,
      dispatchId: "dispatch-rakazo-1",
      runtimeId: result.runtimeId,
      runtimeVersion: metadata.runtimeVersion,
      providerId: "rakazo-internal",
      sessionRef: metadata.sessionRef,
      lifecycleState: "completed",
      observedAt: "2026-08-23T14:40:00.000Z",
      sourceEvidenceRef: metadata.sourceEvidenceRef,
      adapterExtension: { [metadata.adapterId]: metadata.adapterExtension },
    })
    expect(facet).toMatchObject({
      runtimeId: "rakazo",
      runtimeVersion: "0.1.0",
      sessionRef: "rakazo-run://run-1",
      trustLevel: "observed",
      finalTruthAuthority: false,
    })
  })

  it("allows a successful Rakazo execution to remain an explicit runtime-evidence GAP when revision is unavailable", async () => {
    const result = await adapter(fakeClient({ readRuntimeIdentity: async () => null })).execute({
      externalExecutionId: "exec-rakazo-gap",
      taskId: "TASK-RAKAZO-GAP",
      instruction: "reply DONE",
    })

    expect(result.status).toBe("succeeded")
    expect(result.providerExecutionRef).toBe("run-1")
    expect(result.runtimeEvidence).toBeUndefined()
  })

  it("preserves run identity and failed runtime observation when failure happens after the provider run is created", async () => {
    const result = await adapter(
      fakeClient({
        pollForBotReply: async () => {
          throw new RakazoClientError("timeout", "timed out")
        },
      }),
    ).execute({
      externalExecutionId: "exec-rakazo-failed",
      taskId: "TASK-RAKAZO-FAILED",
      instruction: "reply DONE",
    })

    expect(result.status).toBe("failed")
    expect(result.error?.code).toBe("runtime_timeout")
    expect(result.providerExecutionRef).toBe("run-1")
    expect(result.runtimeEvidence?.runtimeVersion).toBe("0.1.0")
    expect(result.runtimeEvidence?.sessionRef).toBe("rakazo-run://run-1")
  })

  it("does not fabricate a sessionRef when execution fails before a provider run exists", async () => {
    const result = await adapter(
      fakeClient({
        login: async () => {
          throw new RakazoClientError("login_failed", "no login", 401)
        },
      }),
    ).execute({
      externalExecutionId: "exec-rakazo-no-run",
      taskId: "TASK-RAKAZO-NO-RUN",
      instruction: "reply DONE",
    })

    expect(result.status).toBe("failed")
    expect(result.providerExecutionRef).toBeUndefined()
    expect(result.runtimeEvidence).toBeUndefined()
  })
})
