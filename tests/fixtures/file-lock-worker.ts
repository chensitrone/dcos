import { promises as fs } from "node:fs"
import path from "node:path"

import { withFileLock, type FileLockOptions } from "@/lib/mcp-bridge/governance"

interface IncrementState {
  count: number
  entries: Array<{ workerId: string; pid: number; seq: number }>
}

interface SpanRecord {
  workerId: string
  pid: number
  seq: number
  enteredAt: number
  exitedAt: number
}

interface ContentionState {
  seq: number
  overlapViolations: number
  spans: SpanRecord[]
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(barrierAtMs?: number): Promise<void> {
  if (!barrierAtMs) return
  const waitMs = barrierAtMs - Date.now()
  if (waitMs > 0) {
    await sleep(waitMs)
  }
}

function lockPathFor(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.lock`)
}

async function main(): Promise<void> {
  const rawArg = process.argv[2]
  if (!rawArg) {
    throw new Error("Missing JSON worker payload in argv[2]")
  }
  const payload = JSON.parse(rawArg) as {
    mode:
      | "increment"
      | "crash_while_holding"
      | "reclaim_contender"
      | "long_holder"
      | "expect_timeout"
    targetPath: string
    workerId?: string
    iterations?: number
    holdDelayMs?: number
    holdMs?: number
    checkEveryMs?: number
    startBarrierAtMs?: number
    sentinelPath?: string
    readyMarkerPath?: string
    releaseAllowedMarkerPath?: string
    lockOptions?: FileLockOptions
  }

  const lockOptions = payload.lockOptions ?? {}

  switch (payload.mode) {
    case "increment": {
      const workerId = payload.workerId ?? `w-${process.pid}`
      const iterations = payload.iterations ?? 5
      const holdDelayMs = payload.holdDelayMs ?? 3
      await waitUntil(payload.startBarrierAtMs)

      for (let i = 0; i < iterations; i++) {
        await withFileLock(
          payload.targetPath,
          async () => {
            const raw = await fs.readFile(payload.targetPath, "utf8")
            const state = JSON.parse(raw) as IncrementState
            if (holdDelayMs > 0) {
              await sleep(holdDelayMs)
            }
            const nextSeq = state.count + 1
            const nextState: IncrementState = {
              count: nextSeq,
              entries: [...state.entries, { workerId, pid: process.pid, seq: nextSeq }],
            }
            await fs.writeFile(payload.targetPath, JSON.stringify(nextState), "utf8")
          },
          lockOptions,
        )
      }

      process.stdout.write(
        JSON.stringify({ ok: true, pid: process.pid, workerId, completed: iterations }),
      )
      return
    }

    case "crash_while_holding": {
      await withFileLock(
        payload.targetPath,
        async () => {
          const lp = lockPathFor(payload.targetPath)
          const lockRaw = await fs.readFile(lp, "utf8")
          const lockJson = JSON.parse(lockRaw) as { lockId: string; pid: number }
          process.stdout.write(
            JSON.stringify({
              ok: true,
              crashedPid: process.pid,
              lockId: lockJson.lockId,
            }),
          )
          // Ungraceful immediate exit inside critical section: skips `finally` lock cleanup!
          process.exit(0)
        },
        lockOptions,
      )
      return
    }

    case "reclaim_contender": {
      const workerId = payload.workerId ?? `c-${process.pid}`
      const holdMs = payload.holdMs ?? 25
      const sentinelPath = payload.sentinelPath!
      await waitUntil(payload.startBarrierAtMs)

      const seq = await withFileLock(
        payload.targetPath,
        async () => {
          const enteredAt = Date.now()
          let sentinelCreated = false
          try {
            await fs.writeFile(
              sentinelPath,
              JSON.stringify({ workerId, pid: process.pid, enteredAt }),
              { encoding: "utf8", flag: "wx" },
            )
            sentinelCreated = true
          } catch {
            const raw = await fs.readFile(payload.targetPath, "utf8")
            const state = JSON.parse(raw) as ContentionState
            state.overlapViolations += 1
            await fs.writeFile(payload.targetPath, JSON.stringify(state), "utf8")
            throw new Error(`CRITICAL_SECTION_OVERLAP detected by ${workerId} (pid=${process.pid})`)
          }

          try {
            const raw = await fs.readFile(payload.targetPath, "utf8")
            const state = JSON.parse(raw) as ContentionState
            const nextSeq = state.seq + 1
            if (holdMs > 0) {
              await sleep(holdMs)
            }
            const exitedAt = Date.now()
            const nextState: ContentionState = {
              seq: nextSeq,
              overlapViolations: state.overlapViolations,
              spans: [
                ...state.spans,
                { workerId, pid: process.pid, seq: nextSeq, enteredAt, exitedAt },
              ],
            }
            await fs.writeFile(payload.targetPath, JSON.stringify(nextState), "utf8")
            return nextSeq
          } finally {
            if (sentinelCreated) {
              await fs.unlink(sentinelPath).catch(() => undefined)
            }
          }
        },
        lockOptions,
      )

      process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, workerId, seq }))
      return
    }

    case "long_holder": {
      const holdMs = payload.holdMs ?? 650
      const checkEveryMs = payload.checkEveryMs ?? 60
      const lp = lockPathFor(payload.targetPath)
      let intactChecks = 0

      await withFileLock(
        payload.targetPath,
        async () => {
          const enteredAt = Date.now()
          const initialLock = JSON.parse(await fs.readFile(lp, "utf8")) as {
            lockId: string
            pid: number
          }
          if (payload.readyMarkerPath) {
            await fs.writeFile(
              payload.readyMarkerPath,
              JSON.stringify({ pid: process.pid, lockId: initialLock.lockId, enteredAt }),
              "utf8",
            )
          }

          const maxSafetyHoldMs = 15_000
          while (
            Date.now() - enteredAt < holdMs ||
            (payload.releaseAllowedMarkerPath &&
              Date.now() - enteredAt < maxSafetyHoldMs &&
              !(await fs
                .access(payload.releaseAllowedMarkerPath)
                .then(() => true)
                .catch(() => false)))
          ) {
            await sleep(checkEveryMs)
            const currentLock = JSON.parse(await fs.readFile(lp, "utf8")) as {
              lockId: string
              pid: number
            }
            if (currentLock.lockId !== initialLock.lockId || currentLock.pid !== process.pid) {
              throw new Error(
                `Active lock was stolen mid-hold! expected=${initialLock.lockId}, got=${currentLock.lockId}`,
              )
            }
            intactChecks += 1
          }

          const raw = await fs.readFile(payload.targetPath, "utf8")
          const state = JSON.parse(raw) as ContentionState
          const nextSeq = state.seq + 1
          const exitedAt = Date.now()
          const nextState: ContentionState = {
            seq: nextSeq,
            overlapViolations: state.overlapViolations,
            spans: [
              ...state.spans,
              {
                workerId: payload.workerId ?? "long-holder",
                pid: process.pid,
                seq: nextSeq,
                enteredAt,
                exitedAt,
              },
            ],
          }
          await fs.writeFile(payload.targetPath, JSON.stringify(nextState), "utf8")
        },
        lockOptions,
      )

      process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, intactChecks }))
      return
    }

    case "expect_timeout": {
      await waitUntil(payload.startBarrierAtMs)
      try {
        await withFileLock(
          payload.targetPath,
          async () => {
            return "UNEXPECTED_ACQUIRE"
          },
          lockOptions,
        )
        process.stdout.write(
          JSON.stringify({ ok: false, stoleLock: true, pid: process.pid }),
        )
        process.exit(1)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes("获取文件并发锁超时")) {
          process.stdout.write(
            JSON.stringify({ ok: true, timedOutAsExpected: true, pid: process.pid, message }),
          )
          return
        }
        throw error
      }
    }
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error)
  process.stderr.write(`${message}\n`)
  process.exit(1)
})
