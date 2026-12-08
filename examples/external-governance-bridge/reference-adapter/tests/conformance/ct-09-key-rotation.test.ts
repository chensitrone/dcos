import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing, signRequest } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-09: Key rotation (kid_v1 -> kid_v2) during active HELD window", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("verifies seamlessly across kid_v1 (retiring) and kid_v2 (active), and rejects revoked keys", async () => {
    const sandbox = await createSandbox("ct09-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("keys.txt", "before-rotation\n")

    const c2t = new KeyRing([{ keyId: "kid_v1", secret: "c2t-secret-v1", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-v1", status: "active" }])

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

    // Proposal submitted while kid_v1 / kid_t2c_v1 are active
    await plane.submitProposal({
      proposal_id: "prop_ct09",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "high",
      target_resource: "file:///sandbox/keys.txt",
      action: { type: "write_file", path: "keys.txt", content: "after-rotation\n" },
      preconditions: [{ type: "file_sha256", path: "keys.txt", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })
    expect(plane.proposals.get("prop_ct09")?.state).toBe("HELD")

    // Rotate both key rings while HELD: v1 -> retiring, v2 -> active
    c2t.rotate("kid_v2", "c2t-secret-v2")
    t2c.rotate("kid_t2c_v2", "t2c-secret-v2")

    // Approve and dispatch using newly active kid_v2
    plane.approveHold("prop_ct09")
    const dispatch = await plane.dispatchRelease("prop_ct09")
    expect(dispatch.status).toBe(202)
    expect(dispatch.payload.key_id).toBe("kid_v2")

    const finalRecord = await plane.waitForProposalState("prop_ct09", "EXECUTED")
    await adapter.drain()
    expect(finalRecord.state).toBe("EXECUTED")
    expect(adapter.tracker.totalExecutions).toBe(1)

    // Retiring key kid_v1 still verifies on reconciliation GET /receipts/:releaseId
    const reconcilePath = `/receipts/${encodeURIComponent(dispatch.payload.release_id)}`
    const retiringHeaders = signRequest({
      keyRing: c2t,
      method: "GET",
      pathWithQuery: reconcilePath,
      rawBody: "",
      keyId: "kid_v1",
    })
    const retiringRes = await fetch(`${adapter.baseUrl}${reconcilePath}`, {
      method: "GET",
      headers: retiringHeaders,
    })
    expect(retiringRes.status).toBe(200)

    // Once kid_v1 is revoked, requests signed with kid_v1 are rejected with 401 ERR_INVALID_SIGNATURE
    c2t.revoke("kid_v1")
    const revokedRes = await fetch(`${adapter.baseUrl}${reconcilePath}`, {
      method: "GET",
      headers: retiringHeaders,
    })
    expect(revokedRes.status).toBe(401)
    const revokedBody = (await revokedRes.json()) as { error_code: string }
    expect(revokedBody.error_code).toBe("ERR_INVALID_SIGNATURE")

    // Final file & side-effect count verification
    expect(adapter.tracker.totalExecutions).toBe(1)
    const after = await sandbox.readFileInfo("keys.txt")
    expect(after.content).toBe("after-rotation\n")
    expect(after.sha256).not.toBe(before.sha256)
  })
})
