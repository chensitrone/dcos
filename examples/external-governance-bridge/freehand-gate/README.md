# FreeHand + DCOS External Governance Bridge（v1.0-rc1）互补集成指南

> **定位**：为 FreeHand（极简、无沙箱、无确认框、全权限 bash 执行器）叠加一层 **Fail-Closed 外部写入安全闸门**，在不削弱强模型探索效率的前提下，把不可逆外部写入收口到 DCOS 的 `Proposal → HOLD → Human Signoff → Signed Release (action_digest + preconditions) → Adapter Execution → Receipt` 闭环。

---

## 1. 为什么互补？

| 维度 | FreeHand（极简执行器） | DCOS Bridge v1.0-rc1（治理闸门） |
| :--- | :--- | :--- |
| **优势** | 极简 Harness、低 Token 开销、强模型自主探索与快速迭代 | 显式策略判定（`ALLOW`/`HOLD`/`DENY`）、人工终审、防重放、防漂移 |
| **短板** | 官方明确提示“无沙箱、无确认框、全权限 bash”，生产写入风险高 | 不替代通用编程 Agent 的本地探索与编码循环 |
| **互补分工** | 负责只读分析、本地测试、生成变更方案与构造结构化 `Proposal` | 负责高危外部写入的签名鉴权、人工签收、`action_digest` 绑定与幂等落盘 |

---

## 2. 信任边界与调用流

```text
+---------------------------+        Target-to-Control KeyRing         +---------------------------+
| FreeHand (Thin Executor)  | --- 1. POST /api/v1/bridge/proposals --> |    DCOS Control Plane     |
| - Read-only exploration   | <--- 2. 202 { verdict: HOLD, hold_id } - | - Policy & Risk Check     |
| - NO Control-to-Target    |                                          | - Human Signoff UI/API    |
|   signing key!            |                                          | - Mint Signed Release     |
+---------------------------+                                          +-------------+-------------+
                                                                                     |
                                                              Control-to-Target KeyRing (POST /release)
                                                                                     v
                                                                       +---------------------------+
                                                                       | Narrow Execution Adapter  |
                                                                       | (reference-adapter /      |
                                                                       |  ops-runner-python /      |
                                                                       |  ops-runner-go)           |
                                                                       | 1. Verify HMAC + Nonce    |
                                                                       | 2. Recompute action_digest|
                                                                       | 3. Check preconditions    |
                                                                       | 4. Execute & emit Receipt |
                                                                       +---------------------------+
```

**核心隔离原则（严禁违背）**：
1. **单向密钥隔离**：FreeHand 所在环境**绝不可持有** `Control-to-Target` 密钥，也不得拥有直接修改生产目标/绕过 Adapter 的凭证；FreeHand 最多仅持有提交提案的 `Target-to-Control` 密钥（或仅输出提案 JSON 交由受控提交器转发）。
2. **参数防篡改（`action_digest`）**：人工审批的是提案中的精确 `action` 载荷；Adapter 执行前按 `v1.0-rc1` 规范重算 `sha256:<hex>`，任何字符篡改都会在执行前被 `422 ERR_ACTION_DIGEST_MISMATCH` 拦截。
3. **状态防漂移（`preconditions`）**：从 FreeHand 提出 `Proposal` 到人工点击 `Approve` 期间，如果目标文件或服务状态已变化，Adapter 在执行前复核 `file_sha256` / `service_health` 失败并终止为 `STALE_REJECTED`（零副作用）。

---

## 3. 最小交互示例（严格遵循 `v1.0-rc1`）

### Step 1：FreeHand 构造并提交高危写入提案

`POST /api/v1/bridge/proposals`（附 `X-DCOS-Key-Id`、`X-DCOS-Timestamp`、`X-DCOS-Nonce`、`X-DCOS-Signature`）

```json
{
  "proposal_id": "prop_freehand_001",
  "system_id": "prod-config-runner",
  "audience": "bridge://prod-config-runner",
  "risk_level": "high",
  "target_resource": "file:///srv/app/runtime.json",
  "action": {
    "type": "write_file",
    "path": "runtime.json",
    "content": "{\"feature_thin_context\":true}"
  },
  "action_digest": "sha256:<canonical_json_sha256_of_action>",
  "preconditions": [
    {
      "type": "file_sha256",
      "path": "runtime.json",
      "expected_sha256": "<sha256_observed_by_freehand>"
    }
  ],
  "delivery": {
    "callback_url": "http://127.0.0.1:8787/release",
    "reconcile_base_url": "http://127.0.0.1:8787/receipts"
  }
}
```

DCOS Control Plane 返回 `HOLD`（不直接执行）：

```json
{
  "proposal_id": "prop_freehand_001",
  "verdict": "HOLD",
  "state": "HELD",
  "hold_id": "hold_freehand_001",
  "expires_at": "2026-12-14T13:00:00.000Z"
}
```

### Step 2：人工终审签收并下发签名 `Release`

操作员在 DCOS 审阅 `target_resource`、`action` 与 `preconditions` 后批准 `hold_freehand_001`。DCOS 使用 `Control-to-Target` KeyRing 签发短期 `Release` 并推送至 `POST http://127.0.0.1:8787/release`：
- Adapter 按规范顺序校验：请求头 → Nonce 可打印 ASCII（长度 `>= 16`）→ `key_id` → 时间戳窗口 → `HMAC-SHA256` → `action_digest` → 原子持久化 Nonce 与 `RELEASED` 记录。
- 持久化成功后立即返回 `202 Accepted`，随后异步校验 `file_sha256` 前置条件并执行写入。

### Step 3：异步回执与对账收敛

Adapter 执行完毕后向 `POST /api/v1/bridge/receipts` 回传签名回执（`EXECUTED` / `EXEC_FAILED` / `STALE_REJECTED`）；若回执通道超时，DCOS 主动轮询 `GET /receipts/{release_id}` 收敛最终态，绝不臆造 `EXEC_FAILED`。

---

## 4. 最小落地清单

1. **选择现成参考 Adapter**（均已通过 `CT-01`–`CT-12` 一致性测试）：
   - TypeScript：[`examples/external-governance-bridge/reference-adapter/`](../reference-adapter/)
   - Python 3（零依赖）：[`examples/external-governance-bridge/ops-runner-python/`](../ops-runner-python/)
   - Go（零依赖）：[`examples/external-governance-bridge/ops-runner-go/`](../ops-runner-go/)
2. **配合 Agent Hub Thin 模式**：在 DCOS Agent Hub 中将 FreeHand 登记为 `harnessMode: "thin"` 且 `forceHold: true`，导出 `DCOS_HARNESS_MODE=thin` 与 `DCOS_BRIDGE_ESCALATE_TOOLS="*"`，既保留 Thin Context 文件索引与 Meter 返工熔断，又强制所有写操作经过人工闸门。
3. **协议规范参考**：
   - [`docs/architecture/external-governance-bridge.md`](../../../docs/architecture/external-governance-bridge.md)
   - [`docs/protocols/bridge-http-contract.md`](../../../docs/protocols/bridge-http-contract.md)
   - [`docs/protocols/bridge-conformance-tests.md`](../../../docs/protocols/bridge-conformance-tests.md)
