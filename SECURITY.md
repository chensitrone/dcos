# Security Policy

DCOS is a **local-first control plane**. It binds `127.0.0.1` by default, ships no hosted
service, and exists to constrain what AI coding agents are allowed to write. Because its
whole value proposition is *containment*, we take boundary reports seriously.

## Supported versions

| Version | Supported |
|---|---|
| `v0.1.0-alpha` | ✅ |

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

### 2. The bridge is the write boundary

`dcos-bridge` (`lib/mcp-bridge/`) evaluates every write. Read-only calls pass through;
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
- Set `DCOS_HUMAN_SIGNOFF_TOKEN`, `DCOS_WRITE_TOKEN` and `DCOS_API_KEY` to three **distinct**
  random values. Generate them; don't reuse an existing password.
- Leave `DCOS_ALLOW_JSON_WRITE` unset/false unless you intend a write endpoint to persist.
- Treat `.env.local`, `.data/` and live `data/*.json` as runtime state — they must not be
  committed or shared.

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

漏洞上报请走 GitHub Private Vulnerability Reporting：
<https://github.com/chensitrone/dcos/security/advisories/new>，**不要开公开 issue**。
