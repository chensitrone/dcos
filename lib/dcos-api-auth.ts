import { NextRequest, NextResponse } from "next/server"
import { checkDcosOperatorAccess, constantTimeEqual, DCOS_OPERATOR_COOKIE_NAME } from "@/lib/dcos-operator-auth"

/**
 * @file DCOS-AUTH-XFF-HARDENING-1
 *
 * 信任模型修正（2026-08-16）：
 * - requireConfiguredApiKey：显式凭据校验，X-DCOS-API-Key 必须等于 DCOS_API_KEY。
 * - optionalConfiguredApiKey 已废弃语义：未配置 DCOS_API_KEY 时**不再放行**（fail closed），
 *   返回 503。任何依赖"未配置即放行"的调用方必须改为显式认证。
 * - isBrowserSameOriginRequest 不再是身份豁免条件：Sec-Fetch-Site / Origin 均属
 *   客户端可伪造字段，只能作为辅助信号（如 CSRF 纵深），不能作为写权限证明。
 *   浏览器 UI 的合法写路径应使用 dcos_write_token cookie（经 remote-auth 签发）。
 */

export function requireConfiguredApiKey(request: NextRequest) {
  const expected = process.env.DCOS_API_KEY?.trim()

  if (!expected) {
    return NextResponse.json(
      {
        error: "DCOS_API_KEY is not configured",
        hint: "Set DCOS_API_KEY before accepting external callbacks.",
      },
      { status: 503 }
    )
  }

  const actual = request.headers.get("x-dcos-api-key")
  if (actual !== expected) {
    return NextResponse.json(
      { error: "Unauthorized", hint: "Set X-DCOS-API-Key header." },
      { status: 401 }
    )
  }

  return null
}

/**
 * 浏览器同源请求判断——仅作辅助信号，不作身份豁免。
 *
 * 历史语义（已废弃）：Sec-Fetch-Site=same-origin 时豁免 API key。该头可伪造，
 * 且 middleware 不再信任任何客户端可伪造字段，因此本函数不再用于授权决策。
 * 保留导出仅为兼容已编译引用；新代码不应将返回值作为写权限证明。
 *
 * @deprecated DCOS-AUTH-XFF-HARDENING-1 之后不再作为身份判定使用
 */
export function isBrowserSameOriginRequest(request: NextRequest) {
  return request.headers.get("sec-fetch-site") === "same-origin"
}

/**
 * 统一写鉴权入口：显式凭据（operator token / API key）任一通过即可。
 *
 * 组合顺序：
 * ① x-dcos-token 头 == DCOS_WRITE_TOKEN（operator / agent）
 * ② dcos_write_token cookie == DCOS_WRITE_TOKEN（浏览器 UI，经 remote-auth 签发）
 * ③ x-dcos-api-key 头 == DCOS_API_KEY（脚本 / 外部回调）
 *
 * 全部失败时返回具体错误（401 / 403 / 503），不因缺少任一配置而放行。
 */
export function checkDcosWriteAccess(request: NextRequest): NextResponse | null {
  const operatorAccess = checkDcosOperatorAccess(request)
  if (operatorAccess.ok) return null

  const keyError = requireConfiguredApiKey(request)
  if (keyError === null) return null

  // 优先返回最精确的错误语义：
  // - 任一凭据已配置但未通过 → 401/403（明确的未授权）
  // - 全部凭据未配置 → 503（环境未就绪）
  if (operatorAccess.status === 503 && keyError.status === 503) {
    return NextResponse.json({ error: "写鉴权未配置：需设置 DCOS_WRITE_TOKEN 或 DCOS_API_KEY。" }, { status: 503 })
  }
  if (keyError.status === 401) {
    return keyError
  }
  return NextResponse.json({ error: operatorAccess.error }, { status: operatorAccess.status })
}

/** Read endpoints expose local task and board data, so they also need a real credential.
 * A browser GET usually omits Origin; when it is present it must match this request.
 */
export function checkDcosReadAccess(request: NextRequest): NextResponse | null {
  const operatorToken = process.env.DCOS_WRITE_TOKEN
  const apiKey = process.env.DCOS_API_KEY?.trim()
  if (!operatorToken && !apiKey) {
    return NextResponse.json({ error: "读取鉴权未配置：需设置 DCOS_WRITE_TOKEN 或 DCOS_API_KEY。" }, { status: 503 })
  }

  const origin = request.headers.get("origin")
  if (origin !== null && origin !== request.nextUrl.origin) {
    // NextRequest normalizes 127.0.0.1 to localhost in local development.
    // Accept the raw loopback Host only when its port matches the request URL.
    const host = request.headers.get("host") ?? ""
    const loopbackHost = /^(localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/.exec(host)
    const sameLoopbackPort = Boolean(loopbackHost && (loopbackHost[2] ?? "") === request.nextUrl.port)
    const localDevelopment = process.env.NODE_ENV === "development" &&
      request.nextUrl.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(request.nextUrl.hostname)
    if (!localDevelopment || !sameLoopbackPort || origin !== `http://${host}`) {
      return NextResponse.json({ error: "跨域读取请求被拒绝。" }, { status: 403 })
    }
  }

  const headerToken = request.headers.get("x-dcos-token")
  if (operatorToken && headerToken !== null && constantTimeEqual(headerToken, operatorToken)) return null

  const cookieToken = request.cookies.get(DCOS_OPERATOR_COOKIE_NAME)?.value
  if (operatorToken && cookieToken !== undefined && constantTimeEqual(cookieToken, operatorToken)) return null

  const suppliedApiKey = request.headers.get("x-dcos-api-key")
  if (apiKey && suppliedApiKey !== null && constantTimeEqual(suppliedApiKey, apiKey)) return null

  return NextResponse.json({ error: "未通过读取鉴权。" }, { status: 401 })
}

/**
 * 可选 API key 校验（fail-closed 语义）。
 *
 * @deprecated 语义已收紧：DCOS_API_KEY 未配置时返回 503 而非放行。
 * 调用方应改用 requireConfiguredApiKey 或端点级操作员认证。
 */
export function optionalConfiguredApiKey(request: NextRequest) {
  const expected = process.env.DCOS_API_KEY?.trim()
  if (!expected) {
    return NextResponse.json(
      {
        error: "DCOS_API_KEY is not configured",
        hint: "Set DCOS_API_KEY before accepting external callbacks.",
      },
      { status: 503 }
    )
  }

  const actual = request.headers.get("x-dcos-api-key")
  if (actual !== expected) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  return null
}
