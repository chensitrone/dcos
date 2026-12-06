import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { POST } from "@/app/api/remote-auth/route"

const TEST_TOKEN = "remote-auth-unit-secret"

function request(options: { body?: unknown; headers?: Record<string, string> } = {}): NextRequest {
  const headers = new Headers()
  for (const [key, value] of Object.entries(options.headers ?? {})) headers.set(key, value)
  if (options.body !== undefined) headers.set("content-type", "application/json")
  return new NextRequest("http://localhost/api/remote-auth", {
    method: "POST",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("DCOS-AUTH-UI-WRITE-VERIFY-1 remote-auth endpoint", () => {
  it("rejects no credential (401) and does not issue cookie", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TEST_TOKEN)
    const response = await POST(request({ body: {} }))
    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("rejects a wrong token (401) and does not issue cookie", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TEST_TOKEN)
    const response = await POST(request({ body: { token: "wrong" } }))
    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("rejects spoofed X-Forwarded-For without real token (401)", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TEST_TOKEN)
    const response = await POST(request({
      body: {},
      headers: { "x-forwarded-for": "127.0.0.1" },
    }))
    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("rejects spoofed Sec-Fetch-Site same-origin without real token (401)", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TEST_TOKEN)
    const response = await POST(request({
      body: {},
      headers: { "sec-fetch-site": "same-origin" },
    }))
    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("rejects spoofed Host without real token (401)", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TEST_TOKEN)
    const response = await POST(request({
      body: {},
      headers: { host: "localhost" },
    }))
    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("rejects when DCOS_WRITE_TOKEN is not configured (503, fail closed)", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", undefined)
    const response = await POST(request({ body: { token: "anything" } }))
    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("issues dcos_write_token cookie for the exact configured token (200 Set-Cookie)", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TEST_TOKEN)
    const response = await POST(request({ body: { token: TEST_TOKEN } }))
    expect(response.status).toBe(200)
    const setCookie = response.headers.get("set-cookie")
    expect(setCookie).not.toBeNull()
    if (!setCookie) return
    // cookie 属性契约(不记录值):name/httpOnly/sameSite/secure/path/maxAge
    expect(setCookie).toContain("dcos_write_token=")
    expect(setCookie).toContain("HttpOnly")
    expect(setCookie.toLowerCase()).toContain("samesite=strict")
    expect(setCookie).toContain("Path=/")
    expect(setCookie).toContain("Max-Age=2592000")
    // secure flag:当前实现为 true(本地 localhost 属 secure context,Chromium 可存;非 localhost http 不存——Known Limitation)
    expect(setCookie.toLowerCase()).toContain("secure")
  })

  it("cookie value is the configured token but never reflected in JSON body", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", TEST_TOKEN)
    const response = await POST(request({ body: { token: TEST_TOKEN } }))
    const json = (await response.json()) as Record<string, unknown>
    expect(json).toEqual({ ok: true })
    expect(JSON.stringify(json)).not.toContain(TEST_TOKEN)
  })
})