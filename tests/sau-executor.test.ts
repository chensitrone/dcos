import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
vi.mock("node:child_process", () => ({ execFile: vi.fn() }))
vi.mock("node:util", () => ({ promisify: (fn: unknown) => fn }))

import { execFile } from "node:child_process"

import { buildSauUploadArgs } from "@/lib/publish/draft"
import { SauExecutorError, createSauExecutor } from "@/lib/publish/sau-executor"

const execFileMock = execFile as unknown as ReturnType<typeof vi.fn>

function callSuccess(stdout: string) {
  execFileMock.mockResolvedValue({ stdout, stderr: "" })
}

function callNonZeroExit(code: number, stderr: string) {
  execFileMock.mockRejectedValue(Object.assign(new Error(`exit ${code}`), {
    code,
    stdout: "",
    stderr,
  }))
}

function callSpawnFailure(code: string) {
  execFileMock.mockRejectedValue(Object.assign(new Error(`spawn ${code}`), {
    code,
    stdout: "",
    stderr: "",
  }))
}

describe("sau executor", () => {
  it("builds xiaohongshu upload-note arguments from a normalized draft", () => {
    expect(buildSauUploadArgs({
      taskId: "Z-DC-001",
      platform: "xiaohongshu",
      contentType: "note",
      accountAlias: "meichengfang_test",
      title: "标题",
      note: "正文",
      images: ["C:/tmp/a.jpg", "C:/tmp/b.jpg"],
      tags: ["咖啡", "门店活动"],
    })).toEqual([
      "xiaohongshu",
      "upload-note",
      "--account",
      "meichengfang_test",
      "--images",
      "C:/tmp/a.jpg",
      "C:/tmp/b.jpg",
      "--title",
      "标题",
      "--note",
      "正文",
      "--tags",
      "咖啡,门店活动",
    ])
  })

  it("omits the tags argument when there are no tags", () => {
    expect(buildSauUploadArgs({
      taskId: "Z-DC-001",
      platform: "xiaohongshu",
      contentType: "note",
      accountAlias: "meichengfang_test",
      title: "标题",
      note: "正文",
      images: ["C:/tmp/a.jpg"],
      tags: [],
    })).toEqual([
      "xiaohongshu",
      "upload-note",
      "--account",
      "meichengfang_test",
      "--images",
      "C:/tmp/a.jpg",
      "--title",
      "标题",
      "--note",
      "正文",
    ])
  })

  it("rejects an executable path with embedded arguments", () => {
    expect(() => createSauExecutor({ executable: "sau --flag" }))
      .toThrow(SauExecutorError)
    expect(() => createSauExecutor({ executable: "sau\nls" }))
      .toThrow(SauExecutorError)
  })

  it("returns a zero-exit snapshot on success", async () => {
    callSuccess("published")
    const executor = createSauExecutor({ executable: "sau.exe" })

    const snapshot = await executor.execute(["xiaohongshu", "upload-note"])

    expect(snapshot).toMatchObject({ executable: "sau.exe", exitCode: 0, stdout: "published" })
    expect(execFileMock).toHaveBeenCalledWith(
      "sau.exe",
      ["xiaohongshu", "upload-note"],
      expect.objectContaining({ shell: false }),
    )
  })

  it("returns a non-zero exit snapshot without throwing", async () => {
    callNonZeroExit(1, "failed")
    const executor = createSauExecutor({ executable: "sau.exe" })

    const snapshot = await executor.execute(["xiaohongshu", "upload-note"])

    expect(snapshot).toMatchObject({ exitCode: 1, stderr: "failed" })
  })

  it("throws a SauExecutorError when the executable cannot start", async () => {
    callSpawnFailure("ENOENT")
    const executor = createSauExecutor({ executable: "missing-sau.exe" })

    await expect(executor.execute(["xiaohongshu", "upload-note"]))
      .rejects.toBeInstanceOf(SauExecutorError)
  })
})
