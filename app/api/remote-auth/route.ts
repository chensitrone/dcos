import { NextRequest, NextResponse } from "next/server"
import { DCOS_OPERATOR_COOKIE_NAME, hasDcosOperatorCookie } from "@/lib/dcos-operator-auth"

export const dynamic = "force-dynamic"
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30

type RemoteAuthBody = {
  token?: unknown
  diagnostics?: unknown
}

export async function GET(request: NextRequest) {
  return NextResponse.json({
    authenticated: hasDcosOperatorCookie(request.cookies.get(DCOS_OPERATOR_COOKIE_NAME)?.value),
  }, { headers: { "Cache-Control": "no-store" } })
}

export async function POST(request: NextRequest) {
  const configuredToken = process.env.DCOS_WRITE_TOKEN
  const body = (await request.json().catch(() => null)) as RemoteAuthBody | null

  if (!configuredToken || !body || typeof body.token !== "string" || body.token !== configuredToken) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  // HTTP loopback development needs a non-Secure cookie (not all WebViews
  // exempt localhost). Remote origins and production always retain Secure.
  const development = process.env.NODE_ENV === "development"
  const http = request.nextUrl.protocol === "http:"
  const host = request.headers.get("host") || ""
  const origin = request.headers.get("origin")
  const loopbackHost =
    ["localhost", "127.0.0.1", "[::1]"].includes(request.nextUrl.hostname) &&
    /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host)
  const originMatchesHost = origin === `http://${host}`
  const localDevelopment = development && http && loopbackHost && originMatchesHost
  const transport = {
    development, http, loopbackHost, originPresent: Boolean(origin), originMatchesHost,
    cookieSecure: !localDevelopment,
  }
  const response = NextResponse.json(body.diagnostics === true ? { ok: true, transport } : { ok: true },
    { headers: { "Cache-Control": "no-store" } })
  response.cookies.set({
    name: DCOS_OPERATOR_COOKIE_NAME,
    value: configuredToken,
    httpOnly: true,
    secure: !localDevelopment,
    sameSite: "strict",
    path: "/",
    maxAge: COOKIE_MAX_AGE_SECONDS,
  })
  return response
}
