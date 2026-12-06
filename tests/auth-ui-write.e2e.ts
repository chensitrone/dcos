import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test, expect, type Page, type APIRequestContext } from "@playwright/test"
import { E2E_WRITE_TOKEN, E2E_API_KEY, E2E_BASE_URL } from "../playwright.config"

// DCOS-AUTH-UI-WRITE-VERIFY-1
// 只记录结构化证据(request url/method/status/auth path/cookie present boolean/Origin/business marker),
// 绝不记录 cookie/token/Authorization 值。

const BOARD_PATH = join(process.cwd(), "data", "court_board.json")
const COMMENT_URL = "/api/court-board/comment"
const REMOTE_AUTH_URL = "/api/remote-auth"

function boardTaskId(): string {
  const board = JSON.parse(readFileSync(BOARD_PATH, "utf8")) as Array<{ id: string }>
  if (!Array.isArray(board) || board.length === 0) throw new Error("board 为空")
  return board[0].id
}

type WriteEvidence = {
  url: string
  method: string
  status: number
  cookieSent: boolean
  origin: string | null
  businessMarker: string | null
}

/** 真实 UI 写动作:在首个评论表单输入并点击「提交评论」,等待该 POST 的网络响应。 */
async function realUiComment(page: Page, body: string): Promise<WriteEvidence> {
  const responsePromise = page.waitForResponse((r) => r.url().endsWith(COMMENT_URL) && r.request().method() === "POST", { timeout: 20_000 })
  // 等 hydration 稳定(页面存在服务端/客户端文本不一致告警,re-render 期间 fill 会被重置)
  await page.waitForLoadState("networkidle").catch(() => {})
  await page.waitForTimeout(1200)
  // 每个任务卡片一个 CommentForm:通过 textarea 的最近 class=border-t 祖先定位所属表单容器,避免跨卡片误选
  const textarea = page.locator("textarea[placeholder*='评论正文']").first()
  const form = textarea.locator("xpath=ancestor::div[contains(@class,'border-t')][1]")
  await textarea.fill(body)
  // fill 后确认 React 受控值已接受,再点按钮(按钮 disabled 依赖 body.trim())
  await expect(textarea).toHaveValue(body)
  const button = form.getByRole("button", { name: /提交评论/ })
  await expect(button).toBeEnabled({ timeout: 10_000 })
  await button.click()
  const response = await responsePromise
  const headers = await response.request().allHeaders()
  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null
  const businessMarker = json && json.dryRun === true ? "dryRun" : json && json.error ? "business-error" : "none"
  return {
    url: response.url(),
    method: "POST",
    status: response.status(),
    cookieSent: Boolean(headers.cookie),
    origin: headers.origin ?? null,
    businessMarker,
  }
}

/** API 层写请求 fixture:显式控制 cookie/Origin/spoof 头。 */
async function writeViaApi(context: APIRequestContext, options: {
  cookieValue?: string
  origin?: string
  xff?: string
  secFetchSite?: string
  host?: string
  tokenHeader?: string
  apiKeyHeader?: string
}): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (options.cookieValue) headers.cookie = "dcos_write_token=" + options.cookieValue
  if (options.origin) headers.origin = options.origin
  if (options.xff) headers["x-forwarded-for"] = options.xff
  if (options.secFetchSite) headers["sec-fetch-site"] = options.secFetchSite
  if (options.host) headers.host = options.host
  if (options.tokenHeader) headers["x-dcos-token"] = options.tokenHeader
  if (options.apiKeyHeader) headers["x-dcos-api-key"] = options.apiKeyHeader
  const response = await context.post(COMMENT_URL, {
    headers,
    data: { taskId: boardTaskId(), role: "中书令", type: "汇报", body: "DCOS-AUTH-UI-WRITE-VERIFY-1 api evidence" },
  })
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  return { status: response.status(), body }
}

const SECRET_MARKERS = ["PROVIDER-PRIVATE-TRACE-001", "PROVIDER-SECRET-DO-NOT-PERSIST"]
test.describe("DCOS-AUTH-UI-WRITE-VERIFY-1 browser write path", () => {
  test.describe.configure({ mode: "serial" })

  test("Browser A:未认证浏览器无法读取议事厅或使用评论表单", async ({ page, request }) => {
    await page.goto("/court-board")
    await expect(page.getByText("完成本机操作员登录")).toBeVisible()
    await expect(page.locator("textarea[placeholder*='评论正文']")).toHaveCount(0)
    const read = await request.get("/api/court-board")
    expect(read.status()).toBe(401)
    const write = await writeViaApi(request, {})
    expect(write.status).toBe(401)
    console.log("[evidence] Browser A unauth read/write denied")
  })

  test("Browser B:remote-auth → Set-Cookie → 浏览器保存 → 真实 UI 写到达 handler", async ({ page, context }) => {
    // 1) 打开远程授权页,真实提交 token 表单
    await page.goto("/remote-access")
    await page.getByLabel("写入令牌").fill(E2E_WRITE_TOKEN)
    const authResponse = page.waitForResponse((r) => r.url().endsWith(REMOTE_AUTH_URL) && r.request().method() === "POST")
    await page.getByRole("button", { name: "授权" }).click()
    const authRes = await authResponse
    expect(authRes.status()).toBe(200)
    await page.getByRole("status").waitFor({ timeout: 10_000 })
    // 2) 浏览器 Cookie Jar 中真实出现 dcos_write_token(证明 Set-Cookie 被保存)
    const cookies = await context.cookies()
    const tokenCookie = cookies.find((c) => c.name === "dcos_write_token")
    expect(tokenCookie).toBeDefined()
    if (!tokenCookie) return
    // 3) 真实 UI 写动作:同源评论提交,应 auth pass + 业务闸门(dryRun)
    await page.goto("/court-board")
    await page.waitForSelector("text=/议事厅|任务/", { timeout: 15_000 }).catch(() => {})
    const evidence = await realUiComment(page, "AUTH-UI-WRITE-VERIFY authenticated probe")
    console.log("[evidence] Browser B comment status=" + evidence.status + " cookieSent=" + evidence.cookieSent + " origin=" + evidence.origin + " marker=" + evidence.businessMarker)
    expect(evidence.status).toBe(200)
    expect(evidence.cookieSent).toBe(true)
    expect(evidence.origin).toBe(E2E_BASE_URL)
    expect(evidence.businessMarker).toBe("dryRun")
    console.log("[evidence] Browser B auth write status=" + evidence.status + " origin=" + evidence.origin + " businessMarker=" + evidence.businessMarker)
  })

  test("Browser C:页面 reload 后 cookie 认证仍有效,同源写仍到达 handler", async ({ page, context }) => {
    // 复用上一测试的 context 不行(serial 模式仍各自新 context),此处在本测试内重新登录
    await page.goto("/remote-access")
    await page.getByLabel("写入令牌").fill(E2E_WRITE_TOKEN)
    const authResponse = page.waitForResponse((r) => r.url().endsWith(REMOTE_AUTH_URL) && r.request().method() === "POST")
    await page.getByRole("button", { name: "授权" }).click()
    await authResponse
    await page.getByRole("status").waitFor({ timeout: 10_000 })
    // reload 后写
    await page.goto("/court-board")
    await page.waitForSelector("text=/议事厅|任务/", { timeout: 15_000 }).catch(() => {})
    await page.reload()
    await page.waitForSelector("text=/议事厅|任务/", { timeout: 15_000 }).catch(() => {})
    const evidence = await realUiComment(page, "AUTH-UI-WRITE-VERIFY reload probe")
    expect(evidence.status).toBe(200)
    expect(evidence.cookieSent).toBe(true)
    expect(evidence.businessMarker).toBe("dryRun")
    const cookies = await context.cookies()
    expect(cookies.some((c) => c.name === "dcos_write_token")).toBe(true)
    console.log("[evidence] Browser C reload auth status=" + evidence.status)
  })

  test("Browser D:新标签页(same context)同源写继续授权", async ({ browser }) => {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto("/remote-access")
    await page.getByLabel("写入令牌").fill(E2E_WRITE_TOKEN)
    const authResponse = page.waitForResponse((r) => r.url().endsWith(REMOTE_AUTH_URL) && r.request().method() === "POST")
    await page.getByRole("button", { name: "授权" }).click()
    await authResponse
    await page.getByRole("status").waitFor({ timeout: 10_000 })
    const page2 = await context.newPage()
    await page2.goto("/court-board")
    await page2.waitForSelector("text=/议事厅|任务/", { timeout: 15_000 }).catch(() => {})
    const evidence = await realUiComment(page2, "AUTH-UI-WRITE-VERIFY new-tab probe")
    expect(evidence.status).toBe(200)
    expect(evidence.cookieSent).toBe(true)
    expect(evidence.businessMarker).toBe("dryRun")
    console.log("[evidence] Browser D new tab auth status=" + evidence.status)
    await context.close()
  })

  test("Cookie 契约:HttpOnly / SameSite=Strict / Secure / Path=/ / Max-Age 30d,值不落日志", async ({ request }) => {
    // 通过 APIRequestContext 走真实 remote-auth 拿 Set-Cookie 头(与浏览器同服务)
    const api = request
    const response = await api.post(REMOTE_AUTH_URL, { data: { token: E2E_WRITE_TOKEN } })
    expect(response.status()).toBe(200)
    const setCookie = response.headers()["set-cookie"]
    expect(setCookie).toBeTruthy()
    if (!setCookie) return
    expect(setCookie).toContain("dcos_write_token=")
    expect(setCookie).toContain("HttpOnly")
    expect(setCookie.toLowerCase()).toContain("samesite=strict")
    expect(setCookie).toContain("Path=/")
    expect(setCookie).toContain("Max-Age=2592000")
    expect(setCookie.toLowerCase()).toContain("secure")
    // 值不落日志:打印的是属性,不是值
    console.log("[evidence] cookie attrs HttpOnly=true SameSite=Strict Secure=true Path=/ Max-Age=2592000")
    await api.dispose()
  })

  test("远程授权端点自身:无 credential / spoof XFF / spoof Sec-Fetch-Site → 不签发 cookie", async ({ request }) => {
    const cases: Array<{ name: string; headers: Record<string, string>; data: unknown }> = [
      { name: "no-credential", headers: {}, data: {} },
      { name: "spoof-xff", headers: { "x-forwarded-for": "127.0.0.1" }, data: {} },
      { name: "spoof-sfs", headers: { "sec-fetch-site": "same-origin" }, data: {} },
      { name: "spoof-host", headers: { host: "localhost" }, data: {} },
      { name: "wrong-token", headers: {}, data: { token: "definitely-wrong" } },
    ]
    for (const c of cases) {
      const response = await request.post(REMOTE_AUTH_URL, { headers: c.headers, data: c.data })
      expect(response.status()).toBe(401)
      const setCookie = response.headers()["set-cookie"]
      expect(setCookie).toBeUndefined()
      console.log("[evidence] remote-auth " + c.name + " status=401 no cookie")
    }
  })

  test("API 攻击矩阵:伪造头无 credential 全部拒绝;合法 cookie/token/API key 放行;foreign Origin 拒绝", async ({ request }) => {
    const api = request
    // 伪造头 + 无 credential → reject
    for (const c of [
      { name: "xff-127", opts: { xff: "127.0.0.1" } },
      { name: "xff-ipv6", opts: { xff: "::1" } },
      { name: "sfs-same-origin", opts: { secFetchSite: "same-origin" } },
      { name: "host-localhost", opts: { host: "localhost" } },
      { name: "host-127", opts: { host: "127.0.0.1" } },
      { name: "good-origin-no-cred", opts: { origin: E2E_BASE_URL } },
    ] as Array<{ name: string; opts: Parameters<typeof writeViaApi>[1] }>) {
      const r = await writeViaApi(api, c.opts)
      expect(r.status, c.name).toBeGreaterThanOrEqual(401)
      expect(r.status, c.name).toBeLessThanOrEqual(403)
      console.log("[evidence] attack " + c.name + " status=" + r.status)
    }
    // 合法 cookie + foreign Origin → reject(cookie 有效但请求上下文非法)。
    // 当前契约:DCOS_API_KEY 已配置但请求未带时,checkDcosWriteAccess 返回 API-key 401(优先精确错误语义),
    // 而非 operator 403;两种都是 handler 前拒绝,spec §88 允许 401/403。
    const foreignOrigin = await writeViaApi(api, { cookieValue: E2E_WRITE_TOKEN, origin: "https://evil.example" })
    expect(foreignOrigin.status).toBeGreaterThanOrEqual(401)
    expect(foreignOrigin.status).toBeLessThanOrEqual(403)
    console.log("[evidence] attack valid-cookie-foreign-origin status=" + foreignOrigin.status)
    // 合法 cookie + 同源 → auth pass(dryRun)
    const cookieOk = await writeViaApi(api, { cookieValue: E2E_WRITE_TOKEN, origin: E2E_BASE_URL })
    expect(cookieOk.status).toBe(200)
    expect((cookieOk.body as Record<string, unknown> | null)?.dryRun).toBe(true)
    console.log("[evidence] valid cookie+origin status=" + cookieOk.status)
    // 显式 token header → auth pass
    const tokenOk = await writeViaApi(api, { tokenHeader: E2E_WRITE_TOKEN })
    expect(tokenOk.status).toBe(200)
    expect((tokenOk.body as Record<string, unknown> | null)?.dryRun).toBe(true)
    console.log("[evidence] explicit token header status=" + tokenOk.status)
    // API key header → auth pass(需 DCOS_API_KEY 已配置)
    const keyOk = await writeViaApi(api, { apiKeyHeader: E2E_API_KEY })
    expect(keyOk.status).toBe(200)
    expect((keyOk.body as Record<string, unknown> | null)?.dryRun).toBe(true)
    console.log("[evidence] API key header status=" + keyOk.status)
    await api.dispose()
  })

  test("Business gate 可区分:auth pass 后得到 dryRun(非 401/403),Board 文件无 diff", async ({ request }) => {
    const api = request
    const r = await writeViaApi(api, { tokenHeader: E2E_WRITE_TOKEN })
    expect(r.status).toBe(200)
    expect((r.body as Record<string, unknown> | null)?.dryRun).toBe(true)
    expect((r.body as Record<string, unknown> | null)?.wroteCourtBoard).toBe(false)
    console.log("[evidence] business gate dryRun=true wroteCourtBoard=false (auth PASS, no board mutation)")
    await api.dispose()
  })

  test("Secret safety:测试输出不含 token/cookie 值;marker 零出现", async ({ request }) => {
    const api = request
    const r = await writeViaApi(api, { tokenHeader: E2E_WRITE_TOKEN })
    expect(r.status).toBe(200)
    const body = JSON.stringify(r.body ?? {})
    expect(body).not.toContain(E2E_WRITE_TOKEN)
    expect(body).not.toContain(E2E_API_KEY)
    for (const m of SECRET_MARKERS) expect(body).not.toContain(m)
    await api.dispose()
  })
})
