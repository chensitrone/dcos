import { afterEach, describe, expect, it } from "vitest"
import { CanonicalizeError, canonicalizeJson } from "../../src/protocol/canonicalize"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-06: Pre-execution parameter tampering rejected via action_digest mismatch", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("rejects tampered action payload with 422 ERR_ACTION_DIGEST_MISMATCH and zero side effects", async () => {
    const sandbox = await createSandbox("ct06-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("policy.json", "{\"limit\":100}\n")

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct06", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct06", status: "active" }])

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
      proposal_id: "prop_ct06",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "high",
      target_resource: "file:///sandbox/policy.json",
      action: { type: "write_file", path: "policy.json", content: "{\"limit\":200}\n" },
      preconditions: [{ type: "file_sha256", path: "policy.json", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })
    plane.approveHold("prop_ct06")

    // Tamper action.content while keeping original approved action_digest
    const dispatch = await plane.dispatchRelease("prop_ct06", {
      overrides: {
        action: { type: "write_file", path: "policy.json", content: "{\"limit\":999999}\n" },
      },
    })
    expect(dispatch.status).toBe(422)
    expect(dispatch.body.accepted).toBe(false)
    expect(dispatch.body.error_code).toBe("ERR_ACTION_DIGEST_MISMATCH")

    await adapter.drain()

    // Zero side effects, file untouched, no release persisted
    expect(adapter.tracker.totalExecutions).toBe(0)
    const after = await sandbox.readFileInfo("policy.json")
    expect(after.content).toBe("{\"limit\":100}\n")
    expect(after.sha256).toBe(before.sha256)
    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect(Object.keys(await store.readReleasesSnapshot())).toHaveLength(0)

    // CT-06(b): Normative UTF-16 key order vector {"\ue000":1,"😀":2} -> {"😀":2,"\ue000":1} & no HTML escaping
    expect(canonicalizeJson({ "\ue000": 1, "😀": 2 })).toBe('{"😀":2,"\ue000":1}')
    expect(canonicalizeJson({ html: "<a&b>", sep: "\u2028\u2029" })).toBe(
      '{"html":"<a&b>","sep":"\u2028\u2029"}',
    )

    // CT-06(c): Non-safe-integer numbers and lone UTF-16 surrogates rejected with 400 ERR_INVALID_PAYLOAD
    expect(() => canonicalizeJson({ n: 1.5 })).toThrow(CanonicalizeError)
    expect(() => canonicalizeJson({ n: -0 })).toThrow(CanonicalizeError)
    expect(() => canonicalizeJson({ n: Number.MAX_SAFE_INTEGER + 1 })).toThrow(CanonicalizeError)
    expect(() => canonicalizeJson({ s: "bad\uD800str" })).toThrow(CanonicalizeError)

    const floatPayload = plane.buildReleasePayload("prop_ct06", {
      action: { type: "write_file", path: "policy.json", content: "x", ratio: 1.5 },
    })
    const floatSigned = plane.signReleaseRequest(floatPayload)
    const floatRes = await fetch(floatSigned.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...floatSigned.headers },
      body: floatSigned.rawBody,
    })
    expect(floatRes.status).toBe(400)
    expect(((await floatRes.json()) as { error_code: string }).error_code).toBe(
      "ERR_INVALID_PAYLOAD",
    )

    const surrogatePayload = plane.buildReleasePayload("prop_ct06", {
      action: { type: "write_file", path: "policy.json", content: "bad\uD800str" },
    })
    const surrogateSigned = plane.signReleaseRequest(surrogatePayload)
    const surrogateRes = await fetch(surrogateSigned.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...surrogateSigned.headers },
      body: surrogateSigned.rawBody,
    })
    expect(surrogateRes.status).toBe(400)
    expect(((await surrogateRes.json()) as { error_code: string }).error_code).toBe(
      "ERR_INVALID_PAYLOAD",
    )
  })
})
