import { afterEach, describe, expect, it } from "vitest"
import { computeActionDigest } from "../../src/protocol/canonicalize"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import { KeyRing } from "../../src/protocol/signature"
import { ReferenceAdapterServer } from "../../src/server"
import { MockDcosControlPlane } from "../helpers/mock-dcos-plane"
import { createSandbox } from "../helpers/sandbox"

describe("CT-10: Release ID and Proposal ID authorization conflict rejection", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("returns 409 ERR_RELEASE_ID_CONFLICT on mutated authorization and 409 ERR_PROPOSAL_RELEASE_CONFLICT on duplicate proposal release", async () => {
    const sandbox = await createSandbox("ct10-")
    cleanups.push(() => sandbox.cleanup())

    const before = await sandbox.writeFile("authz.conf", "v=1\n")

    const c2t = new KeyRing([{ keyId: "kid_c2t_v1", secret: "c2t-secret-ct10", status: "active" }])
    const t2c = new KeyRing([{ keyId: "kid_t2c_v1", secret: "t2c-secret-ct10", status: "active" }])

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
      proposal_id: "prop_ct10_original",
      system_id: "sandbox-fs",
      audience: "bridge://sandbox-fs",
      risk_level: "low",
      target_resource: "file:///sandbox/authz.conf",
      action: { type: "write_file", path: "authz.conf", content: "v=2\n" },
      preconditions: [{ type: "file_sha256", path: "authz.conf", expected_sha256: before.sha256 }],
      callback_url: adapter.releaseUrl,
      reconcile_base_url: adapter.reconcileBaseUrl,
    })

    const first = await plane.dispatchRelease("prop_ct10_original")
    expect(first.status).toBe(202)
    await plane.waitForProposalState("prop_ct10_original", "EXECUTED")
    await adapter.drain()

    const afterFirst = await sandbox.readFileInfo("authz.conf")
    expect(afterFirst.content).toBe("v=2\n")
    expect(adapter.tracker.totalExecutions).toBe(1)

    // 10A: Same release_id with a DIFFERENT action_digest (even validly signed & matching action) -> 409 ERR_RELEASE_ID_CONFLICT
    const mutatedAction = { type: "write_file" as const, path: "authz.conf", content: "v=999\n" }
    const conflictPayloadDigest = {
      ...first.payload,
      action: mutatedAction,
      action_digest: computeActionDigest(mutatedAction),
    }
    const signedDigestConflict = plane.signReleaseRequest(conflictPayloadDigest)
    const resDigestConflict = await fetch(signedDigestConflict.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...signedDigestConflict.headers },
      body: signedDigestConflict.rawBody,
    })
    expect(resDigestConflict.status).toBe(409)
    const bodyDigestConflict = (await resDigestConflict.json()) as {
      error_code: string
      mismatched_fields: string[]
    }
    expect(bodyDigestConflict.error_code).toBe("ERR_RELEASE_ID_CONFLICT")
    expect(bodyDigestConflict.mismatched_fields).toContain("action_digest")

    // 10B: Same release_id with a DIFFERENT target_resource -> 409 ERR_RELEASE_ID_CONFLICT
    const conflictPayloadResource = {
      ...first.payload,
      target_resource: "file:///sandbox/other.conf",
    }
    const signedResourceConflict = plane.signReleaseRequest(conflictPayloadResource)
    const resResourceConflict = await fetch(signedResourceConflict.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...signedResourceConflict.headers },
      body: signedResourceConflict.rawBody,
    })
    expect(resResourceConflict.status).toBe(409)
    expect(((await resResourceConflict.json()) as { error_code: string }).error_code).toBe(
      "ERR_RELEASE_ID_CONFLICT",
    )

    // 10C: Same proposal_id with a DIFFERENT release_id -> 409 ERR_PROPOSAL_RELEASE_CONFLICT
    const conflictPayloadProposal = {
      ...first.payload,
      release_id: "rel_ct10_different_release_id",
    }
    const signedProposalConflict = plane.signReleaseRequest(conflictPayloadProposal)
    const resProposalConflict = await fetch(signedProposalConflict.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...signedProposalConflict.headers },
      body: signedProposalConflict.rawBody,
    })
    expect(resProposalConflict.status).toBe(409)
    const bodyProposalConflict = (await resProposalConflict.json()) as {
      error_code: string
      existing_release_id: string
    }
    expect(bodyProposalConflict.error_code).toBe("ERR_PROPOSAL_RELEASE_CONFLICT")
    expect(bodyProposalConflict.existing_release_id).toBe(first.payload.release_id)

    // 10D: Identical authorization with fresh Nonce still succeeds idempotently (200 OK + original Receipt)
    const signedIdempotent = plane.signReleaseRequest(first.payload)
    const resIdempotent = await fetch(signedIdempotent.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...signedIdempotent.headers },
      body: signedIdempotent.rawBody,
    })
    expect(resIdempotent.status).toBe(200)
    const bodyIdempotent = (await resIdempotent.json()) as {
      idempotent_replay: boolean
      state: string
      receipt: { release_id: string }
    }
    expect(bodyIdempotent.idempotent_replay).toBe(true)
    expect(bodyIdempotent.state).toBe("EXECUTED")
    expect(bodyIdempotent.receipt.release_id).toBe(first.payload.release_id)

    // Side effects strictly 1; file hash & mtimeMs completely unchanged; single release in ledger
    expect(adapter.tracker.totalExecutions).toBe(1)
    const afterAll = await sandbox.readFileInfo("authz.conf")
    expect(afterAll.sha256).toBe(afterFirst.sha256)
    expect(afterAll.mtimeMs).toBe(afterFirst.mtimeMs)
    const releases = await store.readReleasesSnapshot()
    expect(Object.keys(releases)).toEqual([first.payload.release_id])
  })
})
