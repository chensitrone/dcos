import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  extractMemoryL0Entry,
  renderApprovedMemoryL0Index,
  routeContractsByTrigger,
} from "@/lib/memory-index"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("progressive L0/L1/L2 memory index and contract routing (DCOS-UX-T8)", () => {
  it("distinguishes active rule docs from placeholder files and ignores headings in fenced code blocks", () => {
    const active = extractMemoryL0Entry({
      fileName: "决策.md",
      content: [
        "# 决策",
        "",
        "仅中书令（人类）批准后可写入。Agent 只读。",
        "",
        "---",
        "",
        "## 御史台闸门化 + 执行边界",
        "",
        "```md",
        "## 伪造标题不应该出现在 L0 索引中",
        "```",
        "",
        "## 二段式独立审查沉淀",
      ].join("\n"),
    })

    expect(active.isPlaceholder).toBe(false)
    expect(active.title).toBe("决策")
    expect(active.sections).toEqual(["御史台闸门化 + 执行边界", "二段式独立审查沉淀"])
    expect(active.sectionCount).toBe(2)
    expect(active.l0Summary).toContain("御史台闸门化 + 执行边界")
    expect(active.l0Summary).not.toContain("伪造标题")
    expect(active.contentSha256).toMatch(/^[a-f0-9]{64}$/)

    const placeholder = extractMemoryL0Entry({
      fileName: "偏好.md",
      content: "# 偏好\n\n仅中书令（人类）批准后可写入。Agent 只读。",
    })

    expect(placeholder.isPlaceholder).toBe(true)
    expect(placeholder.sectionCount).toBe(0)
    expect(placeholder.l0Summary).toContain("空占位文件")
  })

  it("renders a read-only L0 index table marking placeholder files to skip L2", () => {
    const entries = [
      extractMemoryL0Entry({ fileName: "偏好.md", content: "# 偏好\n\n仅中书令（人类）批准后可写入。Agent 只读。" }),
      extractMemoryL0Entry({ fileName: "规划.md", content: "# 规划\n\n## 跨项目永久记忆库\n内容" }),
    ]
    const markdown = renderApprovedMemoryL0Index(entries, { generatedAt: "2026-11-27T07:00:00.000Z" })

    expect(markdown).toContain("严禁由 Agent 直接写入 `memory/approved/`")
    expect(markdown).toContain("有效规则 1 份 · 空占位可跳过 1 份")
    expect(markdown).toContain("空占位（跳过 L2）")
    expect(markdown).toContain("有效（按需读 L2）")
  })

  it("routes contracts deterministically by trigger keywords", () => {
    expect(routeContractsByTrigger({ text: "" })).toEqual([])

    const contextMatches = routeContractsByTrigger({
      text: "需要在多项目派单时注入 DCOS_TASK_CONTEXT 快照",
    })
    expect(contextMatches.map((m) => m.id)).toEqual(["task-context"])

    const multiMatches = routeContractsByTrigger({
      keywords: ["RULE-WRITE-001", "双口径"],
    })
    expect(multiMatches.map((m) => m.id)).toEqual(["stage-errors", "bounded-query"])
  })

  it("runs generate-memory-index.mjs read-only by default and writes proposals only to inbox when opted in", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dcos-mem-index-"))
    tempDirs.push(root)
    const approvedDir = path.join(root, "memory", "approved")
    const inboxDir = path.join(root, "memory", "inbox")
    await mkdir(approvedDir, { recursive: true })
    await mkdir(inboxDir, { recursive: true })

    await writeFile(path.join(approvedDir, "偏好.md"), "# 偏好\n\n仅中书令（人类）批准后可写入。Agent 只读。", "utf8")
    await writeFile(path.join(approvedDir, "决策.md"), "# 决策\n\n## 闸门沉淀\n规则正文。", "utf8")

    const stdout = execFileSync(
      "node",
      ["scripts/generate-memory-index.mjs", "--approved-dir", approvedDir, "--inbox-dir", inboxDir],
      { cwd: process.cwd(), encoding: "utf8" },
    )
    expect(stdout).toContain("有效规则 1 份 · 空占位可跳过 1 份")
    expect(await readdir(inboxDir)).toEqual([])
    expect((await readdir(approvedDir)).sort()).toEqual(["偏好.md", "决策.md"])

    execFileSync(
      "node",
      ["scripts/generate-memory-index.mjs", "--approved-dir", approvedDir, "--inbox-dir", inboxDir, "--write-inbox"],
      { cwd: process.cwd(), encoding: "utf8" },
    )
    const inboxFiles = await readdir(inboxDir)
    expect(inboxFiles).toHaveLength(1)
    expect(inboxFiles[0]).toMatch(/^\d{4}-\d{2}-\d{2}-memory-approved-l0-index\.md$/)
    const proposal = await readFile(path.join(inboxDir, inboxFiles[0]), "utf8")
    expect(proposal).toContain("来源:")
    expect(proposal).toContain("复现次数:")
    expect(proposal).toContain("建议归入:")
    expect((await readdir(approvedDir)).sort()).toEqual(["偏好.md", "决策.md"])
  })
})
