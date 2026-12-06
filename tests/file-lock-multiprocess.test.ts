import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { withFileLock } from "@/lib/mcp-bridge/governance"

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

  it.each(["pre_rename", "post_rename"] as const)(
    "4. [%s] aborts stale-lock reclaim when holder refreshes heartbeat mtime right after expiry check and before deletion",
    async (raceStage) => {
      const dir = await createTempDir(`dcos-mp-hb-vs-reclaim-${raceStage}-`)
      const targetPath = path.join(dir, "race.json")
      const sentinelPath = path.join(dir, "race-holder.sentinel")
      const holderStalledReadyPath = path.join(dir, "holder-stalled.ready")
      const reclaimPausedPath = path.join(dir, "reclaim.paused")
      const reclaimResumePath = path.join(dir, "reclaim.resume")
      const reclaimAbortedAckPath = path.join(dir, "reclaim.aborted.ack")
      const lockPath = path.join(dir, ".race.json.lock")
      const reclaimPath = `${lockPath}.reclaim`

      await fs.writeFile(
        targetPath,
        JSON.stringify({ seq: 0, overlapViolations: 0, spans: [] }),
        "utf8",
      )

      const staleMs = 150 // heartbeat interval = 50ms, hard-expiry = 450ms

      // Inline child script: acquires real lock in a separate OS process, stalls its event loop
      // with Atomics.wait until Reclaimer pauses right after passing expiry checks, then yields
      // so its real setInterval heartbeat refreshes `.lock` mtimeMs before Reclaimer resumes.
      const holderInlineScript = `
        import { existsSync, promises as fs } from "node:fs";
        import { withFileLock } from "./lib/mcp-bridge/governance.ts";

        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const cfg = JSON.parse(process.env.DCOS_RACE_HOLDER_PAYLOAD);

        (async () => {
          const result = await withFileLock(
            cfg.targetPath,
            async ({ lockId, signal }) => {
              const enteredAt = Date.now();
              await fs.writeFile(cfg.sentinelPath, JSON.stringify({ pid: process.pid, lockId }), {
                encoding: "utf8",
                flag: "wx",
              });
              try {
                const initialStat = await fs.stat(cfg.lockPath);
                await fs.writeFile(
                  cfg.holderStalledReadyPath,
                  JSON.stringify({ pid: process.pid, lockId, initialMtimeMs: initialStat.mtimeMs }),
                  "utf8",
                );

                // Genuine synchronous event-loop stall so setInterval heartbeat cannot fire yet,
                // allowing the lock's mtime age to exceed staleMs * 3 while holder PID stays alive.
                const sab = new Int32Array(new SharedArrayBuffer(4));
                const stallDeadline = Date.now() + 12_000;
                while (!existsSync(cfg.reclaimPausedPath)) {
                  if (Date.now() > stallDeadline) {
                    throw new Error("Timed out waiting for reclaimer to pause inside .reclaim");
                  }
                  Atomics.wait(sab, 0, 0, 10);
                }

                // Unblock event loop so the real setInterval heartbeat fires and refreshes mtimeMs!
                let refreshedMtimeMs = initialStat.mtimeMs;
                const refreshDeadline = Date.now() + 3_000;
                while (refreshedMtimeMs <= initialStat.mtimeMs) {
                  if (Date.now() > refreshDeadline) {
                    throw new Error("Holder heartbeat failed to refresh lock mtimeMs after unblocking");
                  }
                  await sleep(25);
                  const curStat = await fs.stat(cfg.lockPath);
                  refreshedMtimeMs = curStat.mtimeMs;
                }

                // Release the paused reclaimer now that heartbeat has refreshed mtimeMs!
                await fs.writeFile(
                  cfg.reclaimResumePath,
                  JSON.stringify({ refreshedMtimeMs }),
                  "utf8",
                );

                // Deterministically wait until Reclaimer confirms it observed the refreshed heartbeat
                // and aborted deletion (or restored staged lock), while our heartbeat stays active.
                const ackDeadline = Date.now() + 10_000;
                while (!existsSync(cfg.reclaimAbortedAckPath)) {
                  if (Date.now() > ackDeadline) {
                    throw new Error("Timed out waiting for reclaimer abort acknowledgement");
                  }
                  await sleep(20);
                }
                await sleep(30);

                if (signal.aborted) {
                  throw new Error("Holder lease AbortSignal should NOT abort after successful heartbeat");
                }
                const afterReclaimRaw = await fs.readFile(cfg.lockPath, "utf8");
                const afterReclaimLock = JSON.parse(afterReclaimRaw);
                if (afterReclaimLock.lockId !== lockId || afterReclaimLock.pid !== process.pid) {
                  throw new Error(
                    "Lock ownership corrupted after aborted reclaim: " + afterReclaimRaw,
                  );
                }

                const state = JSON.parse(await fs.readFile(cfg.targetPath, "utf8"));
                const exitedAt = Date.now();
                state.seq += 1;
                state.spans.push({
                  workerId: "stalled-then-renewed-holder",
                  pid: process.pid,
                  seq: state.seq,
                  enteredAt,
                  exitedAt,
                });
                await fs.writeFile(cfg.targetPath, JSON.stringify(state), "utf8");
                return {
                  ok: true,
                  pid: process.pid,
                  lockId,
                  initialMtimeMs: initialStat.mtimeMs,
                  refreshedMtimeMs,
                };
              } finally {
                await fs.unlink(cfg.sentinelPath).catch(() => undefined);
              }
            },
            { staleMs: cfg.staleMs, retryDelayMs: 10, timeoutMs: 15_000 },
          );

          process.stdout.write(JSON.stringify(result));
        })().catch((err) => {
          process.stderr.write((err && err.stack ? err.stack : String(err)) + "\\n");
          process.exit(1);
        });
      `

      const holderPromise = new Promise<{
        ok: boolean
        pid: number
        lockId: string
        initialMtimeMs: number
        refreshedMtimeMs: number
      }>((resolve, reject) => {
        const child = spawn(process.execPath, [TSX_CLI_PATH, "-e", holderInlineScript], {
          cwd: REPO_ROOT,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: {
            ...process.env,
            DCOS_RACE_HOLDER_PAYLOAD: JSON.stringify({
              targetPath,
              sentinelPath,
              holderStalledReadyPath,
              reclaimPausedPath,
              reclaimResumePath,
              reclaimAbortedAckPath,
              lockPath,
              staleMs,
            }),
          },
        })

        let stdout = ""
        let stderr = ""
        child.stdout.setEncoding("utf8")
        child.stderr.setEncoding("utf8")
        child.stdout.on("data", (c: string) => {
          stdout += c
        })
        child.stderr.on("data", (c: string) => {
          stderr += c
        })
        child.on("error", reject)
        child.on("close", (code) => {
          if (code !== 0) {
            reject(new Error(`Race holder child failed (code=${code})\nstdout=${stdout}\nstderr=${stderr}`))
            return
          }
          resolve(JSON.parse(stdout.trim()))
        })
      })

      // Wait until holder child process has acquired `.lock` and entered its simulated stall.
      const readyDeadline = Date.now() + 10_000
      while (!(await pathExists(holderStalledReadyPath))) {
        if (Date.now() > readyDeadline) {
          throw new Error("Timed out waiting for race holder child process to acquire lock")
        }
        await sleep(15)
      }

      const holderMeta = JSON.parse(await fs.readFile(holderStalledReadyPath, "utf8")) as {
        pid: number
        lockId: string
        initialMtimeMs: number
      }
      expect(holderMeta.pid).not.toBe(process.pid)

      // Wait until the stalled lock exceeds `staleMs * 3` so Reclaimer treats it as a hard-expired candidate.
      while (Date.now() - holderMeta.initialMtimeMs <= staleMs * 3 + 30) {
        await sleep(20)
      }

      let pauseHookTriggered = false
      const abortedEvents: Array<{
        observedLockId: string | null
        observedMtimeMs: number
        latestMtimeMs: number
        stage: "pre_rename" | "post_rename"
      }> = []

      const pauseAndAwaitHeartbeat = async () => {
        if (pauseHookTriggered) return
        pauseHookTriggered = true
        await fs.writeFile(reclaimPausedPath, "paused", "utf8")
        const resumeDeadline = Date.now() + 8_000
        while (!(await pathExists(reclaimResumePath))) {
          if (Date.now() > resumeDeadline) {
            throw new Error("Timed out waiting for holder heartbeat refresh before resuming reclaim")
          }
          await sleep(10)
        }
      }

      const reclaimerPromise = withFileLock(
        targetPath,
        async () => {
          const enteredAt = Date.now()
          // Must NEVER overlap with holder's sentinel!
          expect(await pathExists(sentinelPath)).toBe(false)
          const state = JSON.parse(await fs.readFile(targetPath, "utf8")) as {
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
          state.seq += 1
          const exitedAt = Date.now()
          state.spans.push({
            workerId: `reclaimer-${raceStage}`,
            pid: process.pid,
            seq: state.seq,
            enteredAt,
            exitedAt,
          })
          await fs.writeFile(targetPath, JSON.stringify(state), "utf8")
          return state.seq
        },
        {
          staleMs,
          retryDelayMs: 15,
          timeoutMs: 15_000,
          onBeforeReclaimCommit: raceStage === "pre_rename" ? pauseAndAwaitHeartbeat : undefined,
          onBeforeStageRename: raceStage === "post_rename" ? pauseAndAwaitHeartbeat : undefined,
          onReclaimAbortedByHeartbeat: async (ctx) => {
            abortedEvents.push({
              observedLockId: ctx.observedLockId,
              observedMtimeMs: ctx.observedMtimeMs,
              latestMtimeMs: ctx.latestMtimeMs,
              stage: ctx.stage,
            })
            await fs.writeFile(reclaimAbortedAckPath, "aborted", "utf8")
          },
        },
      )

      const [holderRes, reclaimerSeq] = await Promise.all([holderPromise, reclaimerPromise])

      expect(holderRes.ok).toBe(true)
      expect(holderRes.refreshedMtimeMs).toBeGreaterThan(holderRes.initialMtimeMs)
      expect(pauseHookTriggered).toBe(true)
      expect(abortedEvents).toHaveLength(1)
      expect(abortedEvents[0]).toMatchObject({
        observedLockId: holderMeta.lockId,
        observedMtimeMs: holderMeta.initialMtimeMs,
        stage: raceStage,
      })
      expect(abortedEvents[0]!.latestMtimeMs).toBeGreaterThan(holderMeta.initialMtimeMs)
      expect(reclaimerSeq).toBe(2)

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
      expect(finalState.seq).toBe(2)
      expect(finalState.spans).toHaveLength(2)
      expect(finalState.spans[0]?.workerId).toBe("stalled-then-renewed-holder")
      expect(finalState.spans[1]?.workerId).toBe(`reclaimer-${raceStage}`)
      expect(finalState.spans[0]!.exitedAt).toBeLessThanOrEqual(finalState.spans[1]!.enteredAt)

      // Ensure `.lock`, `.reclaim`, and any `.staged.*` files are completely cleaned up.
      expect(await pathExists(lockPath)).toBe(false)
      expect(await pathExists(reclaimPath)).toBe(false)
      const leftoverEntries = await fs.readdir(dir)
      expect(leftoverEntries.filter((name) => name.includes(".staged."))).toEqual([])
    },
    30_000,
  )
})
