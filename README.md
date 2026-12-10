# Digital Court OS (DCOS)

[![DCOS CI](https://github.com/chensitrone/dcos/actions/workflows/ci.yml/badge.svg)](https://github.com/chensitrone/dcos/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![M8ven Verified](https://m8ven.ai/badge/mcp/chensitrone-dcos-tx3nzw?variant=verified&v=2bd94409588cef4854af67b1080b5116)](https://m8ven.ai/mcp/chensitrone-dcos-tx3nzw?s=readme)

**Local-First Multi-Agent Control Plane — Stop your AI coding agents from overwriting each other, drifting state, and bypassing human sign-off.**

**本地优先的多 Agent 工程治理控制面——阻止多个 AI 编程助手互相覆盖文件、状态漂移与绕过人类终审。**

> **The concrete failure this prevents / 它具体防的是什么**
> Two agents work on the same file — both read a stale copy, and the second write silently wipes out the first agent's work. Nothing errors, nobody notices. DCOS makes that write fail loudly (`409 RESOURCE_DRIFT_CONFLICT`) and, on high-risk paths, parks it for a human before it can land.
>
> 两个 agent 同时改同一个文件，都基于过期的读取，后写的那次静默覆盖掉前一个的成果——不报错、没人发现。DCOS 让这次写**明确失败**，高危路径直接挂起等人放行。

![DCOS Demo](./dcos-demo.gif)

---

## Why DCOS? / 为什么需要 DCOS？

When you run multiple AI tools on the same repo (e.g., **Gemini** for architecture, **Antigravity / Cursor / Claude Code** for execution, **Codex CLI** for review, **Hermes** for local ops), the bottleneck isn't model intelligence—it's **coordination and guardrails**:

1. **Concurrent Overwrites (并发踩踏)**: Two agents modify the same file or state simultaneously without locking.
2. **Self-Approval Loops (自审绕过)**: An agent edits code and approves its own changes inside the same context.
3. **Silent Config Drift (静默漂移)**: High-risk writes happen without human visibility or parameter inspection.

**DCOS** is not another chatty multi-agent orchestration framework. It is a **lightweight, local-first governance control plane** that sits in front of your tools via MCP and HTTP.

---

## Core Capabilities / 核心能力

- **Action Governance (`dcos-bridge`): `allow` / `escalate (Hold)` + hard-deny**
  - **Lock-free read path（无锁只读路径）**: Read-only queries bypass file write locks and the Hold approval queue（跳过文件写锁与 Hold 审批队列）.
  - Every write is evaluated against policy and resolves to **`allow`** or **`escalate (Hold)`**. Anything outside policy is a **hard rejection** raised as `DcosBridgeError` *before* the underlying tool handler re-runs, so a denied write can never partially apply.
- **Cross-Process Lock & CAS Drift Guard**
  - Atomic `wx` file locking (`withFileLock()`) prevents concurrent write collisions.
  - `expectedResourceHash` CAS check blocks stale writes with `409 RESOURCE_DRIFT_CONFLICT`.
- **Isolated Human Sign-Off (`/collab` Hold Queue)**
  - High-risk writes pause automatically in the `/collab` Hold Queue.
  - Humans can inspect/patch `patchedArgs` JSON and approve with an isolated `DCOS_HUMAN_SIGNOFF_TOKEN`—never exposed inside the agent prompt context.
- **Agent Hub (1-Click MCP Onboarding)**
  - Generate ready-to-paste `mcp_config.json` or `config.yaml` directly from the top bar for Claude Code, Codex, Cursor, or Antigravity.

---

## 30-Second Quickstart / 30 秒开箱体验

Requires **Node.js 18+** (20+ recommended).

```bash
git clone https://github.com/chensitrone/dcos.git
cd dcos
npm install
npm run demo
```

Open `http://127.0.0.1:3000` in your browser. All demo data is isolated in `.demo-data/` and will never touch production configs.

### Production / Local Mode (生产与日常模式)

```bash
cp .env.example .env.local
# Configure isolated secrets in .env.local (never reuse values across tokens):
#   DCOS_HUMAN_SIGNOFF_TOKEN=<distinct-human-only-secret>
#   DCOS_WRITE_TOKEN=<distinct-operator-write-secret>
#   DCOS_IDENTITY_SIGNING_SECRET=<hmac-sha256-agent-token-secret>
# Optional multi-process / multi-instance controls:
#   DCOS_IDENTITY_REVOCATIONS_PATH=.data/identity-revocations.json
#   DCOS_MULTI_INSTANCE=true
#   DCOS_BRIDGE_INSTANCE_ID=local-bridge-prod-01
npm start
```

> **Non-Downgradeable Strict Identity in Production**: In `NODE_ENV=production` and on the official `dcos-mcp-server` stdio entrypoint, verified HMAC-SHA256 agent tokens are **required by default**. Production mode unconditionally rejects `DCOS_REQUIRE_VERIFIED_IDENTITY=false`, `DCOS_ALLOW_INSECURE_LEGACY_IDENTITY=true`, or `DCOS_DEMO_MODE` bypasses (`IDENTITY_CONFIG_INVALID`), and missing `DCOS_IDENTITY_SIGNING_SECRET` fails closed with `IDENTITY_CONFIG_MISSING`. Single-instance setups without `DCOS_BRIDGE_INSTANCE_ID` do not enforce cross-instance isolation; set `DCOS_MULTI_INSTANCE=true` + `DCOS_BRIDGE_INSTANCE_ID` for multi-instance deployments. (`npm run demo` runs in non-production inside isolated `.demo-data/`.)

*(On Windows, set `HOSTNAME=127.0.0.1` if needed for local loopback binding.)*

---

## UI Overview / 界面预览

| Governance Workbench (`/collab`) | Agent Hub Drawer | Create Ticket Modal |
| :---: | :---: | :---: |
| ![Main Board](./docs/screenshots/collab_main_board.png) | ![Agent Hub](./docs/screenshots/collab_agent_hub_drawer.png) | ![Create Ticket](./docs/screenshots/collab_create_ticket_modal.png) |

---

## Verification & Conformance / 安全一致性核验

Run the standalone L2 adversarial governance conformance suite (`v0.2.1-alpha`, 13 invariants: forged self-review, expired/revoked tokens, CAS drift, Hold replay/`patchedArgs` escalation, Bridge-level governance self-protection, human sign-off isolation, production non-downgrade & missing-secret fail-closed, multi-instance & cross-process revocation, revocation-store fault fail-closed, least-privilege capability scoping, and `finalize`/`signoff` dual-channel cross-privilege rejection) in one command:

```bash
npm run test:conformance
```

---

## Ecosystem / 生态联动

- Standalone MCP governance module: **[agent-governance-mcp](https://github.com/chensitrone/agent-governance-mcp)**
- Architecture & FDE design notes: see [`docs/ARCHITECTURE_FDE.md`](./docs/ARCHITECTURE_FDE.md)
- Technical roadmap (L1–L4): see [`ROADMAP.md`](./ROADMAP.md)

---

## License

MIT
