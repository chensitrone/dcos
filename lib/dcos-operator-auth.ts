import "server-only"

import { createHash, timingSafeEqual } from "node:crypto"
import type { NextRequest } from "next/server"

export const DCOS_OPERATOR_COOKIE_NAME = "dcos_write_token"
export const DCOS_HUMAN_SIGNOFF_COOKIE_NAME = "dcos_human_signoff_token"
export const DCOS_HUMAN_SIGNOFF_HEADER = "x-dcos-human-signoff-token"

export type DcosOperatorAccessResult =
  | { ok: true; source: "header" | "cookie" }
  | { ok: false; status: 401 | 403 | 503; error: string }

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

export function constantTimeEqual(left: string, right: string): boolean {
  return timingSafeEqual(sha256(left), sha256(right))
}

/** Server Component 页面只能从 Cookie 获得浏览器操作员身份。 */
export function hasDcosOperatorCookie(cookieToken: string | undefined): boolean {
  const expected = process.env.DCOS_WRITE_TOKEN
  return Boolean(expected && cookieToken !== undefined && constantTimeEqual(cookieToken, expected))
}

function isLoopbackAddress(address: string | null | undefined): boolean {
  if (!address) return false
  const normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, "")
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "::ffff:127.0.0.1"
}

function isLoopbackOnlyServerBind(): boolean {
  const bindHost = (process.env.HOSTNAME ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "")
  return bindHost === "127.0.0.1" || bindHost === "::1" || bindHost === "localhost"
}

const LOOPBACK_HOST_PATTERN = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/

/**
 * 本机回环直连只读判定（防伪造 Host、防伪造转发链）：
 * 1. 硬代理标记（forwarded / via / cf-connecting-ip / true-client-ip / x-client-ip）与非回环 x-real-ip 一律拒绝；
 * 2. Host 必须为回环主机名；
 * 3. 有已验证的 socket remoteAddress 时以它为准；
 * 4. 无 remoteAddress 时要求服务显式仅绑定回环，且 x-forwarded-* 链必须整条回环并与 Host 一致。
 *
 * DCOS-P1-SEC-3b：Next 16 的 dev/生产服务器会对每个请求自动注入 x-forwarded-for/host/proto
 * （实测基线请求即带 127.0.0.1 / 127.0.0.1:3000 / http），因此「存在 x-forwarded-* 即拒绝」
 * 会让本机直连永远被判为远程。改为逐跳校验：链路里出现任何非回环跳点、或转发 Host 既非回环
 * 也不等于 Host、或 proto 非 http(s)，仍然拒绝——Cloudflare Tunnel / nginx 把真实公网 IP 写进
 * XFF 的情形照旧被挡；而仅在「服务已绑定回环（外部不可达）」时才走到这一步。
 */
export function isDirectLoopbackReadHeader(
  headerReader: { get(name: string): string | null },
  options?: { remoteAddress?: string | null },
): boolean {
  if (
    headerReader.get("forwarded") ||
    headerReader.get("via") ||
    headerReader.get("cf-connecting-ip") ||
    headerReader.get("true-client-ip") ||
    headerReader.get("x-client-ip")
  ) {
    return false
  }

  const realIp = headerReader.get("x-real-ip")
  if (realIp !== null && !isLoopbackAddress(realIp)) {
    return false
  }

  const host = (headerReader.get("host") ?? "").trim().toLowerCase()
  if (!LOOPBACK_HOST_PATTERN.test(host)) {
    return false
  }

  if (options?.remoteAddress !== undefined) {
    return isLoopbackAddress(options.remoteAddress)
  }

  if (!isLoopbackOnlyServerBind()) {
    return false
  }

  const forwardedFor = headerReader.get("x-forwarded-for")
  if (forwardedFor !== null) {
    const hops = forwardedFor.split(",").map((hop) => hop.trim()).filter(Boolean)
    if (hops.length === 0 || !hops.every((hop) => isLoopbackAddress(hop))) {
      return false
    }
  }

  const forwardedHost = headerReader.get("x-forwarded-host")
  if (forwardedHost !== null) {
    const normalizedForwardedHost = forwardedHost.trim().toLowerCase()
    if (normalizedForwardedHost !== host && !LOOPBACK_HOST_PATTERN.test(normalizedForwardedHost)) {
      return false
    }
  }

  const forwardedProto = headerReader.get("x-forwarded-proto")
  if (forwardedProto !== null && !/^https?$/i.test(forwardedProto.trim())) {
    return false
  }

  return true
}

/**
 * Cookie 同源校验（仅作 CSRF 纵深，不作身份证明）。
 *
 * DCOS-AUTH-XFF-HARDENING-1：移除 sec-fetch-site 快捷路径——该头可伪造；
 * 只保留 Origin 头与 nextUrl.origin 的精确比较。即便 Origin 缺失/伪造，
 * cookie 值本身仍须等于 DCOS_WRITE_TOKEN（显式凭据），不会放行未认证请求。
 */
function isSameOriginCookieRequest(request: NextRequest): boolean {
  // NextURL normalizes 127.0.0.1 to localhost, while browsers send the raw
  // Host/Origin. Match that exact pair only for HTTP loopback development.
  const host = request.headers.get("host") || ""
  if (process.env.NODE_ENV === "development" && request.nextUrl.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(request.nextUrl.hostname) &&
      /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host) &&
      request.headers.get("origin") === `http://${host}`) return true
  return request.headers.get("origin") === request.nextUrl.origin
}

export function checkDcosOperatorAccess(request: NextRequest): DcosOperatorAccessResult {
  const expected = process.env.DCOS_WRITE_TOKEN
  if (!expected) return { ok: false, status: 503, error: "操作员鉴权密钥未配置。" }

  const headerToken = request.headers.get("x-dcos-token")
  if (headerToken !== null && constantTimeEqual(headerToken, expected)) {
    return { ok: true, source: "header" }
  }

  const cookieToken = request.cookies.get(DCOS_OPERATOR_COOKIE_NAME)?.value
  if (cookieToken !== undefined && constantTimeEqual(cookieToken, expected)) {
    if (!isSameOriginCookieRequest(request)) {
      return { ok: false, status: 403, error: "操作员 Cookie 只允许同源请求。" }
    }
    return { ok: true, source: "cookie" }
  }

  return { ok: false, status: 401, error: "未通过操作员鉴权。" }
}

export type DcosHumanSignoffAccessResult =
  | { ok: true; source: "header" | "cookie" }
  | { ok: false; status: 403; code: string; error: string }

/**
 * 专用人类终审凭据校验（与通用 Agent 写令牌 DCOS_WRITE_TOKEN / DCOS_API_KEY 物理隔离）：
 * - 必须配置独立的 DCOS_HUMAN_SIGNOFF_TOKEN，且严禁与 DCOS_WRITE_TOKEN / DCOS_API_KEY 相同；
 * - 未配置、配置未隔离、缺失凭据、或仅携带通用 DCOS_WRITE_TOKEN 调用时，一律返回 403。
 */
export function checkDcosHumanSignoffAccess(request: NextRequest): DcosHumanSignoffAccessResult {
  const humanSecret = process.env.DCOS_HUMAN_SIGNOFF_TOKEN?.trim()
  if (!humanSecret) {
    return {
      ok: false,
      status: 403,
      code: "HUMAN_SIGNOFF_NOT_CONFIGURED",
      error: "专用人类终审凭据未配置（需设置独立的 DCOS_HUMAN_SIGNOFF_TOKEN）。",
    }
  }

  const writeToken = process.env.DCOS_WRITE_TOKEN?.trim()
  const apiKey = process.env.DCOS_API_KEY?.trim()
  if (
    (writeToken && constantTimeEqual(humanSecret, writeToken)) ||
    (apiKey && constantTimeEqual(humanSecret, apiKey))
  ) {
    return {
      ok: false,
      status: 403,
      code: "HUMAN_SIGNOFF_NOT_ISOLATED",
      error: "专用人类终审凭据必须与 DCOS_WRITE_TOKEN / DCOS_API_KEY 物理隔离。",
    }
  }

  const headerToken = request.headers.get(DCOS_HUMAN_SIGNOFF_HEADER)
  if (headerToken !== null && constantTimeEqual(headerToken, humanSecret)) {
    return { ok: true, source: "header" }
  }

  const cookieToken = request.cookies.get(DCOS_HUMAN_SIGNOFF_COOKIE_NAME)?.value
  if (cookieToken !== undefined && constantTimeEqual(cookieToken, humanSecret)) {
    if (!isSameOriginCookieRequest(request)) {
      return {
        ok: false,
        status: 403,
        code: "HUMAN_SIGNOFF_CROSS_ORIGIN",
        error: "人类终审 Cookie 只允许同源请求。",
      }
    }
    return { ok: true, source: "cookie" }
  }

  return {
    ok: false,
    status: 403,
    code: "HUMAN_SIGNOFF_FORBIDDEN",
    error: "终审结案仅允许专用人类终审凭据，拒绝通用写令牌或未授权调用。",
  }
}
