import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { describe, expect, it } from "vitest"

// DCOS-AUTH-UI-WRITE-VERIFY-1:只读 consistency check.
// 扫描 app/api/**/route.ts 的 mutating export(POST/PUT/PATCH/DELETE),
// 断言每个端点都有显式服务端认证(middleware 不是唯一防线)。

const API_ROOT = join(process.cwd(), "app", "api")

// 显式认证标记:route 文件内出现任一即视为 handler-level auth(与 middleware 无关)。
const EXPLICIT_AUTH_MARKERS = [
  "checkDcosWriteAccess",
  "checkDcosOperatorAccess",
  "checkDcosHumanSignoffAccess",
  "requireConfiguredApiKey",
  "checkPublishWriteAccess",
  "checkReviewerAccess",
  "verifyCallbackSignature",
  "constantTimeEqual",
]

// 已知自带独立认证的端点(自身即 credential 校验,不依赖 middleware):
// - remote-auth:body token === DCOS_WRITE_TOKEN 才签发 cookie
// - publish/reviewer-auth:body token === DCOS_PUBLISH_REVIEW_TOKEN 才签发 reviewer session
// - harness/callback:HMAC-SHA256 capability(execution-scoped secret)在 processor 内验证
const SELF_AUTH_ROUTES = [
  "app/api/remote-auth/route.ts",
  "app/api/publish/reviewer-auth/route.ts",
  "app/api/harness/callback/route.ts",
]

function walk(dir: string, acc: string[]): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, acc)
    else if (entry === "route.ts") acc.push(p)
  }
  return acc
}

function isMutatingRoute(content: string): boolean {
  // 直接导出:export async function POST / export const POST =
  // 解构导出:export const { GET, POST } = createXxxHandler()
  return /export\s+(async\s+)?function\s+(POST|PUT|PATCH|DELETE)\b/.test(content)
    || /export\s+const\s+(POST|PUT|PATCH|DELETE)\s*=/.test(content)
    || /export\s+const\s+\{[^}]*\b(POST|PUT|PATCH|DELETE)\b[^}]*\}\s*=/.test(content)
}

function authSurface(routePath: string, routeContent: string): string {
  // Next 16 route modules may only export route-contract symbols. Testable
  // handlers therefore live in a sibling handler.ts and are imported by the
  // route. Keep the scan tied to the delegated implementation instead of
  // accepting a marker-only comment in route.ts.
  if (!/from\s+["']\.\/handler["']/.test(routeContent)) return routeContent
  return routeContent + "\n" + readFileSync(join(dirname(routePath), "handler.ts"), "utf8")
}

describe("DCOS-AUTH-UI-WRITE-VERIFY-1 mutating route consistency", () => {
  it("每个 mutating endpoint 都有显式服务端认证(0 个无认证写端点)", () => {
    const routes = walk(API_ROOT, []).map((p) => relative(process.cwd(), p).split(sep).join("/")).sort()
    const mutating: Array<{ route: string; marker: string | null; selfAuth: boolean }> = []
    for (const route of routes) {
      const routePath = join(process.cwd(), ...route.split("/"))
      const content = readFileSync(routePath, "utf8")
      if (!isMutatingRoute(content)) continue
      const securitySurface = authSurface(routePath, content)
      const marker = EXPLICIT_AUTH_MARKERS.find((m) => securitySurface.includes(m)) ?? null
      const selfAuth = SELF_AUTH_ROUTES.includes(route)
      mutating.push({ route, marker, selfAuth })
    }
    const unauthenticated = mutating.filter((m) => m.marker === null && !m.selfAuth)
    expect(unauthenticated).toEqual([])
    // 全部必须有:显式认证标记,或已知自带认证端点
    for (const m of mutating) {
      expect(m.marker !== null || m.selfAuth, m.route + " 缺少显式服务端认证").toBe(true)
    }
    // 上一轮 21 个 mutating endpoints;本轮数量变化需解释(见报告:review-* 子路由属既有 review 链)
    console.log("[scan] mutating route count=" + mutating.length)
    for (const m of mutating) console.log("[scan] " + m.route + " marker=" + (m.marker ?? "self-auth"))
  })
})