import type { ExecutionLedgerEntry, ReleaseRecord } from "../protocol/release-verifier"

export interface NonceEntry {
  recordedAt: string
  releaseId?: string
}

export type AtomicAcceptResult =
  | { kind: "accepted"; record: ReleaseRecord }
  | { kind: "idempotent_replay"; record: ReleaseRecord }
  | { kind: "nonce_replay" }
  | { kind: "release_conflict"; existing: ReleaseRecord; mismatchedFields: string[] }
  | { kind: "proposal_conflict"; existing: ReleaseRecord }

export interface IdempotencyStore {
  hasNonce(nonce: string): Promise<boolean>
  /**
   * Single atomic critical section: checks Nonce replay, checks release_id &
   * proposal_id authorization conflicts, and commits nonces.json + releases.json
   * under a cross-process lock.
   */
  acceptReleaseWithNonce(
    nonce: string,
    meta: NonceEntry,
    record: ReleaseRecord,
  ): Promise<AtomicAcceptResult>
  getRelease(releaseId: string): Promise<ReleaseRecord | null>
  updateRelease(
    releaseId: string,
    updater: (current: ReleaseRecord) => ReleaseRecord,
  ): Promise<ReleaseRecord>
  recordExecutionEvidence(entry: ExecutionLedgerEntry): Promise<void>
  recoverStaleReleases(options: {
    nowMs: number
    staleThresholdMs: number
  }): Promise<ReleaseRecord[]>
  readNoncesSnapshot(): Promise<Record<string, NonceEntry>>
  readReleasesSnapshot(): Promise<Record<string, ReleaseRecord>>
  readExecutionsSnapshot(): Promise<Record<string, ExecutionLedgerEntry>>
}
