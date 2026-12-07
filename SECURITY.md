# Security Policy

DCOS is a **local-first control plane**. It binds `127.0.0.1` by default, ships no hosted
service, and exists to constrain what AI coding agents are allowed to write. Because its
whole value proposition is *containment*, we take boundary reports seriously.

## Supported versions

| Version | Supported |
|---|---|
| `v0.2.1-alpha` (`v0.2.x` L2) | ✅ |
| `v0.1.0-alpha` (L1) | ✅ |

This is pre-1.0 software. Fixes land on `main`; there are no maintained backport branches yet.

## Isolation boundaries

These are the properties the project claims. A report showing any of them can be bypassed
is in scope.

### 1. Human sign-off is credential-isolated

Final approval of a high-risk write requires `DCOS_HUMAN_SIGNOFF_TOKEN`, and that token
**must differ** from `DCOS_WRITE_TOKEN` and `DCOS_API_KEY`. Reusing one is refused at
runtime, not merely documented — see `lib/dcos-operator-auth.ts`, which rejects a
sign-off credential whose value matches either general-purpose credential.

The intent: a general write credential cannot approve its own work. If you can reach a
`needs_human → done` transition, a bridge-hold release, or a `patchedArgs` modification
without a distinct sign-off credential, that is a vulnerability.

#### Dual-channel finalization boundary (`/api/court-board/finalize` vs `/api/collab/signoff`)

DCOS intentionally maintains **two strictly separated, non-interchangeable** controlled
finalization channels:

| Channel / 结案通道 | Required Credential & Gate / 凭据与闸门 | Applicable State & Precondition / 适用状态与前置条件 | Forbidden Cross-Use / 严禁混用规则 |
| :--- | :--- | :--- | :--- |
| **`POST /api/court-board/finalize`**（独立审核结案 / Durable Review Finalization） | Operator credential (`DCOS_WRITE_TOKEN`) + session-level `DCOS_ALLOW_JSON_WRITE=true` | `review_pending → done` **only** when backed by an independent persisted `ReviewVerdictRecord` (`verdictId`) with `decision === "approve"`, matching `currentEvidenceDigest === verdict.evidenceDigest`, and matching `verdict.ticketId === taskId`. | Missing verdict (`REVIEW_VERDICT_REQUIRED`), mismatched digest (`EVIDENCE_DIGEST_MISMATCH`), or non-`approve` (`reject`/`needs_human` → `REVIEW_NOT_APPROVE`) are hard-rejected. Cannot bypass human sign-off on `needs_human` items. |
| **`POST /api/collab/signoff`**（人类终审结案 / Isolated Human Sign-Off） | Dedicated `DCOS_HUMAN_SIGNOFF_TOKEN` (physically distinct from `DCOS_WRITE_TOKEN` & `DCOS_API_KEY`) | `needs_human → done` (or `return_in_progress`) after independent review `PASS` (`lastReview.verdict === "PASS"`). | Ordinary operator `DCOS_WRITE_TOKEN` and `DCOS_API_KEY` are always rejected with `403` (`HUMAN_SIGNOFF_FORBIDDEN` / `HUMAN_SIGNOFF_NOT_ISOLATED`), and public `POST /api/court-board` blocks `needs_human → done` (`400`). |

### 2. The bridge is the write boundary

`dcos-bridge` (`lib/mcp-bridge/`) evaluates every write. Read-only calls take a lock-free
read path (skipping file write locks and the Hold approval queue);
writes resolve to a policy decision of `allow` or `escalate (Hold)`. Anything else is a
**hard rejection** raised as `DcosBridgeError` *before* the underlying tool handler re-runs,
so a refused mutation cannot partially apply.

Bypassing the bridge to reach a store directly — e.g. a route that writes `data/*.json`
without going through the governance path — is in scope.

### 3. Drift is detected, not overwritten

Mutating calls carry `expectedResourceHash`. If the on-disk SHA-256 no longer matches, the
call fails with `409 RESOURCE_DRIFT_CONFLICT` instead of overwriting another agent's work.
Cross-process exclusion uses an atomic `wx` (`O_CREAT|O_EXCL`) lock — not an
`exists`-then-`write` check.

A path where a stale hash is accepted, or where two concurrent writers can both succeed,
is in scope.

### 4. Writes are dry-run unless explicitly enabled

JSON persistence is gated behind `DCOS_ALLOW_JSON_WRITE=true`. With the default
configuration an endpoint should report a preview, not write to disk.

An endpoint that persists without the gate is in scope.

### 5. Localhost is not automatically trusted

The server binds loopback, and forwarded-header handling is validated per hop rather than
by trusting `X-Forwarded-For` on its own. If you can make a request appear local when it
is not — including via forged forwarding headers — that is in scope.

### 6. Scoped agent identity & Bridge-level governance write protection (L2)

- **Non-downgradeable strict identity in production**: In `NODE_ENV=production` and on the
  official MCP stdio server entrypoint (`scripts/dcos-mcp-server.ts`), `dcos-bridge` requires
  HMAC-SHA256 signed `dcos_id_v1` tokens (`DCOS_IDENTITY_SIGNING_SECRET`) by default.
  Production mode **unconditionally forbids** `DCOS_ALLOW_INSECURE_LEGACY_IDENTITY=true`,
  `DCOS_REQUIRE_VERIFIED_IDENTITY=false`, and `DCOS_DEMO_MODE` / `.demo-data/` bypass flags
  (`IDENTITY_CONFIG_INVALID`); missing signing secrets fail closed with
  `IDENTITY_CONFIG_MISSING` before any disk write occurs. Legitimate `.demo-data/` sandboxes
  are permitted only in non-production Demo mode and cannot point at `data/` or `.data/`.
- **Explicit multi-instance boundary & fail-closed revocation**:
  - **Single-instance honesty**: Deployments that leave `DCOS_BRIDGE_INSTANCE_ID` unset do
    **not** enforce cross-instance token isolation and must not be represented as doing so.
    Multi-instance deployments must set `DCOS_MULTI_INSTANCE=true`, which refuses startup and
    writes (`IDENTITY_CONFIG_INVALID`) unless `DCOS_BRIDGE_INSTANCE_ID` is configured
    (`INSTANCE_MISMATCH` on cross-instance reuse).
  - **Fail-closed revocation store**: `revokeAgentToken()` and `revokeAgentInstance()` persist
    via `withFileLock()` to `DCOS_IDENTITY_REVOCATIONS_PATH` (default
    `.data/identity-revocations.json`). If the revocation file is corrupted, malformed, or
    inaccessible, both MCP and HTTP entrypoints fail closed with
    `REVOCATION_STORE_UNAVAILABLE` rather than treating storage errors as an empty revocation
    list. Newly issued tokens follow least privilege and disallow wildcard `*` by default.
- **Bridge-level governance write protection（Bridge 写入通道级自保护）**: `dcos-bridge`
  hard-denies (`GOVERNANCE_SELF_PROTECTION`) ordinary agents (`executor`, `reviewer`, `ops`,
  `strategist`) attempting to modify, overwrite, or redirect Bridge writes onto protected
  governance assets (`lib/mcp-bridge/**`, `SECURITY.md`, `.github/workflows/**`,
  `data/rules.json`, `data/principles.json`, `.data/identity-revocations.json`, `.env*`).
  **Honest scope**: This protection governs mutations routed *through DCOS Bridge & HTTP
  endpoints*; it is **not** an OS-kernel filesystem sandbox against unconstrained host shell
  access (see matrix below and L4 in [`ROADMAP.md`](./ROADMAP.md)).

## Governance Coverage Matrix / 治理入口覆盖矩阵

| Channel / 通道类别 | Concrete Entrypoints / 具体入口 | Authentication & Authorization / 认证与授权边界 | Lock, CAS & Audit / 并发锁、CAS 与审计机制 | Status / 受控状态 |
| :--- | :--- | :--- | :--- | :--- |
| **Agent 身份认证（Bridge / MCP Signed Identity）** | `scripts/dcos-mcp-server.ts` (`startStdioMcpServer`), `lib/mcp-bridge/` (`dcos_list_unblocked_tasks`, `dcos_claim_task`, `dcos_write_memory_inbox`, `dcos_submit_review`) | HMAC-SHA256 `dcos_id_v1` scoped tokens (`DCOS_IDENTITY_SIGNING_SECRET`; non-downgradeable in `production` via `IDENTITY_CONFIG_INVALID` / `IDENTITY_CONFIG_MISSING`); `DCOS_MULTI_INSTANCE=true` + `DCOS_BRIDGE_INSTANCE_ID` (`INSTANCE_MISMATCH`; unset single-instance mode does *not* isolate instances); fail-closed revocation store (`REVOCATION_STORE_UNAVAILABLE`); per-tool least-privilege capability + role + `SELF_REVIEW_FORBIDDEN` + Bridge-level write protection (`GOVERNANCE_SELF_PROTECTION`). | `withFileLock()` + SHA-256 `expectedResourceHash` CAS (`RESOURCE_DRIFT_CONFLICT`), Hold queue (`bridge_holds.json`), structured board comments & rotating backups. | ✅ **Governed (已受控)** |
| **人类终审认证（Isolated Human Sign-Off）** | `POST /api/collab/signoff`, `POST /api/collab/bridge-holds`, `POST /api/human-intent-local-mvp/[runId]/decision` | Dedicated `DCOS_HUMAN_SIGNOFF_TOKEN` (`x-dcos-human-signoff-token` header or `Origin`-verified same-origin cookie via `checkDcosHumanSignoffAccess`); runtime-enforced non-reuse against `DCOS_WRITE_TOKEN` & `DCOS_API_KEY` (`HUMAN_SIGNOFF_NOT_ISOLATED`); unforgeable server `Symbol` proof; exclusive authority for `needs_human → done` and Hold release. | Hold release re-runs all hard-deny, immutable-actor, fail-closed revocation store, and anchored `expectedResourceHash` CAS checks inside `withFileLock()`; records operator label, timestamp, and sign-off audit comment. | ✅ **Governed (已受控)** |
| **普通操作员认证（Operator Session / Cookie / Origin）** | `POST /api/remote-auth`, `POST /api/court-board`, `POST /api/court-board/comment`, `POST /api/collab/agents`, `POST /api/collab/dry-run`, `GET /api/collab/diff`, `/api/court-board/decision-approval`, `/api/court-board/manual-verdict`, `/api/court-board/finalize`, `/api/court-board/review-*` | `DCOS_WRITE_TOKEN` (`x-dcos-token` header or `HttpOnly; SameSite=Strict` cookie with strict `Origin` match via `checkDcosOperatorAccess`; spoofable `Sec-Fetch-Site` and forged `X-Forwarded-For` rejected). Public board routes explicitly block `review_pending` / `needs_human → done` and forbid `lastReview` / `claimedBy` tampering. | `courtBoardStore` serialized under `withFileLock()`, `decisionApproval` content-digest CAS & review verdict idempotency keys, `DCOS_ALLOW_JSON_WRITE` persistence gate, and board audit comments. | ✅ **Governed (已受控)** |
| **其他服务端写入入口（Other Server Write Endpoints）** | `POST /api/fanbox`, `POST /api/executions` (& cancel), `POST /api/agent-run`, `POST /api/agent-sessions/*`, `POST /api/decisions/ledger`, `POST /api/events`, `POST /api/heartbeat`, `POST /api/observations`, `POST /api/step-review`, `POST /api/publish/*` | Verified by `tests/mutating-route-scan.test.ts` (37/37 mutating routes enforce server auth: `requireConfiguredApiKey` `X-DCOS-API-Key`, `checkDcosWriteAccess`, `checkPublishWriteAccess` + dedicated `DCOS_PUBLISH_REVIEW_TOKEN`, or authenticated harness callback). | Dry-run by default (`DCOS_ALLOW_JSON_WRITE=false`, `DCOS_ALLOW_PUBLISH_APPROVAL_WRITE=false`, `DCOS_ALLOW_SAU_EXECUTE=false`), budget/approval revision & idempotency guards, append-only decision/audit logs. | ✅ **Governed (已受控)** |
| **未受控宿主直写入口（Raw Host Shell & Host IDE Native Write Tools）** | Direct host shell commands (`bash`, `powershell`, `rm`, `sed`, `echo > ...`) and host IDE native file-edit tools (`Edit` / `Write`) invoked outside DCOS | **Not intercepted by `dcos-bridge` or Next.js HTTP routes.** An agent granted unrestricted local shell or direct host filesystem write access by its host IDE/CLI can modify files on disk without calling DCOS. | *Mitigation today*: run untrusted agents inside read-only/path-scoped host sandboxes (e.g. `codex exec --sandbox read-only`) and route mutations through `dcos-bridge`; OS/container capability containment is planned in **L4**. | ⚠️ **Ungoverned in L2 (未受控宿主直写)** |

## Core security invariant test index / 核心安全不变量测试索引

External reviewers can verify each claimed governance and isolation boundary directly against
the Vitest suite:

| Security Invariant / 核心不变量 | Test File(s) / 真实测试文件路径 | Verified Behaviour / 核验内容 |
| :--- | :--- | :--- |
| **CAS drift conflict & cross-process lock** (`expectedResourceHash` → `409 RESOURCE_DRIFT_CONFLICT`) | `tests/dcos-mcp-bridge.test.ts`, `tests/court-board-store.test.ts`, `tests/file-lock-multiprocess.test.ts` | Rejects stale `expectedResourceHash` before write; detects external board drift while an item is in Hold; verifies multi-process `withFileLock()` mutual exclusion, `.reclaim` stale-lock recovery, and active lease renewal across OS child processes. |
| **Credential-isolated `DCOS_HUMAN_SIGNOFF_TOKEN` & completion authority** | `tests/collab-board.test.ts`, `tests/dcos-mcp-bridge.test.ts`, `tests/court-board-completion-authority.test.ts` | Rejects missing or non-isolated `DCOS_HUMAN_SIGNOFF_TOKEN` (reusing `DCOS_WRITE_TOKEN` returns `403`); blocks `DCOS_WRITE_TOKEN` on `/api/collab/signoff`, `/api/collab/bridge-holds`, and `/api/human-intent-local-mvp/[runId]/decision`; prevents public `review_pending` / `needs_human → done` bypass. |
| **Hold queue `patchedArgs` policy re-check** | `tests/dcos-mcp-bridge.test.ts` | Escalates high-risk/overwrite calls into Hold without touching disk; re-runs full `deny` boundaries on `patchedArgs` (e.g. blocks `../approved/` path traversal with `PATH_FORBIDDEN`) and enforces `expectedResourceHash` CAS on release. |
| **`.demo-data/` sandbox isolation** (`npm run demo`) | `tests/demo-mode-isolation.test.ts` | Refuses to seed into production `data/`; runs end-to-end Hold `patchedArgs` CAS release and human sign-off in an isolated workspace while keeping `data/court_board.json` byte-for-byte untouched. |
| **Operator cookie & forwarded-header hardening** | `tests/dcos-operator-auth.test.ts` | Enforces `Origin` header validation on cookie auth (ignoring spoofable `Sec-Fetch-Site`) and refuses forged `X-Forwarded-For` / `X-Forwarded-Host` localhost headers. |
| **L2 adversarial governance conformance (13 invariants)** | `tests/conformance/governance-conformance.test.ts` | End-to-end adversarial suite across real MCP & HTTP entrypoints covering forged/unsigned/role-spoofed self-review, expired & revoked tokens, production non-downgrade (`IDENTITY_CONFIG_INVALID` / `IDENTITY_CONFIG_MISSING`), `DCOS_MULTI_INSTANCE` & `INSTANCE_MISMATCH`, fail-closed corrupt/inaccessible revocation store (`REVOCATION_STORE_UNAVAILABLE`) + multi-process concurrent revocations, least-privilege capability scoping, `finalize`/`signoff` dual-channel cross-privilege rejection, CAS drift conflict, Hold replay & `patchedArgs` escalation, Bridge-level governance write protection, and human sign-off impersonation. |

Run the standalone L2 adversarial conformance suite:

```bash
npm run test:conformance
```

Or run all core security invariant tests together:

```bash
npx vitest run tests/conformance/governance-conformance.test.ts tests/file-lock-multiprocess.test.ts tests/dcos-mcp-bridge.test.ts tests/collab-board.test.ts tests/demo-mode-isolation.test.ts tests/court-board-completion-authority.test.ts tests/court-board-store.test.ts tests/dcos-operator-auth.test.ts
```

## Reporting a vulnerability

**Please do not open a public issue for a security report.**

Use GitHub's Private Vulnerability Reporting:

1. Go to <https://github.com/chensitrone/dcos/security/advisories/new>
2. Describe the affected boundary (one of the five above), the version/commit, and
   reproduction steps.

If that flow is unavailable, contact the maintainer [@chensitrone](https://github.com/chensitrone)
through GitHub to arrange a private channel — without publishing the details.

Please include: affected boundary, reproduction steps, observed vs expected behaviour, and
any log output. Please redact real credentials and personal paths from logs before sending.

### What to expect

This is a small project with a single maintainer, so these are best-effort targets rather
than guarantees:

- Acknowledgement: typically within 7 days
- Assessment and a fix or mitigation plan: typically within 30 days
- Credit in the advisory and release notes, if you want it

Please give us a reasonable window to ship a fix before public disclosure.

## Out of scope

- Vulnerabilities in the **agents** you connect (Codex, Claude, Gemini, …) or in the MCP
  transport itself — report those upstream.
- Deployments that bind `0.0.0.0` or sit behind a proxy while relying on this project's
  loopback defaults for safety. The loopback posture is not a substitute for network
  controls.
- Attacks that require an already-compromised host, or that require local shell access to
  the repository and its `data/` directory.
- Missing hardening headers on pages that serve no data.

## Running DCOS safely

- Keep the server on `127.0.0.1`; do not expose it to a network.
- Set `DCOS_HUMAN_SIGNOFF_TOKEN`, `DCOS_WRITE_TOKEN`, `DCOS_API_KEY`, and
  `DCOS_IDENTITY_SIGNING_SECRET` to **distinct** random values. Generate them; don't reuse
  an existing password.
- Set `DCOS_MULTI_INSTANCE=true` and a unique `DCOS_BRIDGE_INSTANCE_ID` per bridge process in
  multi-instance deployments (single-instance mode without `DCOS_BRIDGE_INSTANCE_ID` does not
  enforce cross-instance isolation); never set `DCOS_ALLOW_INSECURE_LEGACY_IDENTITY=true` in
  production (rejected at runtime).
- Leave `DCOS_ALLOW_JSON_WRITE` unset/false unless you intend a write endpoint to persist.
- Treat `.env.local`, `.data/` (including `.data/identity-revocations.json`), and live
  `data/*.json` as runtime state — they must not be committed or shared.
- Run untrusted execution/review agents in read-only or path-restricted host sandboxes so
  mutations must traverse `dcos-bridge` rather than raw shell commands.

## 中文摘要

DCOS 是本地优先的控制平面，默认只绑 `127.0.0.1`。本项目承诺的隔离边界有五条：

1. 终审令牌 `DCOS_HUMAN_SIGNOFF_TOKEN` 必须与 `DCOS_WRITE_TOKEN` / `DCOS_API_KEY` 不同，
   复用会被拒绝，因此通用写凭据无法自审自批。
2. 所有写操作经过 `dcos-bridge` 评估；越权调用在工具处理器重跑之前就以
   `DcosBridgeError` 硬拒。
3. 写调用携带 `expectedResourceHash`，哈希漂移返回 `409 RESOURCE_DRIFT_CONFLICT`，
   不静默覆盖；跨进程用 `wx` 原子锁。
4. 默认 dry-run，只有显式开启 `DCOS_ALLOW_JSON_WRITE=true` 才落盘。
5. 服务只绑回环，转发头逐跳校验，不单凭 `X-Forwarded-For` 判定本机。
6. 生产环境与正式 MCP Bridge 入口默认强制校验 HMAC-SHA256 作用域身份令牌（生产下无条件拒绝关闭严格校验、启用旧兼容开关或挂载 Demo 标记，报 `IDENTITY_CONFIG_INVALID` / `IDENTITY_CONFIG_MISSING`）；多实例模式（`DCOS_MULTI_INSTANCE=true`）强制要求配置 `DCOS_BRIDGE_INSTANCE_ID`（未配置的单实例模式不宣称跨实例隔离）；共享吊销表损坏或不可访问时一律以 `REVOCATION_STORE_UNAVAILABLE` Fail-Closed 拒绝；当前自保护边界诚实界定为 **Bridge 写入通道级自保护（Bridge-level governance write protection）**（细分五类通道详见上文「治理入口覆盖矩阵」）。

上述核心不变量（CAS 漂移冲突拦截、`DCOS_HUMAN_SIGNOFF_TOKEN` 凭据物理隔离、Hold 改参重检与 `.demo-data/` 演示数据隔离）均可直接通过上文「核心安全不变量测试索引」中的单测文件一键运行核验。

漏洞上报请走 GitHub Private Vulnerability Reporting：
<https://github.com/chensitrone/dcos/security/advisories/new>，**不要开公开 issue**。
