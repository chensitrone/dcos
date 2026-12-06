import { NextRequest, NextResponse } from "next/server"

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])
const REMOTE_AUTH_PATH = "/api/remote-auth"
const HUMAN_SIGNOFF_PATHS = new Set(["/api/collab/signoff", "/api/collab/bridge-holds"])
const HUMAN_INTENT_DECISION_PATTERN = /^\/api\/human-intent-local-mvp\/[^/]+\/decision$/
const OPERATOR_COOKIE_NAME = "dcos_write_token"

/**
 * @file DCOS-AUTH-XFF-HARDENING-1
 *
 * 信任模型（2026-08-16 修正）：
 * - Locality is deployment topology, not identity.
 * - 应用层绝不从任意 HTTP 请求头（X-Forwarded-For / Host / Sec-Fetch-Site 等
 *   客户端可伪造字段）推断客户端身份。
 * - 写请求必须携带显式凭据之一，否则 fail closed（401）：
 *     ① x-dcos-token 头 == DCOS_WRITE_TOKEN（operator / agent）
 *     ② dcos_write_token cookie == DCOS_WRITE_TOKEN（浏览器 UI，经 remote-auth 签发）
 *     ③ x-dcos-api-key 头 == DCOS_API_KEY（脚本 / 外部回调）
 * - 端点层仍保留各自独立认证（纵深防御），middleware 只做第一道快速拒绝。
 */
export function middleware(request: NextRequest) {
  // remote-auth 是凭据签发端点：自身校验 token 并签发 cookie，不做前置拦截。
  if (request.method === "POST" && request.nextUrl.pathname === REMOTE_AUTH_PATH) {
    return NextResponse.next()
  }

  // 专用人类终审 / Hold 放行端点使用与 DCOS_WRITE_TOKEN 物理隔离的 DCOS_HUMAN_SIGNOFF_TOKEN，由端点层统一校验并返回 403。
  if (
    request.method === "POST" &&
    (HUMAN_SIGNOFF_PATHS.has(request.nextUrl.pathname) ||
      HUMAN_INTENT_DECISION_PATTERN.test(request.nextUrl.pathname))
  ) {
    return NextResponse.next()
  }

  if (!WRITE_METHODS.has(request.method)) {
    return NextResponse.next()
  }

  const writeToken = process.env.DCOS_WRITE_TOKEN
  const apiKey = process.env.DCOS_API_KEY?.trim()

  const headerToken = request.headers.get("x-dcos-token")
  const cookieToken = request.cookies.get(OPERATOR_COOKIE_NAME)?.value
  const headerApiKey = request.headers.get("x-dcos-api-key")

  const hasValidCredential =
    (writeToken && (headerToken === writeToken || cookieToken === writeToken)) ||
    (apiKey && headerApiKey === apiKey)

  if (!hasValidCredential) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  return NextResponse.next()
}

export const config = {
  matcher: ["/api/:path*"],
}
