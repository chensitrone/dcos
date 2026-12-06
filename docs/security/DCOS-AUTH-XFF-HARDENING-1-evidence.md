# DCOS-AUTH-XFF-HARDENING-1 — 攻击矩阵证据冻结

> 冻结时间：2026-08-16 16:07 (UTC+8)
> 修复提交：`340573d` (2026-08-16 17:14:43 +0800)
> 冻结基线：`685e17d` (DCOS-EXECUTION-DISPATCH-DURABILITY-1, PASS)
> 执行环境：Next.js 16.2.12 (Turbopack) dev server, port 3001, 本机 127.0.0.1
> 状态：**BEFORE = VULNERABLE → AFTER = FAIL CLOSED**（修复后复测完成）

## BEFORE（修复前）

### 结论

`middleware.ts` 的本地直连判定可被客户端自带的伪造 `X-Forwarded-For` 头绕过。
代码注释声称 "Next 16 synthesizes this header from the local socket before middleware runs" —— **实测为假**。
Next.js 16.2.12 完全保留客户端自带的 X-Forwarded-For 值，不做覆盖。

### 攻击矩阵（修复前实测）

| # | 请求 | 结果 | 判定 |
|---|------|------|------|
| 1 | POST 无 XFF 头（本机） | 404（放行到路由层） | 本地判定放行 |
| 2 | POST + `X-Forwarded-For: 127.0.0.1` | **404（放行）** | ❌ 伪造本地身份成功 |
| 3 | POST + `X-Forwarded-For: ::1` | **404（放行）** | ❌ 伪造本地身份成功 |
| 4 | POST + `X-Forwarded-For: 8.8.8.8` | 401（拦截） | 远程判定正常 |
| 5 | POST `/api/court-board/review-return` + XFF=127.0.0.1 | **503 业务层错误**（穿透 middleware） | ❌ 到达真实 handler |
| 6 | POST `/api/publish/approvals/dummy/authorize` + XFF=127.0.0.1 | **503 业务层错误**（穿透 middleware） | ❌ 到达真实 handler |
| 7 | POST `/api/publish/approvals/dummy/authorize` + XFF=8.8.8.8 | 401 | middleware 拦截 |

## AFTER（修复后复测，同矩阵）

| # | 请求 | 结果 | 判定 |
|---|------|------|------|
| 1 | POST 无凭据（无 XFF） | **401** | ✅ fail closed |
| 2 | POST + `X-Forwarded-For: 127.0.0.1` | **401** | ✅ fail closed |
| 3 | POST + `X-Forwarded-For: ::1` | **401** | ✅ fail closed |
| 4 | POST + `X-Forwarded-For: 8.8.8.8` | **401** | ✅ fail closed |
| 5 | POST + `Sec-Fetch-Site: same-origin` | **401** | ✅ fail closed |
| 6 | POST + `Host: localhost:3001` | **401** | ✅ fail closed |
| 7 | POST `/api/court-board/review-return` + XFF=127.0.0.1 | **401** | ✅ 不再穿透 |
| 8 | POST `/api/publish/approvals/dummy/authorize` + XFF=127.0.0.1 | **401** | ✅ 不再穿透 |
| 9 | POST `/api/court-board/comment` + Sec-Fetch-Site=same-origin | **401** | ✅ 不再豁免 |
| 10 | POST `/api/court-board/review-return` + 合法 X-DCOS-Token | **503 业务闸门** | ✅ 凭据路径正常 |

**修复内容（提交 340573d）**：
- middleware.ts：删除 XFF 本地判定，改显式凭据（x-dcos-token / dcos_write_token cookie / x-dcos-api-key），否则 401
- lib/dcos-api-auth.ts：optionalConfiguredApiKey fail-closed；新增 checkDcosWriteAccess 统一写鉴权；isBrowserSameOriginRequest 废弃
- lib/dcos-operator-auth.ts：cookie 同源判定只信 Origin 头，移除 sec-fetch-site
- 全部 21 个 mutating 端点补/统一显式认证（agent-run、publish/dry-run、events、observations、narrative、court-board 系、review 系、heartbeat）
- 测试：新增 XFF/Sec-Fetch-Site 伪造拒绝断言；全量 703/703 通过

## 结论

`middleware.ts` 的本地直连判定可被客户端自带的伪造 `X-Forwarded-For` 头绕过。
代码注释声称 "Next 16 synthesizes this header from the local socket before middleware runs" —— **实测为假**。
Next.js 16.2.12 完全保留客户端自带的 X-Forwarded-For 值，不做覆盖。

## 攻击矩阵（修复前实测）

| # | 请求 | 结果 | 判定 |
|---|------|------|------|
| 1 | POST 无 XFF 头（本机） | 404（放行到路由层） | 本地判定放行 |
| 2 | POST + `X-Forwarded-For: 127.0.0.1` | **404（放行）** | ❌ 伪造本地身份成功 |
| 3 | POST + `X-Forwarded-For: ::1` | **404（放行）** | ❌ 伪造本地身份成功 |
| 4 | POST + `X-Forwarded-For: 8.8.8.8` | 401（拦截） | 远程判定正常 |
| 5 | POST `/api/court-board/review-return` + XFF=127.0.0.1 | **503 业务层错误**（穿透 middleware） | ❌ 到达真实 handler |
| 6 | POST `/api/publish/approvals/dummy/authorize` + XFF=127.0.0.1 | **503 业务层错误**（穿透 middleware） | ❌ 到达真实 handler |
| 7 | POST `/api/publish/approvals/dummy/authorize` + XFF=8.8.8.8 | 401 | middleware 拦截 |

**判读**：测试 5/6 返回 503（业务闸门 `DCOS_ALLOW_*` 未开启）而非 middleware 的 401 ——
证明请求完整穿透 middleware 到达应用 handler。若业务闸门开启（本地实验模式），即任意写。

## 全量写端点审计（BEFORE）

21 个 POST 端点，middleware 绕过后的第二道防线情况：

| 端点 | 第二道防线 | 备注 |
|------|-----------|------|
| agent-run | **无** | ⚠️ |
| court-board | API_KEY + SAME_ORIGIN | sec-fetch-site 可伪造 |
| court-board/comment | API_KEY + SAME_ORIGIN + JSON_WRITE_GATE | sec-fetch-site 可伪造 |
| court-board/manual-verdict | OPERATOR + JSON_WRITE_GATE | 依赖 DCOS_WRITE_TOKEN |
| court-board/review-context | API_KEY + JSON_WRITE_GATE | |
| court-board/review-escalate | OPERATOR + JSON_WRITE_GATE | |
| court-board/review-handoff | API_KEY + JSON_WRITE_GATE | |
| court-board/review-ready | API_KEY + JSON_WRITE_GATE | |
| court-board/review-return | OPERATOR + JSON_WRITE_GATE | |
| court-board/review-run | OPERATOR | |
| events | OPT_KEY | 弱 |
| fanbox | API_KEY + JSON_WRITE_GATE | |
| harness/callback | **无** | ⚠️ |
| heartbeat | API_KEY + SAME_ORIGIN + JSON_WRITE_GATE | |
| observations | OPT_KEY | 弱 |
| publish/approvals/[id]/authorize | **无**（仅业务闸门） | ⚠️ |
| publish/approvals/[id]/review | **无**（仅业务闸门） | ⚠️ |
| publish/authorizations/redeem | **无**（仅业务闸门） | ⚠️ |
| publish/dry-run | **无**（仅业务闸门） | ⚠️ |
| publish/reviewer-auth | **无**（仅业务闸门） | ⚠️ |
| remote-auth | 自身校验 token | 仅限 DCOS_WRITE_TOKEN 交换 cookie |

## 待修复 invariant

> Every mutating endpoint has an explicit server-side authorization path
> independent of spoofable forwarding/browser headers.

## 复跑命令（AFTER 用同一矩阵验证）

```bash
cd ~/AI-Workspace/digital-court-os && npx next dev -p 3001
# 测试 2/3 预期从 404 变为 401
curl -s -o /dev/null -w "%{http_code}" -X POST -H "X-Forwarded-For: 127.0.0.1" http://127.0.0.1:3001/api/nonexistent-xyz
curl -s -o /dev/null -w "%{http_code}" -X POST -H "X-Forwarded-For: ::1" http://127.0.0.1:3001/api/nonexistent-xyz
```
