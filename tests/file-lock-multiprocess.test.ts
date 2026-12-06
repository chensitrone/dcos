import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"

const REPO_ROOT = process.cwd()
const TSX_CLI_PATH = path.resolve(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs")
const WORKER_SCRIPT_PATH = path.resolve(REPO_ROOT, "tests", "fixtures", "file-lock-worker.ts")

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

interface WorkerRunResult<T = Record<string, unknown>> {
  exitCode: number | null
  stdout: string
  stderr: string
  parsed: T
}

function spawnLockWorker<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
): Promise<WorkerRunResult<T>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TSX_CLI_PATH, WORKER_SCRIPT_PATH, JSON.stringify(payload)], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })

    let stdout = ""
    let stderr = ""

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })

    child.on("error", reject)
    child.on("close", (exitCode) => {
      if (exitCode !== 0) {
        reject(
          new Error(
            `Worker exited with code=${exitCode}\nstdout=${stdout}\nstderr=${stderr}`,
          ),
        )
        return
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as T
        resolve({ exitCode, stdout, stderr, parsed })
      } catch (err) {
        reject(
          new Error(
            `Failed to parse worker JSON stdout: ${(err as Error).message}\nstdout=${stdout}\nstderr=${stderr}`,
          ),
        )
      }
    })
  })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

describe("withFileLock multi-process adversarial concurrency tests", () => {
  it(
    "1. serializes 10 independent OS child processes executing read-modify-write increments with zero lost updates",
    async () => {
      const dir = await createTempDir("dcos-mp-lock-counter-")
      const targetPath = path.join(dir, "counter.json")
      const lockPath = path.join(dir, ".counter.json.lock")
      const reclaimPath = `${lockPath}.reclaim`

      await fs.writeFile(targetPath, JSON.stringify({ count: 0, entries: [] }), "utf8")

      const workerCount = 10
      const iterationsPerWorker = 8
      const startBarrierAtMs = Date.now() + 400

      const workerPromises = Array.from({ length: workerCount }, (_, index) =>
        spawnLockWorker<{ ok: boolean; pid: number; workerId: string; completed: number }>({
          mode: "increment",
          targetPath,
          workerId: `worker-${index + 1}`,
          iterations: iterationsPerWorker,
          holdDelayMs: 3,
          startBarrierAtMs,
          lockOptions: {
            timeoutMs: 20_000,
            retryDelayMs: 10,
            staleMs: 2_000,
          },
        }),
      )

      const results = await Promise.all(workerPromises)
      const distinctPids = new Set(results.map((r) => r.parsed.pid))
      expect(distinctPids.size).toBe(workerCount)

      const finalState = JSON.parse(await fs.readFile(targetPath, "utf8")) as {
        count: number
        entries: Array<{ workerId: string; pid: number; seq: number }>
      }

      const expectedTotal = workerCount * iterationsPerWorker
      expect(finalState.count).toBe(expectedTotal)
      expect(finalState.entries).toHaveLength(expectedTotal)
      expect(finalState.entries.map((entry) => entry.seq)).toEqual(
        Array.from({ length: expectedTotal }, (_, idx) => idx + 1),
      )

      expect(await pathExists(lockPath)).toBe(false)
      expect(await pathExists(reclaimPath)).toBe(false)
    },
    30_000,
  )

  it(
    "2. safely reclaims a crashed process's stale lock under 10-process contention without critical-section overlap",
    async () => {
      const dir = await createTempDir("dcos-mp-lock-reclaim-")
      const targetPath = path.join(dir, "shared.json")
      const sentinelPath = path.join(dir, "active-holder.sentinel")
      const lockPath = path.join(dir, ".shared.json.lock")
      const reclaimPath = `${lockPath}.reclaim`

      await fs.writeFile(
        targetPath,
        JSON.stringify({ seq: 0, overlapViolations: 0, spans: [] }),
        "utf8",
      )

      const staleMs = 150

      // Step 1: Spawn a real child process that acquires the lock and exits abruptly without releasing.
      const crashed = await spawnLockWorker<{ ok: boolean; crashedPid: number; lockId: string }>({
        mode: "crash_while_holding",
        targetPath,
        lockOptions: { staleMs, retryDelayMs: 10, timeoutMs: 5_000 },
      })
      expect(crashed.parsed.crashedPid).not.toBe(process.pid)
      expect(await pathExists(lockPath)).toBe(true)

      // Confirm the crashed child process is genuinely gone (`ESRCH`) and let its lock exceed `staleMs`.
      await sleep(staleMs + 80)
      expect(() => process.kill(crashed.parsed.crashedPid, 0)).toThrow()

      // Step 2: Unleash 10 independent OS processes simultaneously to race on reclaiming the stale lock.
      const contenderCount = 10
      const startBarrierAtMs = Date.now() + 350

      const contenderResults = await Promise.all(
        Array.from({ length: contenderCount }, (_, index) =>
          spawnLockWorker<{ ok: boolean; pid: number; workerId: string; seq: number }>({
            mode: "reclaim_contender",
            targetPath,
            sentinelPath,
            workerId: `reclaimer-${index + 1}`,
            holdMs: 25,
            startBarrierAtMs,
            lockOptions: {
              staleMs,
              retryDelayMs: 10,
              timeoutMs: 20_000,
            },
          }),
        ),
      )

      expect(new Set(contenderResults.map((r) => r.parsed.pid)).size).toBe(contenderCount)

      const finalState = JSON.parse(await fs.readFile(targetPath, "utf8")) as {
        seq: number
        overlapViolations: number
        spans: Array<{
          workerId: string
          pid: number
          seq: number
          enteredAt: number
          exitedAt: number
        }>
      }

      expect(finalState.overlapViolations).toBe(0)
      expect(finalState.seq).toBe(contenderCount)
      expect(finalState.spans).toHaveLength(contenderCount)
      expect(finalState.spans.map((s) => s.seq)).toEqual(
        Array.from({ length: contenderCount }, (_, idx) => idx + 1),
      )

      // Verify zero timestamp interval overlap across all 10 critical-section executions.
      const orderedSpans = [...finalState.spans].sort((a, b) => a.seq - b.seq)
      for (let i = 0; i < orderedSpans.length - 1; i++) {
        expect(orderedSpans[i]!.exitedAt).toBeLessThanOrEqual(orderedSpans[i + 1]!.enteredAt)
      }

      expect(await pathExists(lockPath)).toBe(false)
      expect(await pathExists(reclaimPath)).toBe(false)
      expect(await pathExists(sentinelPath)).toBe(false)
    },
    30_000,
  )

  it(
    "3. renews active lock lease past staleMs and staleMs*3 so contenders never steal or unlink an active holder's lock",
    async () => {
      const dir = await createTempDir("dcos-mp-lock-lease-")
      const targetPath = path.join(dir, "lease.json")
      const sentinelPath = path.join(dir, "lease-holder.sentinel")
      const readyMarkerPath = path.join(dir, "holder.ready")
      const releaseAllowedMarkerPath = path.join(dir, "release.allowed")
      const lockPath = path.join(dir, ".lease.json.lock")
      const reclaimPath = `${lockPath}.reclaim`

      await fs.writeFile(
        targetPath,
        JSON.stringify({ seq: 0, overlapViolations: 0, spans: [] }),
        "utf8",
      )

      const staleMs = 200
      const holdMs = 800 // > 4x staleMs (and > staleMs * 3 = 600ms)

      // Start the long-running lock holder in a separate OS process.
      const longHolderPromise = spawnLockWorker<{
        ok: boolean
        pid: number
        intactChecks: number
      }>({
        mode: "long_holder",
        targetPath,
        readyMarkerPath,
        releaseAllowedMarkerPath,
        workerId: "long-holder",
        holdMs,
        checkEveryMs: 60,
        lockOptions: {
          staleMs,
          retryDelayMs: 10,
          timeoutMs: 15_000,
        },
      })

      // Wait until the long holder has actually entered the critical section.
      const waitDeadline = Date.now() + 10_000
      while (!(await pathExists(readyMarkerPath))) {
        if (Date.now() > waitDeadline) {
          throw new Error("Timed out waiting for long_holder child process to acquire lock")
        }
        await sleep(15)
      }

      // Launch 2 impatient contenders (timeoutMs = 450ms > 2x staleMs) that MUST time out while
      // long_holder is actively renewing its lease, alongside 4 patient contenders that wait for release.
      const impatientPromises = Array.from({ length: 2 }, (_, index) =>
        spawnLockWorker<{ ok: boolean; timedOutAsExpected: boolean; pid: number }>({
          mode: "expect_timeout",
          targetPath,
          workerId: `impatient-${index + 1}`,
          lockOptions: {
            staleMs,
            retryDelayMs: 15,
            timeoutMs: 450,
          },
        }),
      )

      const patientPromises = Array.from({ length: 4 }, (_, index) =>
        spawnLockWorker<{ ok: boolean; pid: number; workerId: string; seq: number }>({
          mode: "reclaim_contender",
          targetPath,
          sentinelPath,
          workerId: `patient-${index + 1}`,
          holdMs: 20,
          lockOptions: {
            staleMs,
            retryDelayMs: 15,
            timeoutMs: 20_000,
          },
        }),
      )

      // Deterministic barrier: only allow long_holder to release AFTER both impatient contenders
      // have genuinely contended for > 2x staleMs and timed out, plus an extra window past staleMs*3.
      const impatientResults = await Promise.all(impatientPromises)
      await sleep(250)
      await fs.writeFile(releaseAllowedMarkerPath, "ok", "utf8")

      const [longHolderRes, patientResults] = await Promise.all([
        longHolderPromise,
        Promise.all(patientPromises),
      ])

      expect(longHolderRes.parsed.ok).toBe(true)
      expect(longHolderRes.parsed.intactChecks).toBeGreaterThanOrEqual(5)

      for (const imp of impatientResults) {
        expect(imp.parsed.timedOutAsExpected).toBe(true)
      }

      expect(patientResults).toHaveLength(4)

      const finalState = JSON.parse(await fs.readFile(targetPath, "utf8")) as {
        seq: number
        overlapViolations: number
        spans: Array<{
          workerId: string
          pid: number
          seq: number
          enteredAt: number
          exitedAt: number
        }>
      }

      expect(finalState.overlapViolations).toBe(0)
      expect(finalState.seq).toBe(5)
      expect(finalState.spans).toHaveLength(5)
      expect(finalState.spans[0]?.workerId).toBe("long-holder")
      expect(finalState.spans[0]!.exitedAt - finalState.spans[0]!.enteredAt).toBeGreaterThanOrEqual(
        holdMs - 30,
      )

      for (let i = 0; i < finalState.spans.length - 1; i++) {
        expect(finalState.spans[i]!.exitedAt).toBeLessThanOrEqual(finalState.spans[i + 1]!.enteredAt)
      }

      expect(await pathExists(lockPath)).toBe(false)
      expect(await pathExists(reclaimPath)).toBe(false)
    },
    30_000,
  )
})
