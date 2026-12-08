import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-08: Outbound receipt outage -> RECEIPT_TIMEOUT -> RECONCILIATION_REQUIRED -> EXECUTED", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("never overwrites RELEASED to EXEC_FAILED on receipt outage and converges via reconciliation", async () => {
    const sandbox = await createSandbox("ct08-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("state.txt", "v1\n")

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct08", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct08", status: "active" }])

    const plane = new MockDcosControlPlane({
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
    })
    await plane.start()
    cleanups.push(() => plane.close())

    let outboundBlocked = true
    const store = new FileIdempotencyStore(sandbox.stateDir)
    const adapter = new ReferenceAdapterServer({
      systemId: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      sandboxDir: sandbox.filesDir,
      store,
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
      receiptMaxRetries: 2,
      receiptBaseDelayMs: 5,
      isReceiptOutboundBlocked: () => outboundBlocked,
    })
    await adapter.start()
    cleanups.push(() => adapter.close())

    await plane.submitProposal({
      proposal_id: "prop_ct08",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "low",
      target_resource: "file:///sandbox/state.txt",
      action: { type: "write_file", path: "state.txt", content: "v2\n" },
      preconditions: [{ type: "file_sha256", path: "state.txt", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })

    const dispatch = await plane.dispatchRelease("prop_ct08")
    expect(dispatch.status).toBe(202)

    // Adapter executes locally, but outbound receipt delivery fails due to network partition
    await adapter.drain()
    expect(adapter.tracker.totalExecutions).toBe(1)
    expect(plane.receivedReceipts).toHaveLength(0)

    // Control plane hits receipt timeout -> moves observation state to RECONCILIATION_REQUIRED
    const timedOut = plane.markReceiptTimeout("prop_ct08")
    expect(timedOut.state).toBe("RELEASED")
    expect(timedOut.stateHistory).not.toContain("EXEC_FAILED")
    expect(timedOut.observationHistory).toEqual(
      expect.arrayContaining(["RECEIPT_PENDING", "RECEIPT_TIMEOUT", "RECONCILIATION_REQUIRED"]),
    )

    // Network recovers -> control plane actively reconciles via GET /receipts/:releaseId
    outboundBlocked = false
    const recon = await plane.reconcileRelease("prop_ct08")
    expect(recon.status).toBe(200)
    expect(recon.body.state).toBe("EXECUTED")

    const converged = plane.proposals.get("prop_ct08")!
    expect(converged.state).toBe("EXECUTED")
    expect(converged.observationState).toBe("RECEIPT_RECEIVED")
    expect(converged.stateHistory).not.toContain("EXEC_FAILED")
    expect(converged.receipt?.evidence.execution_count).toBe(1)

    // Side effects strictly 1; file updated cleanly
    expect(adapter.tracker.totalExecutions).toBe(1)
    const after = await sandbox.readFileInfo("state.txt")
    expect(after.content).toBe("v2\n")
    expect(after.sha256).not.toBe(before.sha256)
  })
})
