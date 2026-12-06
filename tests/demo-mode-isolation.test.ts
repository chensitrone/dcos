import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { buildCollabBoardSnapshot, executeHumanSignoff, VERIFIED_HUMAN_SIGNOFF_PROOF } from "@/lib/collab-board"
import { createCourtBoardStore } from "@/lib/court-board-store"
import { resolveBridgeHold, VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF } from "@/lib/mcp-bridge/bridge"
import { seedDemoWorkspace } from "@/scripts/seed-demo"

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

describe("Sanitized Demo Mode isolation & end-to-end CAS/signoff workflow", () => {
  it("seeds isolated demo workspace without touching real data/court_board.json and passes real CAS Hold patch-approve + signoff", async () => {
    const realBoardPath = path.resolve(process.cwd(), "data", "court_board.json")
    const realBoardBefore = await fs.readFile(realBoardPath, "utf8")

    // Hard guard: refusing to seed into real data/
    await expect(seedDemoWorkspace(path.resolve(process.cwd(), "data"))).rejects.toThrow(/安全拦截/)

    const demoDir = await fs.mkdtemp(path.join(os.tmpdir(), "dcos-demo-iso-"))
    tempDirs.push(demoDir)

    const seeded = await seedDemoWorkspace(demoDir)
    expect(seeded.counts).toEqual({
      tasks: 5,
      needsHumanReadyForSignoff: 1,
      holds: 2,
      memoryDrafts: 1,
    })

    const snapshot = await buildCollabBoardSnapshot({
      boardPath: seeded.boardPath,
      holdsPath: seeded.holdsPath,
      memoryInboxDir: seeded.memoryInboxDir,
    })
    expect(snapshot.inbox.humanSignoffItems).toHaveLength(1)
    expect(snapshot.inbox.humanSignoffItems[0]?.id).toBe("DEMO-SIGN-004")
    expect(snapshot.inbox.bridgeHolds).toHaveLength(2)
    expect(snapshot.inbox.memoryDrafts).toHaveLength(1)

    const bridgeConfig = {
      boardPath: seeded.boardPath,
      holdsPath: seeded.holdsPath,
      memoryInboxDir: seeded.memoryInboxDir,
    }

    // 1. Approve Hold #1 with patchedArgs (real SHA-256 CAS check must pass)
    const hold1Res = await resolveBridgeHold(
      {
        holdId: "HOLD-DEMO-20261205-001",
        action: "approve",
        patchedArgs: { content: "面试演示：人工改参后的安全正文" },
        note: "Demo 改参放行",
      },
      { proof: VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF, operatorLabel: "中书令" },
      bridgeConfig,
    )
    expect(hold1Res.hold.status).toBe("approved")
    const updatedDraft = await fs.readFile(
      path.join(seeded.memoryInboxDir, "2026-12-05-demo-governance-note.md"),
      "utf8",
    )
    expect(updatedDraft).toContain("面试演示：人工改参后的安全正文")

    // 2. Reject Hold #2
    const hold2Res = await resolveBridgeHold(
      {
        holdId: "HOLD-DEMO-20261205-002",
        action: "reject",
        note: "未领单任务不允许直接审查",
      },
      { proof: VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF, operatorLabel: "中书令" },
      bridgeConfig,
    )
    expect(hold2Res.hold.status).toBe("rejected")

    // 3. Human sign-off on DEMO-SIGN-004 transitions needs_human -> done in isolated demo store
    const demoStore = createCourtBoardStore({ filePath: seeded.boardPath })
    const signoffRes = await executeHumanSignoff(
      { taskId: "DEMO-SIGN-004", action: "approve_done", note: "Demo 终审通过" },
      { proof: VERIFIED_HUMAN_SIGNOFF_PROOF, operatorLabel: "中书令" },
      demoStore,
    )
    expect(signoffRes.nextStatus).toBe("done")

    // Real data/court_board.json must remain byte-for-byte untouched
    const realBoardAfter = await fs.readFile(realBoardPath, "utf8")
    expect(realBoardAfter).toBe(realBoardBefore)
  })
})
