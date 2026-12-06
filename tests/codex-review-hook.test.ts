import { describe, expect, it, vi } from "vitest"

import {
  parseReadyMarker,
  parseTaskContext,
  runHook,
} from "@/scripts/codex-review-hook"

const TASK_ID = "DCOS-AUTO-REVIEW-1B"
const HASH = "0123456789abcdef0123456789abcdef01234567"

describe("codex review hook parsers", () => {
  it("parses a valid task context block", () => {
    expect(parseTaskContext(`DCOS_TASK_CONTEXT_V1\ntaskId: ${TASK_ID}\nprojectId: digital-court-os`))
      .toEqual({ schemaVersion: 1, taskId: TASK_ID, projectId: "digital-court-os" })
  })

  it("rejects duplicate markers, invalid ids, control characters, and ordinary prompts", () => {
    expect(parseTaskContext("普通任务提示，没有标记")).toBeNull()
    expect(parseTaskContext("DCOS_TASK_CONTEXT_V1\nDCOS_TASK_CONTEXT_V1\ntaskId: A\nprojectId: B")).toBeNull()
    expect(parseTaskContext("DCOS_TASK_CONTEXT_V1\ntaskId: bad id\nprojectId: B")).toBeNull()
    expect(parseTaskContext("DCOS_TASK_CONTEXT_V1\ntaskId: A\nprojectId: B\uFFFD")).toBeNull()
  })

  it("parses a valid READY marker and rejects malformed ones", () => {
    const ready = `DCOS_HANDOFF_READY_V1 taskId=${TASK_ID} headCommit=${HASH}`
    expect(parseReadyMarker(ready)).toEqual({ schemaVersion: 1, taskId: TASK_ID, headCommit: HASH })
    expect(parseReadyMarker("普通最终回复")).toBeNull()
    expect(parseReadyMarker(`DCOS_HANDOFF_READY_V1 taskId=${TASK_ID} headCommit=abcdef`)).toBeNull()
    expect(parseReadyMarker(`${ready}\n${ready}`)).toBeNull()
    expect(parseReadyMarker(`DCOS_HANDOFF_READY_V1 taskId=${TASK_ID} headCommit=${HASH}\u0007`)).toBeNull()
  })
})

describe("codex review hook modes", () => {
  function fetchStub() {
    return vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
    }))
  }

  it("no-ops without a task context and never calls the server", async () => {
    const fetchImpl = fetchStub()
    const result = await runHook("user-prompt", { prompt: "普通提示" }, {}, fetchImpl)
    expect(result).toEqual({ suppressOutput: true })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("binds a task context and returns the base commit", async () => {
    const fetchImpl = fetchStub()
    fetchImpl.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ context: { taskId: TASK_ID, baseCommit: HASH } }),
    })
    const result = await runHook("user-prompt", {
      session_id: "session-1",
      cwd: "C:\\repo",
      prompt: `DCOS_TASK_CONTEXT_V1\ntaskId: ${TASK_ID}\nprojectId: digital-court-os`,
    }, { DCOS_API_KEY: "secret-key", DCOS_BASE_URL: "http://127.0.0.1:3000" }, fetchImpl)

    expect(result).toMatchObject({ suppressOutput: true, additionalContext: expect.stringContaining(TASK_ID) })
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:3000/api/court-board/review-context",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "x-dcos-api-key": "secret-key" }),
      }),
    )
  })

  it("submits ready and handoff in stop mode", async () => {
    const fetchImpl = fetchStub()
    fetchImpl.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ handoff: { snapshotId: `${TASK_ID}-${HASH}` } }),
    })
    fetchImpl.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ item: { id: TASK_ID, status: "review_pending" } }),
    })
    const result = await runHook("stop", {
      session_id: "session-1",
      last_assistant_message: `DCOS_HANDOFF_READY_V1 taskId=${TASK_ID} headCommit=${HASH}`,
    }, { DCOS_API_KEY: "secret-key" }, fetchImpl)

    expect(result).toMatchObject({ continue: true, suppressOutput: true, message: expect.stringContaining(`${TASK_ID}-${HASH}`) })
    expect(fetchImpl).toHaveBeenNthCalledWith(1, "http://127.0.0.1:3000/api/court-board/review-ready", expect.any(Object))
    expect(fetchImpl).toHaveBeenNthCalledWith(2, "http://127.0.0.1:3000/api/court-board/review-handoff", expect.any(Object))
  })

  it("blocks on stop_hook_active after a previous failure", async () => {
    const fetchImpl = fetchStub()
    const result = await runHook("stop", {
      session_id: "session-1",
      stop_hook_active: true,
      last_assistant_message: `DCOS_HANDOFF_READY_V1 taskId=${TASK_ID} headCommit=${HASH}`,
    }, { DCOS_API_KEY: "secret-key" }, fetchImpl)

    expect(result).toMatchObject({ decision: "block" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("blocks on mismatched task ids between context and READY", async () => {
    const fetchImpl = fetchStub()
    const result = await runHook("stop", {
      session_id: "session-1",
      last_assistant_message: [
        `DCOS_TASK_CONTEXT_V1\ntaskId: OTHER-TASK\nprojectId: digital-court-os`,
        `DCOS_HANDOFF_READY_V1 taskId=${TASK_ID} headCommit=${HASH}`,
      ].join("\n"),
    }, { DCOS_API_KEY: "secret-key" }, fetchImpl)

    expect(result).toMatchObject({ decision: "block", message: expect.stringContaining("不一致") })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("redacts the API key from error messages", async () => {
    const fetchImpl = fetchStub()
    fetchImpl.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ error: "unauthorized secret-key leaked" }),
    })
    const result = await runHook("user-prompt", {
      session_id: "session-1",
      cwd: "C:\\repo",
      prompt: `DCOS_TASK_CONTEXT_V1\ntaskId: ${TASK_ID}\nprojectId: digital-court-os`,
    }, { DCOS_API_KEY: "secret-key" }, fetchImpl)

    expect(result.decision).toBe("block")
    expect(String(result.message)).not.toContain("secret-key")
  })
})
