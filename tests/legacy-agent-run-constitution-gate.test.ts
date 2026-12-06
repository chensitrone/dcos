import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
const mocks = vi.hoisted(() => ({ runAgentFromRequest: vi.fn() }))
vi.mock("@/lib/agent-run-executor", () => ({ runAgentFromRequest: mocks.runAgentFromRequest }))

import { POST } from "@/app/api/agent-run/route"
import { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"

const ORIGINAL_API_KEY = process.env.DCOS_API_KEY
const ORIGINAL_PROJECT_ROOT = process.env.DCOS_PROJECT_ROOT
const ORIGINAL_LEGACY_FLAG = process.env.DCOS_ALLOW_LEGACY_AGENT_RUN
const roots: string[] = []

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "legacy-agent-run-constitution-"))
  roots.push(value)
  return value
}

function request(): NextRequest {
  return new NextRequest("http://localhost/api/agent-run", {
    method: "POST",
    headers: { "content-type": "application/json", "x-dcos-api-key": "test-key" },
    body: JSON.stringify({
      request: {
        taskId: "DCOS-LEGACY-1",
        officialId: "works",
        runtimeName: "Hermes",
        mode: "local-command",
        prompt: "legacy test",
      },
    }),
  })
}

async function loadOnlyViolation(projectRoot: string) {
  const storeRoot = join(projectRoot, "data", "constitution_violations")
  const files = await readdir(join(storeRoot, "constitution-violations"))
  expect(files).toHaveLength(1)
  return new ConstitutionViolationEvidenceStore(storeRoot).load(files[0].replace(/\.json$/, ""))
}

beforeEach(() => {
  mocks.runAgentFromRequest.mockReset()
  process.env.DCOS_API_KEY = "test-key"
  delete process.env.DCOS_ALLOW_LEGACY_AGENT_RUN
})

afterEach(async () => {
  restoreEnv("DCOS_API_KEY", ORIGINAL_API_KEY)
  restoreEnv("DCOS_PROJECT_ROOT", ORIGINAL_PROJECT_ROOT)
  restoreEnv("DCOS_ALLOW_LEGACY_AGENT_RUN", ORIGINAL_LEGACY_FLAG)
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })))
})

describe("legacy agent-run Constitution gate", () => {
  it("denies legacy execution by default, records CI-17 and never invokes the executor", async () => {
    const projectRoot = await root()
    process.env.DCOS_PROJECT_ROOT = projectRoot

    const response = await POST(request())
    const payload = await response.json() as { code?: string }

    expect(response.status).toBe(403)
    expect(payload.code).toBe("LEGACY_AGENT_RUN_DISABLED")
    expect(mocks.runAgentFromRequest).not.toHaveBeenCalled()
    expect(await loadOnlyViolation(projectRoot)).toMatchObject({
      invariantId: "CI-17",
      finalTruthAuthority: false,
      reason: expect.stringContaining("LEGACY_AGENT_RUN_DISABLED"),
    })
  })

  it("allows only the explicit compatibility flag and still records the bypass violation", async () => {
    const projectRoot = await root()
    process.env.DCOS_PROJECT_ROOT = projectRoot
    process.env.DCOS_ALLOW_LEGACY_AGENT_RUN = "true"
    mocks.runAgentFromRequest.mockResolvedValue({
      id: "run-1",
      taskId: "DCOS-LEGACY-1",
      officialId: "works",
      runtimeName: "Hermes",
      mode: "local-command",
      status: "completed",
      output: "legacy override",
      createdAt: "2026-08-23 13:00",
    })

    const response = await POST(request())

    expect(response.status).toBe(200)
    expect(mocks.runAgentFromRequest).toHaveBeenCalledTimes(1)
    expect(await loadOnlyViolation(projectRoot)).toMatchObject({
      invariantId: "CI-17",
      finalTruthAuthority: false,
      reason: expect.stringContaining("LEGACY_AGENT_RUN_OVERRIDE"),
    })
  })
})
