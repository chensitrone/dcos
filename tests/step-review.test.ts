import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { NextRequest } from "next/server"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
vi.mock("server-only", () => ({}))
import { buildStepPreview, validateReviewInput, runStepReview, stepFailureMessage } from "@/lib/step-review"
import { POST } from "@/app/api/step-review/route"
import { StepReviewPanel } from "@/app/human-intent/step-review-panel"

const roots: string[] = []
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))) })
async function fixture(file = "lib/example.ts", content = "export const value = 1\n") {
  const root = await mkdtemp(path.join(tmpdir(), "dcos-step-test-")); roots.push(root)
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim()
  git("init"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test")
  git("-c", "core.hooksPath=NUL", "commit", "--allow-empty", "-m", "base")
  await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), content)
  git("add", "--", file); git("-c", "core.hooksPath=NUL", "commit", "-m", "example")
  return root
}
describe("Step text-only review", () => {
  it.each([
    [{ error: "STEP_REVIEW_FAILED", finish_reason: "length" }, "输出达到上限"],
    [{ error: "STEP_REVIEW_FAILED", type: "APITimeoutError" }, "响应超时"],
    [{ error: "STEP_REVIEW_FAILED", http_status: 429 }, "限流或额度"],
    [{ error: "STEP_REVIEW_FAILED", http_status: 401 }, "不必重新登录 DCOS"],
    [{ error: "STEP_REVIEW_FAILED", stage: "profile" }, "未发送请求"],
    [{ error: "STEP_REVIEW_FAILED", stage: "response" }, "格式不符合"],
  ])("classifies safe provider failure %j", (data, expected) => {
    const message = stepFailureMessage(JSON.stringify({ ...data, private: "do-not-expose" }))
    expect(message).toContain(expected)
    expect(message).not.toContain("do-not-expose")
  })
  it("never forwards arbitrary child output", () => {
    expect(stepFailureMessage("private traceback")).not.toContain("private traceback")
    expect(stepFailureMessage("", true)).toContain("子进程超时")
  })
  it("renders preview first without exposing a send button or reading browser storage on the server", () => {
    const html = renderToStaticMarkup(React.createElement(StepReviewPanel))
    expect(html).toContain("预览将发送的内容")
    expect(html).not.toContain("确认发送给 Step 审阅")
    expect(html).toContain("模型意见不等于工单审核通过")
  })
  it.each([null, [], {}, { action: "review", commit: "HEAD", goal: "test" }, { action: "preview", commit: "--help", goal: "test" }, { action: "preview", commit: "HEAD", goal: "test", endpoint: "other" }])("rejects malformed input %j", input => { expect(() => validateReviewInput(input)).toThrow() })
  it("pins HEAD and digest to committed content, ignoring dirty files", async () => {
    const root = await fixture(); const first = await buildStepPreview("HEAD", "review", root)
    await writeFile(path.join(root, "lib/example.ts"), "private dirty content")
    const second = await buildStepPreview("HEAD", "review", root)
    expect(second).toEqual(first); expect(first.commit).toMatch(/^[a-f0-9]{40}$/)
    expect(first.diff).not.toContain("private dirty content")
    expect((await buildStepPreview("HEAD", "different goal", root)).digest).not.toBe(first.digest)
  })
  it("rejects credential/config paths", async () => { await expect(buildStepPreview("HEAD", "review", await fixture(".env", "PRIVATE=yes"))).rejects.toThrow("不可发送") })
  it("rejects secret-like content before provider use", async () => { await expect(buildStepPreview("HEAD", "review", await fixture("lib/example.ts", 'const apiKey = "abcdefghijklmnopqrstuv"'))).rejects.toThrow("凭据") })
  it("requires session enablement for model use", async () => {
    vi.stubEnv("DCOS_ALLOW_STEP_REVIEW", "")
    await expect(runStepReview({ commit: "a".repeat(40), digest: "b".repeat(64), files: [], goal: "review", diff: "test" })).rejects.toThrow("尚未")
  })
  it("deduplicates confirmations and rejects overlapping different reviews", async () => {
    vi.stubEnv("DCOS_ALLOW_STEP_REVIEW", "true")
    const preview = { commit: "a".repeat(40), digest: "c".repeat(64), files: [], goal: "review", diff: "test" }
    let finish!: (value: { model: string; text: string; inputTokens: number; outputTokens: number; reviewedAt: string }) => void
    const invoke = vi.fn(() => new Promise<{ model: string; text: string; inputTokens: number; outputTokens: number; reviewedAt: string }>(resolve => { finish = resolve }))
    const first = runStepReview(preview, invoke)
    const duplicate = runStepReview(preview, invoke)
    await expect(runStepReview({ ...preview, digest: "d".repeat(64) }, invoke)).rejects.toThrow("正在进行")
    finish({ model: "step-3.7-flash", text: "review", inputTokens: 1, outputTokens: 1, reviewedAt: "now" })
    expect(await first).toEqual(await duplicate)
    await runStepReview(preview, invoke)
    expect(invoke).toHaveBeenCalledTimes(1)
  })
  it("caches provider failure without automatic retry", async () => {
    vi.stubEnv("DCOS_ALLOW_STEP_REVIEW", "true")
    const preview = { commit: "a".repeat(40), digest: "e".repeat(64), files: [], goal: "review", diff: "test" }
    const invoke = vi.fn().mockRejectedValue(new Error("unavailable"))
    await expect(runStepReview(preview, invoke)).rejects.toThrow("unavailable")
    await expect(runStepReview(preview, invoke)).rejects.toThrow("unavailable")
    expect(invoke).toHaveBeenCalledTimes(1)
  })
  it("rejects oversized authenticated bodies without parsing", async () => {
    vi.stubEnv("DCOS_API_KEY", "test-key")
    expect((await POST(new NextRequest("http://localhost/api/step-review", { method: "POST", headers: { "x-dcos-api-key": "test-key" }, body: "x".repeat(10001) }))).status).toBe(413)
  })
  it("rejects unauthenticated requests before accessing repository or provider", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", ""); vi.stubEnv("DCOS_API_KEY", "")
    expect((await POST(new NextRequest("http://localhost/api/step-review", { method: "POST", body: "{}" }))).status).toBe(503)
  })
  it.each(["null", "[]", "broken", '{"action":"review","commit":"HEAD","goal":"review"}'])("returns 400 for authorized malformed body %s", async body => {
    vi.stubEnv("DCOS_API_KEY", "test-key")
    expect((await POST(new NextRequest("http://localhost/api/step-review", { method: "POST", headers: { "x-dcos-api-key": "test-key" }, body }))).status).toBe(400)
  })
})
