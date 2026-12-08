import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import type { ReleaseRecord } from "../../src/protocol/release-verifier"
import { createSandbox } from "../helpers/sandbox"

const hereDir = path.dirname(fileURLToPath(import.meta.url))
const workerScript = path.resolve(hereDir, "../helpers/store-race-worker.ts")
const repoRoot = path.resolve(hereDir, "../../../../..")
const tsxCli = path.resolve(repoRoot, "node_modules/tsx/dist/cli.mjs")

function runWorker(input: {
  stateDir: string
  nonce: string
  record: ReleaseRecord
}): Promise<{ kind: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, workerScript, JSON.stringify(input)], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8")
    })
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8")
    })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Worker exited with ${code}: ${stderr}`))
        return
      }
      try {
        resolve(JSON.parse(stdout.trim()) as { kind: string })
      } catch (err) {
        reject(new Error(`Invalid worker JSON "${stdout}": ${(err as Error).message}`))
      }
    })
  })
}

function makeRecord(overrides: Partial<ReleaseRecord>): ReleaseRecord {
  const now = new Date().toISOString()
  return {
    release_id: "rel_mp_default",
    proposal_id: "prop_mp_default",
    hold_id: "hold_mp_1",
    system_id: "sandbox-fs",
    audience: "bridge://sandbox-fs",
    target_resource: "file:///sandbox/mp.txt",
    action_digest: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
    key_id: "kid_v1",
    state: "RELEASED",
    accepted_at: now,
    updated_at: now,
    ...overrides,
  }
}

describe("CT-11: Multi-process concurrent FileIdempotencyStore contention", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("serializes concurrent child processes under wx cross-process lock with zero corruption or double-accept", async () => {
    const sandbox = await createSandbox("ct11-")
    cleanups.push(() => sandbox.cleanup())
    const store = new FileIdempotencyStore(sandbox.stateDir)

    // Race 1: 5 processes race to accept the SAME release_id with distinct Nonces -> strictly 1 accepted, 4 idempotent_replay
    const sharedRec = makeRecord({ release_id: "rel_race_same", proposal_id: "prop_race_same" })
    const sameReleaseResults = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        runWorker({
          stateDir: sandbox.stateDir,
          nonce: `nonce_race1_${i}_${Date.now()}`,
          record: sharedRec,
        }),
      ),
    )
    expect(sameReleaseResults.filter((r) => r.kind === "accepted")).toHaveLength(1)
    expect(sameReleaseResults.filter((r) => r.kind === "idempotent_replay")).toHaveLength(4)

    // Race 2: 4 processes race with the EXACT SAME Nonce -> strictly 1 accepted, 3 nonce_replay
    const sharedNonce = `nonce_race2_shared_${Date.now()}`
    const sameNonceResults = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        runWorker({
          stateDir: sandbox.stateDir,
          nonce: sharedNonce,
          record: makeRecord({
            release_id: `rel_race2_${i}`,
            proposal_id: `prop_race2_${i}`,
          }),
        }),
      ),
    )
    expect(sameNonceResults.filter((r) => r.kind === "accepted")).toHaveLength(1)
    expect(sameNonceResults.filter((r) => r.kind === "nonce_replay")).toHaveLength(3)

    // Race 3: 4 processes race to bind DIFFERENT release_ids to the SAME proposal_id -> strictly 1 accepted, 3 proposal_conflict
    const sameProposalResults = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        runWorker({
          stateDir: sandbox.stateDir,
          nonce: `nonce_race3_${i}_${Date.now()}`,
          record: makeRecord({
            release_id: `rel_race3_${i}`,
            proposal_id: "prop_race3_shared",
          }),
        }),
      ),
    )
    expect(sameProposalResults.filter((r) => r.kind === "accepted")).toHaveLength(1)
    expect(sameProposalResults.filter((r) => r.kind === "proposal_conflict")).toHaveLength(3)

    // Verify persisted JSON files remain cleanly parseable and consistent
    const releases = await store.readReleasesSnapshot()
    const nonces = await store.readNoncesSnapshot()
    expect(Object.keys(releases)).toHaveLength(3)
    expect(Object.keys(nonces)).toHaveLength(7) // 5 from race1 + 1 from race2 + 1 from race3
  }, 20_000)
})
