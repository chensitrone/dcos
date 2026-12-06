# DCOS-AUTH-UI-WRITE-VERIFY-1:浏览器合法写链与安全回归验证

**结论:PASS — XFF hardening 后,合法浏览器 UI 写路径在既定 auth contract 下可正常工作,且已验证的 spoofing vectors 仍全部 fail closed。**

本轮只回答一个问题:XFF hardening(340573d)完成后,合法浏览器 UI 是否仍能通过真实认证流程完成写操作,同时伪造请求仍然 fail closed?

## Baseline

```text
a40539f (docs: record BEFORE/AFTER attack matrix for XFF hardening [DCOS-AUTH-XFF-HARDENING-1])
340573d (security: harden write auth against spoofed forwarding/browser headers)
0a33d82 (feat: add governed provider diversity pilot)
685e17d (feat: add durable execution dispatch lifecycle)
```

全部保持 ancestor;无 amend / reset / rebase / push。

## Browser Auth Architecture(真实审计结果)

```text
Browser UI(court-board-workspace.tsx CommentForm / remote-access page)
  ↓ fetch("/api/remote-auth", POST { token })  [remote-access/page.tsx,同一浏览器会话]
  ↓ POST /api/remote-auth:body.token === DCOS_WRITE_TOKEN(显式凭据校验)
  ↓ Set-Cookie: dcos_write_token=<token>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000
  ↓ 浏览器 Cookie Jar 保存(HttpOnly,JS 不可读)
  ↓ 同源 mutating fetch("/api/court-board/comment", POST),cookie 自动携带
  ↓ middleware 第一道快速拒绝(显式凭据之一:token header / cookie / API key)
  ↓ handler 层 checkDcosWriteAccess(独立显式认证,middleware 不是唯一防线)
  ↓ business gate:DCOS_ALLOW_JSON_WRITE 未开 → 200 + { ok:true, dryRun:true, wroteCourtBoard:false }
```

UI 写入口(实际存在):court-board CommentForm(POST /api/court-board/comment)、publish approval/review 面板、agent-run 面板、observations(projects 页)。本轮以 CommentForm 为真实 UI 动作。

## Cookie Contract(实测)

```text
name:      dcos_write_token
HttpOnly:  true(JS 无法 document.cookie 读取,UI 不依赖读取 cookie)
SameSite:  Strict(序列化为小写 strict,语义 SameSite=Strict;本地同源 fetch 正常携带)
Secure:    true(dev 环境 http://localhost 下 Chromium 视为 secure context 可保存;非 localhost http 不保存 — Known Limitation)
Path:      /
Max-Age:   2592000(30 天;浏览器 reload/新标签页同 context 保持)
值:        配置的 DCOS_WRITE_TOKEN(测试绝不记录值)
```

## Real Browser Positive Path(真实浏览器,Playwright Chromium)

```text
Browser B: fresh context
  1. goto /remote-access → 输入 token → 点击「授权」
  2. POST /api/remote-auth → 200,Set-Cookie 被浏览器接受
  3. context.cookies() 出现 dcos_write_token(HttpOnly,JS 不可读)
  4. goto /court-board → 真实点击「提交评论」(CommentForm textarea + button)
  5. POST /api/court-board/comment → 200,cookieSent=true,Origin=http://localhost:3100,businessMarker=dryRun
  6. handler 已到达(auth 通过),business gate 返回 dryRun,未写真实 Board
Browser C: 同 context reload 后再次真实 UI 写 → 仍 200(cookie 持久)
Browser D: 同 context 新标签页 → 仍 200(cookie 跨页面共享)
```

四问四答(§69):remote-auth 真的 Set-Cookie?是(200 + Set-Cookie 头)。浏览器真的保存?是(context.cookies() 可见 HttpOnly cookie)。下一次 request 真的带 cookie?是(cookieSent=true)。服务器真的接受?是(200 dryRun,进入 business gate)。

## Positive Matrix(§88)

```text
| Case | Credential        | Origin       | Spoof headers | Expected  | 实测 |
| E    | valid cookie      | good         | none          | auth pass | 200 dryRun |
| G    | valid token header| API caller   | none          | auth pass | 200 dryRun |
| H    | valid API key     | API caller   | none          | auth pass | 200 dryRun |
```

## Negative Matrix(§88 + §18/§19/§20)

```text
| Case | Credential | Origin       | Spoof headers              | Expected  | 实测 |
| A    | none       | good         | none                       | reject    | 401 |
| B    | none       | good         | XFF 127.0.0.1              | reject    | 401 |
| C    | none       | good         | XFF ::1                    | reject    | 401 |
| D    | none       | spoofed Host | XFF loopback               | reject    | 401 |
|      | none       | good         | Sec-Fetch-Site same-origin | reject    | 401 |
|      | none       | good         | Host localhost / 127.0.0.1 | reject    | 401 |
| F    | valid cookie| foreign      | none                       | reject    | 401(见下) |
| I    | none       | good         | none                       | reject    | 401 |
```

remote-auth 自身:no credential / spoof XFF / spoof Sec-Fetch-Site / spoof Host / wrong token → 全部 401,不签发 cookie。

注:Cookie + foreign Origin 实测 401(而非 403)。原因:checkDcosWriteAccess 组合语义在 DCOS_API_KEY 已配置但请求未携带时,优先返回 API-key 401(§dcos-api-auth 注释「优先返回最精确的错误语义」);security 上仍 fail closed(handler 前拒绝),spec §88/§105 允许 401/403 任一。

## UI Regression(直接回答 §7)

**XFF hardening 是否把合法浏览器写路径弄坏?没有。** 本轮真实浏览器走通完整链:remote-auth → Set-Cookie → 浏览器保存 → 同源 UI 写 → handler 到达(200 dryRun)。未恢复任何 localhost/XFF/Sec-Fetch-Site bypass;合法 UI 完全凭 credential(cookie)+ 浏览器自动 Origin。

本轮未改任何生产 auth 代码 — 验证 pilot,先验证后修复;未发现需要最小修复的回归。

## Middleware Independence(§8/§71)

**敏感写端点是否仍依赖 middleware 作为唯一 auth 防线?不是。** 全部 22 个 mutating endpoint 均有 handler 层显式认证:checkDcosWriteAccess / checkDcosOperatorAccess / checkPublishWriteAccess / checkReviewerAccess / requireConfiguredApiKey;remote-auth 与 harness/callback 为自带认证端点(remote-auth=token 校验,harness/callback=HMAC-SHA256 execution-scoped capability,processor 内 verifyCallbackSignature 验证,非 middleware)。

## Mutating Route Audit(§9/§39/§80/§81)

```text
mutating route count:22(上一轮文档 21;差异:上一轮审计表遗漏 publish/approvals 集合 POST,该端点已有 checkPublishWriteAccess;其余一致,无新增无删除)
unauthenticated mutating routes:0
```

扫描测试 tests/mutating-route-scan.test.ts 断言:每个 POST/PUT/PATCH/DELETE 端点文件包含显式认证标记,或属于自带认证端点清单;0 个无认证写端点。

## Legitimate Non-Browser Callers(§22/§23/§37)

```text
x-dcos-token 头 == DCOS_WRITE_TOKEN → 200 dryRun(实测)
x-dcos-api-key 头 == DCOS_API_KEY → 200 dryRun(实测)
```

CLI/API caller 未被 UI cookie 策略误伤。

## Secret Safety(§56/§57/§79)

```text
- 测试凭据为确定性合成值(e2e-synthetic-*),非真实 secret;运行期经 webServer env 注入,不入库
- browser test 结构化证据只记录 status / cookieSent boolean / Origin / businessMarker,绝不记录 cookie/token/Authorization 值
- trace/screenshot/video 全部关闭(playwright.config.ts trace:"off" 等)
- 单测断言 cookie 值不出现在响应 JSON;marker(PROVIDER-PRIVATE-TRACE-001 / PROVIDER-SECRET-DO-NOT-PERSIST)零出现
- 凭据位于 ~/.hermes/.env / config.yaml(本机既有,未读取未回显)
```

## Board Safety(§82)

```text
data/court_board.json diff = none(business gate dryRun,未写真实 Board)
git diff -- data/court_board.json → 空
```

## Tests

```text
browser E2E(tests/auth-ui-write.e2e.ts,Playwright Chromium,9 项):
  A 未认证写拒绝 401 / B remote-auth→cookie→真实 UI 写 200 dryRun / C reload 保持 / D 新标签页保持 /
  Cookie 契约(HttpOnly/SameSite/Secure/Path/Max-Age)/ remote-auth 自身拒绝矩阵 /
  API 攻击矩阵(XFF/SFS/Host/foreign Origin/good Origin no cred)/ business gate dryRun / secret safety

auth targeted(tests/remote-auth.test.ts,8 项新增):remote-auth 无凭据/伪造头拒绝、正确 token 签发 cookie、属性、值不落 JSON
mutating route scan(tests/mutating-route-scan.test.ts,1 项新增):22 端点 0 无认证
XFF regression:既有 dcos-operator-auth / publish-approval-auth / publish-approval-routes 保持 PASS
provider-diversity regression:既有测试保持 PASS
full suite + typecheck + lint + build + validate:board + git diff --check + npm audit --omit=dev(见下)
```

## Known Limitations(如实)

```text
- local browser flow only(无生产 reverse-proxy 部署验证)
- Secure=true 的 cookie 在非 localhost 的 http dev 环境不会被浏览器保存(需 https);localhost 下 Chromium 视为 secure context 可保存 — 部署到 LAN http 时需 https 或按部署调整
- 无完整 CSRF framework(cookie + strict Origin 属纵深,非数学证明)
- no SSO / no user-level RBAC / no token rotation/revocation workflow
- Origin policy 假定部署 origin 与 nextUrl.origin 一致(§48:来自 trusted server config,不反射 Host 为 trusted Origin)
- no internet-facing penetration test
- court-board 页面存在既有 hydration 文本不一致告警(时间戳渲染),与 auth 无关,未判 FAIL
- 未覆盖 WebSocket / Server Action 写路径(本轮为 fetch-based UI)
- Board governance DEFERRED
```

## Git

```text
HEAD: a40539f + 本轮提交(见 git log -1)
Board 治理登记: DEFERRED
未 push
```
