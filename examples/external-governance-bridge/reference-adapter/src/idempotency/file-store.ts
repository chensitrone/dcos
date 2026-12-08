import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import path from "node:path"
import type { ReleaseRecord } from "../protocol/release-verifier"
import type { IdempotencyStore, NonceEntry } from "./store"

/**
 * Pure-file atomic persistence for nonces.json and releases.json.
 * No external database or Redis dependency.
 */
export class FileIdempotencyStore implements IdempotencyStore {
  private readonly noncesPath: string
  private readonly releasesPath: string
  private mutex: Promise<void> = Promise.resolve()

  constructor(private readonly stateDir: string) {
    this.noncesPath = path.join(stateDir, "nonces.json")
    this.releasesPath = path.join(stateDir, "releases.json")
  }

  private async withMutex<T>(fn: () => Promise<T>): Promise<T> {
    let releaseLock!: () => void
    const prev = this.mutex
    this.mutex = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    await prev
    try {
      return await fn()
    } finally {
      releaseLock()
    }
  }

  private async readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
    try {
      const raw = await readFile(filePath, "utf8")
      return JSON.parse(raw) as T
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return fallback
      }
      throw err
    }
  }

  private async writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    await mkdir(this.stateDir, { recursive: true })
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf8")
    // Retry rename briefly for Windows antivirus / handle contention
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tmpPath, filePath)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if ((code === "EPERM" || code === "EBUSY") && attempt < 4) {
          await new Promise((r) => setTimeout(r, 10 * (attempt + 1)))
          continue
        }
        throw err
      }
    }
  }

  async hasNonce(nonce: string): Promise<boolean> {
    return this.withMutex(async () => {
      const nonces = await this.readJsonFile<Record<string, NonceEntry>>(this.noncesPath, {})
      return Object.prototype.hasOwnProperty.call(nonces, nonce)
    })
  }

  async recordNonce(nonce: string, meta: NonceEntry): Promise<boolean> {
    return this.withMutex(async () => {
      const nonces = await this.readJsonFile<Record<string, NonceEntry>>(this.noncesPath, {})
      if (Object.prototype.hasOwnProperty.call(nonces, nonce)) {
        return false
      }
      nonces[nonce] = meta
      await this.writeJsonAtomic(this.noncesPath, nonces)
      return true
    })
  }

  async getRelease(releaseId: string): Promise<ReleaseRecord | null> {
    return this.withMutex(async () => {
      const releases = await this.readJsonFile<Record<string, ReleaseRecord>>(this.releasesPath, {})
      return releases[releaseId] ?? null
    })
  }

  async acceptRelease(record: ReleaseRecord): Promise<{ created: boolean; record: ReleaseRecord }> {
    return this.withMutex(async () => {
      const releases = await this.readJsonFile<Record<string, ReleaseRecord>>(this.releasesPath, {})
      const existing = releases[record.release_id]
      if (existing) {
        return { created: false, record: existing }
      }
      releases[record.release_id] = record
      await this.writeJsonAtomic(this.releasesPath, releases)
      return { created: true, record }
    })
  }

  async updateRelease(
    releaseId: string,
    updater: (current: ReleaseRecord) => ReleaseRecord,
  ): Promise<ReleaseRecord> {
    return this.withMutex(async () => {
      const releases = await this.readJsonFile<Record<string, ReleaseRecord>>(this.releasesPath, {})
      const current = releases[releaseId]
      if (!current) {
        throw new Error(`Release not found in store: ${releaseId}`)
      }
      const next = updater(current)
      releases[releaseId] = next
      await this.writeJsonAtomic(this.releasesPath, releases)
      return next
    })
  }

  async readNoncesSnapshot(): Promise<Record<string, NonceEntry>> {
    return this.withMutex(async () => {
      return this.readJsonFile<Record<string, NonceEntry>>(this.noncesPath, {})
    })
  }

  async readReleasesSnapshot(): Promise<Record<string, ReleaseRecord>> {
    return this.withMutex(async () => {
      return this.readJsonFile<Record<string, ReleaseRecord>>(this.releasesPath, {})
    })
  }
}
