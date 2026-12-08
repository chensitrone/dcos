import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-12: Crash recovery after execution / before receipt and stale in-flight reconciliation", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("recovers crash-after-execution from durable evidence ledger and converges to EXECUTED with total side effects <= 1", async () => {
    const sandbox = await createSandbox("ct12-exec-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("crash.txt", "before-crash\n")

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct12", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct12", status: "active" }])

    const plane = new MockDcosControlPlane({
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
    })
    await plane.start()
    cleanups.push(() => plane.close())

    let clockMs = Date.now()
    const store1 = new FileIdempotencyStore(sandbox.stateDir)
    const adapter1 = new ReferenceAdapterServer({
      systemId: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      sandboxDir: sandbox.filesDir,
      store: store1,
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
      simulateCrashAfterExecution: () => true,
      staleRecoveryThresholdMs: 5_000,
      nowMs: () => clockMs,
    })
    await adapter1.start()

    await plane.submitProposal({
      proposal_id: "prop_ct12_exec",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "low",
      target_resource: "file:///sandbox/crash.txt",
      action: { type: "write_file", path: "crash.txt", content: "executed-before-crash\n" },
      preconditions: [{ type: "file_sha256", path: "crash.txt", expected_sha256: before.sha256 }],
      callback_url: adapter1.releaseUrl,
      reconcile_base_url: adapter1.reconcileBaseUrl,
    })

    const dispatch = await plane.dispatchRelease("prop_ct12_exec")
    expect(dispatch.status).toBe(202)
    await adapter1.drain()

    // Adapter 1 executed once, wrote executions.json, then crashed before finalizing releases.json or sending EXECUTED receipt
    expect(adapter1.tracker.totalExecutions).toBe(1)
    const afterCrash = await sandbox.readFileInfo("crash.txt")
    expect(afterCrash.content).toBe("executed-before-crash\n")
    expect((await store1.getRelease(dispatch.payload.release_id))?.state).toBe("EXECUTING")
    expect((await store1.readExecutionsSnapshot())[dispatch.payload.release_id]).toBeDefined()

    // Shut down crashed adapter 1
    await adapter1.close()

    // Control plane marks RECEIPT_TIMEOUT -> RECONCILIATION_REQUIRED (never EXEC_FAILED)
    const timedOut = plane.markReceiptTimeout("prop_ct12_exec")
    expect(timedOut.stateHistory).not.toContain("EXEC_FAILED")

    // Advance clock past staleRecoveryThresholdMs and start fresh Adapter 2 on the same stateDir
    clockMs += 10_000
    const store2 = new FileIdempotencyStore(sandbox.stateDir)
    const adapter2 = new ReferenceAdapterServer({
      systemId: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      sandboxDir: sandbox.filesDir,
      store: store2,
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
      staleRecoveryThresholdMs: 5_000,
      nowMs: () => clockMs,
    })
    await adapter2.start()
    cleanups.push(() => adapter2.close())

    // Update reconcile_base_url to restarted adapter2 port and reconcile
    plane.proposals.get("prop_ct12_exec")!.proposal.reconcile_base_url = adapter2.reconcileBaseUrl
    const recon = await plane.reconcileRelease("prop_ct12_exec")
    expect(recon.status).toBe(200)
    expect(recon.body.state).toBe("EXECUTED")
    expect(recon.body.recovered_from_crash).toBe(true)
    expect(recon.body.reconciliation_required).toBe(true)

    // Control plane retries POST /release with new Nonce on restarted adapter2 -> returns 200 OK with recovered receipt, ZERO re-execution
    const retrySigned = plane.signReleaseRequest(dispatch.payload, {
      callbackUrl: adapter2.releaseUrl,
      timestampMs: clockMs,
    })
    const retryRes = await fetch(retrySigned.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...retrySigned.headers },
      body: retrySigned.rawBody,
    })
    expect(retryRes.status).toBe(200)
    expect(((await retryRes.json()) as { idempotent_replay: boolean }).idempotent_replay).toBe(true)

    // Total side effects strictly <= 1 (1 in adapter1, 0 in adapter2)
    expect(adapter1.tracker.totalExecutions + adapter2.tracker.totalExecutions).toBe(1)
    expect(adapter2.tracker.totalExecutions).toBe(0)
    const afterRecovery = await sandbox.readFileInfo("crash.txt")
    expect(afterRecovery.sha256).toBe(afterCrash.sha256)
    expect(afterRecovery.mtimeMs).toBe(afterCrash.mtimeMs)
  })

  it("marks stale RELEASED record without execution evidence as RECONCILIATION_REQUIRED and blocks duplicate execution", async () => {
    const sandbox = await createSandbox("ct12-stale-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("unexecuted.txt", "original\n")
    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct12b", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct12b", status: "active" }])

    const plane = new MockDcosControlPlane({
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
    })
    await plane.start()
    cleanups.push(() => plane.close())

    const store = new FileIdempotencyStore(sandbox.stateDir)
    const staleAtIso = new Date(Date.now() - 60_000).toISOString()

    await plane.submitProposal({
      proposal_id: "prop_ct12_stale",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "low",
      target_resource: "file:///sandbox/unexecuted.txt",
      action: { type: "write_file", path: "unexecuted.txt", content: "should-not-run\n" },
      preconditions: [{ type: "file_sha256", path: "unexecuted.txt", expected_sha256: before.sha256 }],
      callback_url: "http://127.0.0.1:1/release",
      reconcile_base_url: "http://127.0.0.1:1/receipts",
    })
    const releasePayload = plane.buildReleasePayload("prop_ct12_stale")

    // Seed a stuck RELEASED record from an earlier crashed process (no entry in executions.json)
    await store.acceptReleaseWithNonce(
      "nonce_from_before_crash",
      { recordedAt: staleAtIso, releaseId: releasePayload.release_id },
      {
        release_id: releasePayload.release_id,
        proposal_id: releasePayload.proposal_id,
        hold_id: releasePayload.hold_id,
        system_id: releasePayload.system_id,
        audience: releasePayload.audience,
        target_resource: releasePayload.target_resource,
        action_digest: releasePayload.action_digest,
        key_id: releasePayload.key_id,
        state: "RELEASED",
        accepted_at: staleAtIso,
        updated_at: staleAtIso,
      },
    )

    // Boot adapter -> startup crash recovery marks stuck record as RECONCILIATION_REQUIRED
    const adapter = new ReferenceAdapterServer({
      systemId: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      sandboxDir: sandbox.filesDir,
      store,
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
      staleRecoveryThresholdMs: 5_000,
    })
    await adapter.start()
    cleanups.push(() => adapter.close())

    const recovered = await store.getRelease(releasePayload.release_id)
    expect(recovered?.state).toBe("RECONCILIATION_REQUIRED")
    expect(recovered?.reconciliation_required).toBe(true)

    // Control-plane retry with new Nonce returns RECONCILIATION_REQUIRED without triggering side effects
    const retrySigned = plane.signReleaseRequest(releasePayload, { callbackUrl: adapter.releaseUrl })
    const retryRes = await fetch(retrySigned.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...retrySigned.headers },
      body: retrySigned.rawBody,
    })
    expect(retryRes.status).toBe(202)
    const retryBody = (await retryRes.json()) as {
      idempotent_replay: boolean
      state: string
      reconciliation_required: boolean
    }
    expect(retryBody.idempotent_replay).toBe(true)
    expect(retryBody.state).toBe("RECONCILIATION_REQUIRED")
    expect(retryBody.reconciliation_required).toBe(true)

    await adapter.drain()
    expect(adapter.tracker.totalExecutions).toBe(0)
    const after = await sandbox.readFileInfo("unexecuted.txt")
    expect(after.sha256).toBe(before.sha256)
    expect(after.mtimeMs).toBe(before.mtimeMs)
  })
})
