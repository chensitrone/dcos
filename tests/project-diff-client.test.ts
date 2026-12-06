import { afterEach, describe, expect, it, vi } from "vitest"

import { fetchProjectDiff } from "@/lib/court-board-api"
import type { FinalReviewDiffInput } from "@/lib/types"

const projectId = "project-1"
const valid: FinalReviewDiffInput = {
  projectId, changedFiles: [{ path: "docs/guide.md", status: "M", safeToExpand: true }],
  diffStat: "1 file changed", unifiedDiff: "diff --git a/docs/guide.md b/docs/guide.md\n+Guide\n",
  truncated: false, warnings: [],
}

function respond(body: unknown, status = 200) {
  const mock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }))
  vi.stubGlobal("fetch", mock)
  return mock
}

afterEach(() => { vi.unstubAllGlobals() })

describe("project diff client response boundary", () => {
  it("accepts a complete diff and keeps same-origin credentials and the required intent", async () => {
    const mock = respond(valid)
    await expect(fetchProjectDiff(projectId)).resolves.toEqual(valid)
    expect(mock).toHaveBeenCalledWith("/api/project-diff?projectId=project-1", {
      cache: "no-store", credentials: "same-origin", headers: { "x-digital-court-intent": "final-review-diff" },
    })
  })

  it("accepts a genuine empty diff without inventing diff content", async () => {
    const empty = { projectId, changedFiles: [], diffStat: "当前无可审查差异。", truncated: false, warnings: [] }
    respond(empty)
    await expect(fetchProjectDiff(projectId)).resolves.toEqual(empty)
  })

  it("encodes the project query while requiring the response to match its source", async () => {
    const id = "project & one"
    const mock = respond({ ...valid, projectId: id })
    await fetchProjectDiff(id)
    expect(mock.mock.calls[0][0]).toBe("/api/project-diff?projectId=project%20%26%20one")
    respond({ ...valid, projectId: "different-project" })
    await expect(fetchProjectDiff(id)).rejects.toThrow("项目")
  })

  it.each([401, 403, 503])("rejects HTTP %s and retains the server reason instead of returning an error object as a diff", async (status) => {
    respond({ error: "未通过读取鉴权。" }, status)
    await expect(fetchProjectDiff(projectId)).rejects.toMatchObject({ status, message: "未通过读取鉴权。" })
  })

  it("rejects a non-success response even when its JSON happens to resemble a valid diff", async () => {
    respond(valid, 403)
    await expect(fetchProjectDiff(projectId)).rejects.toMatchObject({ status: 403 })
  })

  it.each([
    null, [], { error: "Error disguised as HTTP 200" },
    { ...valid, changedFiles: undefined }, { ...valid, changedFiles: {} },
    { ...valid, changedFiles: [null] }, { ...valid, changedFiles: [{ path: "a.md", status: "M" }] },
    { ...valid, changedFiles: [{ path: "a.md", status: "M", safeToExpand: "true" }] },
    { ...valid, warnings: undefined }, { ...valid, warnings: [42] },
    { ...valid, diffStat: undefined }, { ...valid, truncated: "false" },
    { ...valid, unifiedDiff: {} }, { ...valid, baseCommit: 12 },
  ])("rejects malformed successful payload %# before it reaches the task UI", async (body) => {
    respond(body)
    await expect(fetchProjectDiff(projectId)).rejects.toThrow("响应缺少有效")
  })

  it("rejects non-JSON successful responses with a usable error message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>Error</html>", { status: 200 })))
    await expect(fetchProjectDiff(projectId)).rejects.toThrow("不是有效 JSON")
  })

  it("preserves a network error for the task UI fallback", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network unavailable")))
    await expect(fetchProjectDiff(projectId)).rejects.toThrow("Network unavailable")
  })
})
