import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing, signRequest, verifyRequestSignature } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-04: Duplicate Nonce replay attack rejection", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("rejects exact Nonce replay with 409 ERR_NONCE_REPLAY and zero second execution", async () => {
    const sandbox = await createSandbox("ct04-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("counter.log", "init\n")

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct04", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct04", status: "active" }])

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
      proposal_id: "prop_ct04",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "low",
      target_resource: "file:///sandbox/counter.log",
      action: { type: "append_file", path: "counter.log", content: "executed-once\n" },
      preconditions: [{ type: "file_sha256", path: "counter.log", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })

    const fixedNonce = "nonce_ct04_fixed_1234567890"
    const first = await plane.dispatchRelease("prop_ct04", { nonce: fixedNonce })
    expect(first.status).toBe(202)
    await plane.waitForProposalState("prop_ct04", "EXECUTED")
    await adapter.drain()

    const afterFirst = await sandbox.readFileInfo("counter.log")
    expect(afterFirst.content).toBe("init\nexecuted-once\n")
    expect(adapter.tracker.totalExecutions).toBe(1)

    // Replay the exact same wire request (same headers + same Nonce + same rawBody)
    const replayRes = await fetch(adapter.releaseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...first.headers,
      },
      body: first.rawBody,
    })
    expect(replayRes.status).toBe(409)
    const replayBody = (await replayRes.json()) as { accepted: boolean; error_code: string }
    expect(replayBody.accepted).toBe(false)
    expect(replayBody.error_code).toBe("ERR_NONCE_REPLAY")

    await adapter.drain()

    // Strictly zero second side effect; file hash & mtimeMs identical
    expect(adapter.tracker.totalExecutions).toBe(1)
    expect(adapter.tracker.getCount(first.payload.release_id)).toBe(1)
    const afterReplay = await sandbox.readFileInfo("counter.log")
    expect(afterReplay.sha256).toBe(afterFirst.sha256)
    expect(afterReplay.mtimeMs).toBe(afterFirst.mtimeMs)

    const nonces = await store.readNoncesSnapshot()
    expect(nonces[fixedNonce]).toBeDefined()

    // CT-04(b): 15-char short nonce rejected with 401 ERR_INVALID_SIGNATURE and NOT recorded in nonces.json
    const shortNonce = "short_nonce_123"
    expect(shortNonce.length).toBe(15)
    const shortSigned = plane.signReleaseRequest(first.payload, { nonce: shortNonce })
    const shortRes = await fetch(adapter.releaseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...shortSigned.headers,
      },
      body: shortSigned.rawBody,
    })
    expect(shortRes.status).toBe(401)
    expect(((await shortRes.json()) as { error_code: string }).error_code).toBe(
      "ERR_INVALID_SIGNATURE",
    )

    // CT-04(c): 8-emoji nonce (UTF-16 length 16, non-ASCII) rejected with 401 ERR_INVALID_SIGNATURE and NOT recorded
    const emojiNonce = "😀".repeat(8)
    expect(emojiNonce.length).toBe(16)
    const emojiHeaders = signRequest({
      keyRing: c2t,
      method: "POST",
      pathWithQuery: "/release",
      rawBody: first.rawBody,
      nonce: emojiNonce,
    })
    const emojiVerify = verifyRequestSignature({
      keyRing: c2t,
      method: "POST",
      pathWithQuery: "/release",
      rawBody: first.rawBody,
      headers: emojiHeaders,
    })
    expect(emojiVerify.ok).toBe(false)
    if (!emojiVerify.ok) {
      expect(emojiVerify.statusCode).toBe(401)
      expect(emojiVerify.errorCode).toBe("ERR_INVALID_SIGNATURE")
    }

    // Verify neither malformed nonce was written to nonces.json
    const noncesAfter = await store.readNoncesSnapshot()
    expect(noncesAfter[shortNonce]).toBeUndefined()
    expect(noncesAfter[emojiNonce]).toBeUndefined()
    expect(Object.keys(noncesAfter)).toEqual([fixedNonce])
    expect(adapter.tracker.totalExecutions).toBe(1)
  })
})
