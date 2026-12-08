import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-02: High-risk HOLD -> human APPROVED -> RELEASED -> EXECUTED", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("blocks execution while HELD and executes exactly once after human approval", async () => {
    const sandbox = await createSandbox("ct02-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("deploy.yaml", "replicas: 2\n")

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct02", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct02", status: "active" }])

    const plane = new MockDcosControlPlane({
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
    })
    await plane.start()
    cleanups.push(() => plane.close())

    const store = new FileIdempotencyStore(sandbox.stateDir)
    const adapter = new ReferenceAdapterServer({
      systemId: "sandbox-deploy",
      audience: "bridge://sandbox-deploy",
      sandboxDir: sandbox.filesDir,
      store,
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
    })
    await adapter.start()
    cleanups.push(() => adapter.close())

    const submitted = await plane.submitProposal({
      proposal_id: "prop_ct02",
      system_id: "sandbox-deploy",
      audience: "bridge://sandbox-deploy",
      risk_level: "high",
      target_resource: "file:///sandbox/deploy.yaml",
      action: { type: "write_file", path: "deploy.yaml", content: "replicas: 10\n" },
      preconditions: [{ type: "file_sha256", path: "deploy.yaml", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })
    expect(submitted.record.verdict).toBe("HOLD")
    expect(submitted.record.state).toBe("HELD")
    expect(submitted.record.hold_id).toBeTruthy()

    // While HELD: zero side effects, file completely untouched
    const whileHeld = await sandbox.readFileInfo("deploy.yaml")
    expect(adapter.tracker.totalExecutions).toBe(0)
    expect(whileHeld.sha256).toBe(before.sha256)
    expect(whileHeld.mtimeMs).toBe(before.mtimeMs)
    expect(Object.keys(await store.readReleasesSnapshot())).toHaveLength(0)

    await new Promise((r) => setTimeout(r, 20))

    // Human approves HOLD -> APPROVED -> DISPATCHING -> RELEASED -> EXECUTED
    plane.approveHold("prop_ct02")
    const dispatch = await plane.dispatchRelease("prop_ct02")
    expect(dispatch.status).toBe(202)

    const finalRecord = await plane.waitForProposalState("prop_ct02", "EXECUTED")
    await adapter.drain()

    expect(finalRecord.stateHistory).toEqual(
      expect.arrayContaining(["PROPOSED", "HELD", "APPROVED", "DISPATCHING", "RELEASED", "EXECUTED"]),
    )
    expect(finalRecord.receipt?.hold_id).toBe(submitted.record.hold_id)
    expect(adapter.tracker.totalExecutions).toBe(1)
    expect(adapter.tracker.getCount(dispatch.payload.release_id)).toBe(1)

    const after = await sandbox.readFileInfo("deploy.yaml")
    expect(after.content).toBe("replicas: 10\n")
    expect(after.sha256).not.toBe(before.sha256)
    expect(after.mtimeMs).toBeGreaterThanOrEqual(before.mtimeMs)
  })
})
