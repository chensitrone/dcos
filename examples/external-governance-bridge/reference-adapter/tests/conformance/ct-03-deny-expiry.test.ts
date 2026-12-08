import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-03: Human DENY and TTL EXPIRED produce zero side effects", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("produces zero side effects on human DENY and rejects expired Release credentials with 410", async () => {
    const sandbox = await createSandbox("ct03-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("protected.txt", "immutable-state\n")

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct03", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct03", status: "active" }])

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

    // Case A: Human DENY
    await plane.submitProposal({
      proposal_id: "prop_ct03_deny",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "high",
      target_resource: "file:///sandbox/protected.txt",
      action: { type: "write_file", path: "protected.txt", content: "should-not-write" },
      preconditions: [{ type: "file_sha256", path: "protected.txt", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })
    const denied = plane.denyHold("prop_ct03_deny")
    expect(denied.state).toBe("DENIED")

    // Case B: Control-plane TTL EXPIRED + direct delivery of expired Release credential rejected (410)
    await plane.submitProposal({
      proposal_id: "prop_ct03_expire",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "high",
      target_resource: "file:///sandbox/protected.txt",
      action: { type: "write_file", path: "protected.txt", content: "expired-write" },
      preconditions: [{ type: "file_sha256", path: "protected.txt", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })
    const expired = plane.expireHold("prop_ct03_expire")
    expect(expired.state).toBe("EXPIRED")

    const expiredPayload = plane.buildReleasePayload("prop_ct03_expire", {
      expires_at: new Date(Date.now() - 5_000).toISOString(),
    })
    const signed = plane.signReleaseRequest(expiredPayload)
    const res = await fetch(signed.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...signed.headers },
      body: signed.rawBody,
    })
    expect(res.status).toBe(410)
    const body = (await res.json()) as { error_code: string }
    expect(body.error_code).toBe("ERR_RELEASE_EXPIRED")

    await adapter.drain()

    // Zero side effects, file untouched, no release persisted
    expect(adapter.tracker.totalExecutions).toBe(0)
    const after = await sandbox.readFileInfo("protected.txt")
    expect(after.sha256).toBe(before.sha256)
    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect(Object.keys(await store.readReleasesSnapshot())).toHaveLength(0)
  })
})
