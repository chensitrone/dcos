import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import { createDcosApiClient } from "@/plugins/dcos/mcp-server/src/client"

const KEY = "plugin-read-contract-test-key"

afterEach(() => vi.unstubAllEnvs())

describe("DCOS plugin and server read authentication contract", () => {
  it.each([
    { clientKey: KEY, serverKey: KEY, status: 200 },
    { clientKey: undefined, serverKey: KEY, status: 401 },
    { clientKey: "wrong-contract-test-key", serverKey: KEY, status: 401 },
    { clientKey: KEY, serverKey: "", status: 503 },
  ])("uses the real server read guard for HTTP $status", async ({ clientKey, serverKey, status }) => {
    vi.stubEnv("DCOS_API_KEY", serverKey)
    vi.stubEnv("DCOS_WRITE_TOKEN", "")
    const statuses: number[] = []
    const client = createDcosApiClient({
      apiKey: clientKey,
      fetchImpl: async (url, init) => {
        const denied = checkDcosReadAccess(new NextRequest(url, { method: init?.method, headers: init?.headers }))
        const response = denied ?? Response.json({ items: [] })
        statuses.push(response.status)
        return response
      },
    })

    if (status === 200) {
      await expect(client.listBoardItems()).resolves.toEqual([])
    } else {
      await expect(client.listBoardItems()).rejects.toMatchObject({
        code: status === 401 ? "PERMISSION_DENIED" : "UPSTREAM_ERROR",
        status,
      })
    }
    expect(statuses).toEqual([status])
  })
})
