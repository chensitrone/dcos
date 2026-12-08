import type { ReleaseRecord } from "../protocol/release-verifier"

export interface NonceEntry {
  recordedAt: string
  releaseId?: string
}

export interface IdempotencyStore {
  hasNonce(nonce: string): Promise<boolean>
  /**
   * Atomically record a nonce. Returns true if newly recorded, false if already seen.
   */
  recordNonce(nonce: string, meta: NonceEntry): Promise<boolean>
  getRelease(releaseId: string): Promise<ReleaseRecord | null>
  /**
   * Atomically accept a release if not already present.
   * Returns { created: true, record } on first acceptance, or { created: false, record } on idempotent replay.
   */
  acceptRelease(record: ReleaseRecord): Promise<{ created: boolean; record: ReleaseRecord }>
  updateRelease(
    releaseId: string,
    updater: (current: ReleaseRecord) => ReleaseRecord,
  ): Promise<ReleaseRecord>
  readNoncesSnapshot(): Promise<Record<string, NonceEntry>>
  readReleasesSnapshot(): Promise<Record<string, ReleaseRecord>>
}
