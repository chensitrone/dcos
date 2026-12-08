import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-07: Resource drift during HELD aborts execution with STALE_REJECTED", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("aborts before mutation and reports STALE_REJECTED when file_sha256 drifts while HELD", async () => {
    const sandbox = await createSandbox("ct07-")
    cleanups.push(() => sandbox.cleanup())

    const initial = await sandbox.writeFile("nginx.conf", "worker_processes 2;\n")

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct07", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct07", status: "active" }])

    const plane = new MockDcosControlPlane({
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
    })
    await plane.start()
    cleanups.push(() => plane.close())

    const store = new FileIdempotencyStore(sandbox.stateDir)
    const serviceStates = new Map<"nginx", "healthy" | "degraded" | "stopped">([["nginx", "healthy"]])
    const adapter = new ReferenceAdapterServer({
      systemId: "sandbox-nginx",
      audience: "bridge://sandbox-nginx",
      sandboxDir: sandbox.filesDir,
      store,
      controlToTargetKeyRing: c2t,
      targetToControlKeyRing: t2c,
      serviceStates,
    })
    await adapter.start()
    cleanups.push(() => adapter.close())

    await plane.submitProposal({
      proposal_id: "prop_ct07",
      system_id: "sandbox-nginx",
      audience: "bridge://sandbox-nginx",
      risk_level: "high",
      target_resource: "file:///sandbox/nginx.conf",
      action: { type: "write_file", path: "nginx.conf", content: "worker_processes 8;\n" },
      preconditions: [
        { type: "file_sha256", path: "nginx.conf", expected_sha256: initial.sha256 },
        { type: "service_health", service_name: "nginx", expected_status: "healthy" },
      ],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })

    // External drift occurs while proposal is HELD
    await new Promise((r) => setTimeout(r, 20))
    const drifted = await sandbox.writeFile("nginx.conf", "worker_processes 4; # hotfix\n")

    plane.approveHold("prop_ct07")
    const dispatch = await plane.dispatchRelease("prop_ct07")
    expect(dispatch.status).toBe(202)

    const finalRecord = await plane.waitForProposalState("prop_ct07", "STALE_REJECTED")
    await adapter.drain()

    // Zero side effects; externally drifted file preserved intact
    expect(adapter.tracker.totalExecutions).toBe(0)
    expect(adapter.tracker.getCount(dispatch.payload.release_id)).toBe(0)

    const after = await sandbox.readFileInfo("nginx.conf")
    expect(after.content).toBe("worker_processes 4; # hotfix\n")
    expect(after.sha256).toBe(drifted.sha256)
    expect(after.mtimeMs).toBe(drifted.mtimeMs)

    // Both adapter ledger and control plane agree on STALE_REJECTED
    expect(finalRecord.receipt?.error_code).toBe("ERR_PRECONDITION_FAILED")
    expect(finalRecord.receipt?.evidence.failed_precondition?.type).toBe("file_sha256")
    const releases = await store.readReleasesSnapshot()
    expect(releases[dispatch.payload.release_id]?.state).toBe("STALE_REJECTED")
  })
})
