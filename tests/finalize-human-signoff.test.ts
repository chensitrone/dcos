import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createFinalizeHandler } from "@/app/api/court-board/finalize/handler"
import { DCOS_HUMAN_SIGNOFF_HEADER } from "@/lib/dcos-operator-auth"

describe("POST /api/court-board/finalize human signoff isolation", () => {
  const prevEnv = { ...process.env }
  let tempDir = ""

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "dcos-finalize-signoff-"))
    process.env.DCOS_WRITE_TOKEN = "write-secret-123"
    process.env.DCOS_ALLOW_JSON_WRITE = "true"
    delete process.env.DCOS_HUMAN_SIGNOFF_TOKEN
  })

  afterEach(() => {
    process.env = { ...prevEnv }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  })

  function makeReq(headers: Record<string, string>) {
    return new NextRequest("http://127.0.0.1:3000/api/court-board/finalize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
        "x-dcos-token": "write-secret-123",
        ...headers,
      },
      body: JSON.stringify({
        taskId: "DCOS-TEST-1",
        verdictId: "v-1",
        currentEvidenceDigest: "sha256:abc",
      }),
    })
  }

  it("rejects with 403 HUMAN_SIGNOFF_NOT_CONFIGURED when DCOS_HUMAN_SIGNOFF_TOKEN is unset", async () => {
    const handler = createFinalizeHandler({ verdictsRoot: tempDir })
    const res = await handler(makeReq({}))
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.code).toBe("HUMAN_SIGNOFF_NOT_CONFIGURED")
  })

  it("rejects with 403 HUMAN_SIGNOFF_FORBIDDEN when only DCOS_WRITE_TOKEN is supplied", async () => {
    process.env.DCOS_HUMAN_SIGNOFF_TOKEN = "human-signoff-secret-456"
    const handler = createFinalizeHandler({ verdictsRoot: tempDir })
    const res = await handler(makeReq({}))
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.code).toBe("HUMAN_SIGNOFF_FORBIDDEN")
  })

  it("rejects with 403 HUMAN_SIGNOFF_NOT_ISOLATED when signoff token equals write token", async () => {
    process.env.DCOS_HUMAN_SIGNOFF_TOKEN = "write-secret-123"
    const handler = createFinalizeHandler({ verdictsRoot: tempDir })
    const res = await handler(makeReq({ [DCOS_HUMAN_SIGNOFF_HEADER]: "write-secret-123" }))
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.code).toBe("HUMAN_SIGNOFF_NOT_ISOLATED")
  })

  it("allows checkFinalization when isolated human signoff token is provided", async () => {
    process.env.DCOS_HUMAN_SIGNOFF_TOKEN = "human-signoff-secret-456"
    const checkFinalization = vi.fn().mockResolvedValue({
      ok: false,
      kind: "verdict_required",
      detail: "missing verdict",
    })
    const handler = createFinalizeHandler({
      verdictsRoot: tempDir,
      authority: { checkFinalization } as never,
    })
    const res = await handler(makeReq({ [DCOS_HUMAN_SIGNOFF_HEADER]: "human-signoff-secret-456" }))
    expect(checkFinalization).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.code).toBe("REVIEW_VERDICT_REQUIRED")
  })
})
