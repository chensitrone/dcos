import { readFile } from "node:fs/promises"
import path from "node:path"

import { describe, expect, it } from "vitest"

describe("P3 task authority UI boundary", () => {
  it("labels local and legacy task states separately from authoritative Court Board state", async () => {
    const source = await readFile(path.join(process.cwd(), "app", "tasks", "task-workspace.tsx"), "utf8")
    expect(source).toContain("状态来源说明")
    expect(source).toContain("权威 Court Board")
    expect(source).toContain("不等于 Court Board done")
    expect(source).toContain("本地模拟通过")
  })

  it("labels Result Feedback as a local compatibility surface rather than Board finalization", async () => {
    const source = await readFile(path.join(process.cwd(), "app", "tasks", "result-feedback-panel.tsx"), "utf8")
    expect(source).toContain("本地兼容层")
    expect(source).toContain("不会 finalize Court Board")
    expect(source).toContain("采纳到本地任务状态")
  })
})
