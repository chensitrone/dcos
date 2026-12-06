import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
vi.mock("server-only", () => ({}))
import { GET, POST } from "@/app/api/remote-auth/route"
import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
afterEach(() => vi.unstubAllEnvs())
describe("operator cookie transport", () => {
  it.each([
    ["development", "http://127.0.0.1:3000", "http://127.0.0.1:3000", false],
    ["development", "http://localhost:3000", "http://localhost:3000", false],
    ["production", "http://127.0.0.1:3000", "http://127.0.0.1:3000", true],
    ["development", "https://example.com", "https://example.com", true],
    ["development", "http://example.com", "http://example.com", true],
    ["development", "http://127.0.0.1:3000", "https://example.com", true],
    ["development", "http://127.0.0.1:3000", "", true],
  ])("keeps expected Secure behavior for %s %s %s", async (mode, origin, sentOrigin, secure) => {
    vi.stubEnv("NODE_ENV", mode); vi.stubEnv("DCOS_WRITE_TOKEN", "fixture-token")
    const r = await POST(new NextRequest(`${origin}/api/remote-auth`, { method: "POST", headers: { origin: sentOrigin, host: new URL(origin).host }, body: JSON.stringify({ token: "fixture-token", diagnostics: true }) }))
    expect(r.status).toBe(200)
    const cookie = r.headers.get("set-cookie")!
    expect(cookie.includes("Secure")).toBe(secure)
    expect(cookie).toContain("HttpOnly")
    expect(cookie).toContain("SameSite=strict")
    const result = await r.json()
    expect(result.ok).toBe(true)
    expect(result.transport.cookieSecure).toBe(secure)
    expect(result.transport.originPresent).toBe(Boolean(sentOrigin))
    expect(result.transport.originMatchesHost).toBe(sentOrigin === `http://${new URL(origin).host}`)
    expect(Object.values(result.transport).every(value => typeof value === "boolean")).toBe(true)
    expect(JSON.stringify(result)).not.toContain("fixture-token")
  })
  it("does not issue cookies for wrong credentials", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "fixture-token")
    const r = await POST(new NextRequest("http://127.0.0.1:3000/api/remote-auth", { method: "POST", body: '{"token":"wrong"}' }))
    expect(r.status).toBe(401); expect(r.headers.get("set-cookie")).toBeNull()
  })
  it("accepts an authenticated raw loopback origin despite NextURL normalization, not cross-origin or wrong-port cookies", () => {
    vi.stubEnv("NODE_ENV", "development"); vi.stubEnv("DCOS_WRITE_TOKEN", "fixture-token")
    const request = (origin: string) => new NextRequest("http://127.0.0.1:3000/api/step-review", { headers: { host: "127.0.0.1:3000", origin, cookie: "dcos_write_token=fixture-token" } })
    expect(checkDcosOperatorAccess(request("http://127.0.0.1:3000")).ok).toBe(true)
    expect(checkDcosOperatorAccess(request("http://127.0.0.1:4000")).ok).toBe(false)
    expect(checkDcosOperatorAccess(request("https://example.com")).ok).toBe(false)
  })

  it.each([
    [{}, false],
    [{ cookie: "dcos_write_token=wrong" }, false],
    [{ "x-dcos-token": "fixture-token" }, false],
    [{ "x-dcos-api-key": "fixture-token" }, false],
    [{ cookie: "dcos_write_token=fixture-token" }, true],
  ])("verifies browser cookie presence without granting header identities: %j", async (headers, authenticated) => {
    vi.stubEnv("DCOS_WRITE_TOKEN", "fixture-token")
    const response = await GET(new NextRequest("http://127.0.0.1:3000/api/remote-auth", {
      headers: headers as Record<string, string>,
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ authenticated })
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("does not accept any cookie when operator auth is unconfigured", async () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", undefined)
    const response = await GET(new NextRequest("http://127.0.0.1:3000/api/remote-auth", {
      headers: { cookie: "dcos_write_token=fixture-token" },
    }))
    expect(await response.json()).toEqual({ authenticated: false })
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("distinguishes a valid token response from a missing browser session", async () => {
    vi.stubEnv("NODE_ENV", "development"); vi.stubEnv("DCOS_WRITE_TOKEN", "fixture-token")
    const login = await POST(new NextRequest("http://127.0.0.1:3000/api/remote-auth", {
      method: "POST", headers: { host: "127.0.0.1:3000" }, body: JSON.stringify({ token: "fixture-token", diagnostics: true }),
    }))
    expect(login.status).toBe(200)
    expect((await login.json()).transport).toMatchObject({ originPresent: false, originMatchesHost: false, cookieSecure: true })
    const verification = await GET(new NextRequest("http://127.0.0.1:3000/api/remote-auth"))
    expect(await verification.json()).toEqual({ authenticated: false })
    expect(verification.headers.get("set-cookie")).toBeNull()
  })
})
