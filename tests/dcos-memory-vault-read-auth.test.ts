import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const exportVault = vi.hoisted(() => vi.fn(() => ({
  files: [{ path: "Tasks/example.md", content: "private task details" }],
  stats: { vaultFileCount: 1, taskCount: 1 },
})))

vi.mock("server-only", () => ({}))
vi.mock("@/lib/memory-export", () => ({ exportVault }))

import { GET } from "@/app/api/memory-vault/route"

const TOKEN = "fixture-operator-token"
const KEY = "fixture-api-key"

function request(query = "", headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost:3000/api/memory-vault${query}`, { headers })
}

afterEach(() => {
  vi.unstubAllEnvs()
  exportVault.mockClear()
})

describe("memory vault GET credential boundary", () => {
  it("fails closed before exporting when no read credential is configured", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "")
    vi.stubEnv("DCOS_API_KEY", "")

    const response = await GET(request())
    expect(response.status).toBe(503)
    expect(exportVault).not.toHaveBeenCalled()
    expect(await response.json()).not.toHaveProperty("sample")
  })

  it("does not export or reveal previews to anonymous callers", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)

    const response = await GET(request())
    expect(response.status).toBe(401)
    expect(exportVault).not.toHaveBeenCalled()
    const payload = await response.json()
    expect(payload).not.toHaveProperty("files")
    expect(payload).not.toHaveProperty("sample")
  })

  it("keeps browser cookie and API-key previews available", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", KEY)

    const browserResponse = await GET(request("", { cookie: `dcos_write_token=${TOKEN}` }))
    const apiResponse = await GET(request("", { "x-dcos-api-key": KEY }))
    expect([browserResponse.status, apiResponse.status]).toEqual([200, 200])
    expect(exportVault).toHaveBeenCalledTimes(2)
    expect((await browserResponse.json()).sample).toEqual([{
      path: "Tasks/example.md", preview: "private task details",
    }])
  })

  it("retains the separate API-key and write-enable gates", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TOKEN)
    vi.stubEnv("DCOS_API_KEY", "")
    vi.stubEnv("MEMORY_EXPORT_ALLOW_WRITE", "false")

    const browserResponse = await GET(request("?write=true&confirm=WRITE_MEMORY_VAULT", {
      cookie: `dcos_write_token=${TOKEN}`,
    }))
    expect(browserResponse.status).toBe(503)

    vi.stubEnv("DCOS_API_KEY", KEY)
    const apiResponse = await GET(request("?write=true&confirm=WRITE_MEMORY_VAULT", {
      "x-dcos-api-key": KEY,
    }))
    expect(apiResponse.status).toBe(403)
    expect(exportVault).not.toHaveBeenCalled()
  })
})
