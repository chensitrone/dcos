import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"

const SECRET = "operator-secret"

function request(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/court-board/review-state", { headers })
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("DCOS operator authentication", () => {
  it("fails closed when DCOS_WRITE_TOKEN is missing", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", undefined)
    expect(checkDcosOperatorAccess(request())).toMatchObject({ ok: false, status: 503 })
  })

  it("rejects a wrong header and accepts the exact header", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", SECRET)
    expect(checkDcosOperatorAccess(request({ "x-dcos-token": "wrong" }))).toMatchObject({ ok: false, status: 401 })
    expect(checkDcosOperatorAccess(request({ "x-dcos-token": SECRET }))).toEqual({ ok: true, source: "header" })
  })

  it("accepts a valid same-origin cookie (Origin header)", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", SECRET)
    expect(checkDcosOperatorAccess(request({
      cookie: `dcos_write_token=${SECRET}`,
      origin: "http://localhost",
    }))).toEqual({ ok: true, source: "cookie" })
  })

  it("rejects a valid cookie when Origin header is absent (sec-fetch-site no longer trusted)", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", SECRET)
    // DCOS-AUTH-XFF-HARDENING-1：Sec-Fetch-Site 可伪造，不再作为同源证明。
    expect(checkDcosOperatorAccess(request({
      cookie: `dcos_write_token=${SECRET}`,
      "sec-fetch-site": "same-origin",
    }))).toMatchObject({ ok: false, status: 403 })
  })

  it("rejects a valid cookie from a cross-origin request", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", SECRET)
    expect(checkDcosOperatorAccess(request({
      cookie: `dcos_write_token=${SECRET}`,
      origin: "http://evil.example.com",
    }))).toMatchObject({ ok: false, status: 403 })
  })

  it("does not trust forwarded localhost headers", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", SECRET)
    expect(checkDcosOperatorAccess(request({
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": "localhost",
      "x-forwarded-proto": "http",
    }))).toMatchObject({ ok: false, status: 401 })
  })

  it("rejects cookie auth when Origin mismatches even if sec-fetch-site claims same-origin", () => {
    vi.stubEnv("DCOS_WRITE_TOKEN", SECRET)
    // 攻击者伪造 sec-fetch-site=same-origin + 无 Origin：必须 fail closed。
    expect(checkDcosOperatorAccess(request({
      cookie: `dcos_write_token=${SECRET}`,
      "sec-fetch-site": "same-origin",
      origin: "http://evil.example.com",
    }))).toMatchObject({ ok: false, status: 403 })
  })
})
