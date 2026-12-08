import { FileIdempotencyStore } from "../../src/idempotency/file-store"
import type { ReleaseRecord } from "../../src/protocol/release-verifier"

interface WorkerInput {
  stateDir: string
  nonce: string
  record: ReleaseRecord
}

async function main() {
  const raw = process.argv[2]
  if (!raw) {
    throw new Error("Missing JSON argument")
  }
  const input = JSON.parse(raw) as WorkerInput
  const store = new FileIdempotencyStore(input.stateDir, {
    lockTimeoutMs: 10_000,
    staleLockMs: 15_000,
  })
  const result = await store.acceptReleaseWithNonce(
    input.nonce,
    { recordedAt: new Date().toISOString(), releaseId: input.record.release_id },
    input.record,
  )
  process.stdout.write(`${JSON.stringify({ kind: result.kind })}\n`)
}

main().catch((err) => {
  process.stderr.write(`${String((err as Error).stack ?? err)}\n`)
  process.exit(1)
})
