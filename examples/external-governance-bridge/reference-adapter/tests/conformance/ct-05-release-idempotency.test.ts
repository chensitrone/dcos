import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-05: Control-plane retry with new Nonce + same release_id is idempotent", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("returns 200 OK with persisted Receipt on retry after lost response and keeps side effects at 1", async () => {
    const sandbox = await createSandbox("ct05-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("ledger.log", "start\n")

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct05", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct05", status: "active" }])

    const plane = new MockDcosControlPlane({
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
    })
    await plane.start()
    cleanups.push(() => plane.close())

    const store = new FileIdempotencyStore(sandbox.stateDir)
    const adapter = new ReferenceAdapterServer({
      systemId: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      sandboxDir: sandbox.filesDir,
      store,
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
    })
    await adapter.start()
    cleanups.push(() => adapter.close())

    await plane.submitProposal({
      proposal_id: "prop_ct05",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "low",
      target_resource: "file:///sandbox/ledger.log",
      action: { type: "append_file", path: "ledger.log", content: "charge=100\n" },
      preconditions: [{ type: "file_sha256", path: "ledger.log", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })

    // First delivery: adapter accepts & executes, but control plane loses the HTTP 202 response
    const nonce1 = "nonce_ct05_attempt_1_abcdef"
    const firstAttempt = await plane.dispatchRelease("prop_ct05", {
      nonce: nonce1,
      simulateLostResponse: true,
    })
    expect(firstAttempt.status).toBe(202)
    expect(plane.proposals.get("prop_ct05")?.state).toBe("DELIVERY_FAILED")

    // Wait for adapter's async execution to reach durable terminal EXECUTED state
    await adapter.drain()
    const afterFirst = await sandbox.readFileInfo("ledger.log")
    expect(afterFirst.content).toBe("start\ncharge=100\n")
    expect(adapter.tracker.totalExecutions).toBe(1)

    // Control plane retries the SAME release_id with a BRAND NEW Nonce
    // Reset control-plane state to DELIVERY_FAILED in case async receipt already arrived
    const rec = plane.proposals.get("prop_ct05")!
    rec.state = "DELIVERY_FAILED"

    const nonce2 = "nonce_ct05_attempt_2_987654"
    const retryAttempt = await plane.dispatchRelease("prop_ct05", {
      nonce: nonce2,
      overrides: { release_id: firstAttempt.payload.release_id },
    })

    expect(retryAttempt.status).toBe(200)
    expect(retryAttempt.body.idempotent_replay).toBe(true)
    expect(retryAttempt.body.state).toBe("EXECUTED")
    expect((retryAttempt.body.receipt as { release_id: string }).release_id).toBe(
      firstAttempt.payload.release_id,
    )

    await adapter.drain()

    // Side effects strictly 1; file hash & mtimeMs untouched on retry
    expect(adapter.tracker.totalExecutions).toBe(1)
    expect(adapter.tracker.getCount(firstAttempt.payload.release_id)).toBe(1)
    const afterRetry = await sandbox.readFileInfo("ledger.log")
    expect(afterRetry.sha256).toBe(afterFirst.sha256)
    expect(afterRetry.mtimeMs).toBe(afterFirst.mtimeMs)

    // Both distinct nonces recorded in nonces.json; single release in releases.json
    const nonces = await store.readNoncesSnapshot()
    expect(nonces[nonce1]).toBeDefined()
    expect(nonces[nonce2]).toBeDefined()
    const releases = await store.readReleasesSnapshot()
    expect(Object.keys(releases)).toEqual([firstAttempt.payload.release_id])
  })
})
