import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox, type TestSandbox } from "../helpers/sandbox"

describe("CT-01: Low-risk ALLOW direct execution", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("executes a low-risk ALLOW release exactly once and persists receipt evidence", async () => {
    const sandbox: TestSandbox = await createSandbox("ct01-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("app.conf", "mode=staging\n")
    await new Promise((r) => setTimeout(r, 20))

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct01", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct01", status: "active" }])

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

    const submitted = await plane.submitProposal({
      proposal_id: "prop_ct01",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "low",
      target_resource: "file:///sandbox/app.conf",
      action: { type: "write_file", path: "app.conf", content: "mode=active\n" },
      preconditions: [{ type: "file_sha256", path: "app.conf", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })
    expect(submitted.status).toBe(200)
    expect(submitted.record.verdict).toBe("ALLOW")
    expect(submitted.record.state).toBe("AUTHORIZED")

    const dispatch = await plane.dispatchRelease("prop_ct01")
    expect(dispatch.status).toBe(202)
    expect(dispatch.body.accepted).toBe(true)
    expect(dispatch.body.state).toBe("RELEASED")

    const finalRecord = await plane.waitForProposalState("prop_ct01", "EXECUTED")
    await adapter.drain()

    // Provable side-effect & sandbox file assertions
    expect(adapter.tracker.totalExecutions).toBe(1)
    expect(adapter.tracker.getCount(dispatch.payload.release_id)).toBe(1)

    const after = await sandbox.readFileInfo("app.conf")
    expect(after.content).toBe("mode=active\n")
    expect(after.sha256).not.toBe(before.sha256)
    expect(after.mtimeMs).toBeGreaterThanOrEqual(before.mtimeMs)

    // Durable ledger assertions
    const releases = await store.readReleasesSnapshot()
    expect(releases[dispatch.payload.release_id]?.state).toBe("EXECUTED")
    expect(releases[dispatch.payload.release_id]?.receipt?.evidence.file_sha256).toBe(after.sha256)
    expect(finalRecord.receipt?.evidence.execution_count).toBe(1)
  })
})
