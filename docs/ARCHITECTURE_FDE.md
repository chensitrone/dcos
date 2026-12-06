# Digital Court OS (DCOS) — FDE Technical Architecture / 技术架构白皮书

> **Scope / 范围**：本白皮书为脱敏架构说明，聚焦 DCOS 多 Agent 本地治理内核的工程取舍与安全不变量，不含任何本机绝对路径、真实凭据或具体业务门店数据。

---

## 1. 为什么做「减法」：从重型组织演戏回归三面治理闭环
### Why We Pruned ~56k LOC of Theatrical Org Abstractions

早期的多 Agent 协作系统容易陷入「拟人化角色扮演」陷阱：堆砌大量静态仪表盘、模拟绩效和深层导航，却缺少真正的**状态机权威**与**写权限闸门**。DCOS 经过一轮 56k 行瘦身与侧边栏折叠后，将日常高频操作收敛为 3 个核心治理面（历史视图折叠入归档抽屉）：

1. **`/collab`（治理工作台 / Governance Workbench）**：面向人类操作员的唯一拍板入口，聚合「待终审工单」「`dcos-bridge` Hold 挂起队列」「`memory/inbox/` 待审记忆草稿」，页面加载严格只读。
2. **`/human-intent`（意图分流与本地 MVP / Intent Intake）**：将自然语言需求结构化为无状态派活契约包或议事厅待领取工单，零自动拉起高成本 Agent。
3. **`/court-board`（权威工单明细 / Authoritative Board）**：面向状态机与依赖拓扑（`blockedBy` / `convoyId`）的 server-backed 共享黑板；通用接口严禁直接将任务置为 `done`。

**Key Trade-off / 核心取舍**：
- **File-first, Zero-DB Overhead**：单机本地协作场景下，以结构化 JSON + 原子写 + 跨进程文件锁替代重型数据库，换取零部署门槛、可 `git diff` 审计与极低维护成本。
- **Governance Over Autonomy**：Agent 可以高并发领单、编码、自测、提审，但**完成权（`done`）与高危覆写权永远物理隔离在人类侧**。

---

## 2. 系统总体架构与权限边界
### System Architecture & Authority Boundaries

```mermaid
flowchart TD
    subgraph Agents["Local Agents (Executor / Reviewer)"]
        EX["Executor Agent (MCP / CLI)"]
        RV["Independent Reviewer (Read-Only Sandbox)"]
    end

    subgraph Bridge["dcos-bridge Governance Layer (lib/mcp-bridge)"]
        RO["Read-Only Fast Path (Zero Latency + resourceHash)"]
        POL["3-State Write Policy Evaluator"]
        DENY["DENY (Fail-Closed Error)"]
        HOLD["ESCALATE -> Hold Queue (bridge_holds.json)"]
        CAS["ALLOW -> withFileLock + expectedResourceHash CAS"]
    end

    subgraph Human["Human Authority Plane (/collab)"]
        UI["Operator Workbench UI"]
        SIGNOFF["POST /api/collab/signoff"]
        HAPI["POST /api/collab/bridge-holds"]
        HTOK["DCOS_HUMAN_SIGNOFF_TOKEN (Physically Isolated)"]
    end

    subgraph State["Authoritative Local State"]
        BOARD["court_board.json (State Machine)"]
        INBOX["memory/inbox/ (Write-Only Drafts)"]
        APPROVED["memory/approved/ (Strict Read-Only)"]
    end

    EX -->|Read tools| RO --> BOARD
    EX -->|Write tools| POL
    RV -->|Submit structured review| POL

    POL -->|Role / Path / Self-Review / State violation| DENY
    POL -->|Overwrite / High-Risk State / Configured Tool| HOLD
    POL -->|Low-Risk Validated Write| CAS

    CAS -->|Atomic temp-rename inside .lock| BOARD
    CAS -->|wx / Human-Approved Overwrite| INBOX
    POL -.->|Hard Blocked| APPROVED

    HOLD --> UI
    UI -->|x-dcos-human-signoff-token| HAPI
    UI -->|x-dcos-human-signoff-token| SIGNOFF
    HTOK --- HAPI
    HTOK --- SIGNOFF
    HAPI -->|Re-run full DENY + mandatory CAS| CAS
    SIGNOFF -->|needs_human -> done| BOARD
```

---

## 3. 核心设计一：只读零延迟直通 + 写操作三态治理
### Design Pillar 1: Zero-Latency Read Pass-Through + 3-State Write Governance

| 动作类别 | 策略结果 | 运行时行为 | 典型场景 |
| :--- | :--- | :--- | :--- |
| **Read** | `allow`（零延迟直通） | 不经过 Hold 队列、不抢写锁；直接返回数据并附带单工单 `resourceHash` 与全盘 `boardHash` | `dcos_list_unblocked_tasks` |
| **Write（违背红线）** | `deny`（Fail-Closed） | 立即抛出结构化 `DcosBridgeError`，零副作用落盘 | 越权角色、自审（`reviewerId === claimedBy`）、写入 `memory/approved/`、路径穿越、非法状态迁移 |
| **Write（常规低危）** | `allow`（锁内直写） | 通过全部 `deny` 硬边界与 CAS 哈希校验后，在文件锁内原子写盘 | 正常 `dcos_claim_task`、新建不覆写 `dcos_write_memory_inbox`、标准 `review_pending` 审查回填 |
| **Write（高危/受控）** | `escalate`（进 Hold 挂起） | 不修改目标文件；写入 `bridge_holds.json`（锚定当前 `expectedResourceHash`），向 Agent 返回 `{ decision: "escalate", status: "held", holdId }` | 覆写已有 `memory/inbox` 草稿、对 `open`/`needs_human` 执行高危审查状态变更、或环境变量 `DCOS_BRIDGE_ESCALATE_TOOLS` 指定的工具 |

**Hold 放行与改参不变量（Patch-and-Approve Invariant）**：
- 人类操作员在 `/collab` 对 Hold 记录点击「放行执行」时，可附带可选 `patchedArgs`（例如修正草稿正文或补充审查摘要）。
- 服务端在执行放行前，**强制将合并后的完整参数重新过一遍全部 `deny` 硬边界**（即便人类误改参指向 `../approved/` 或自审，依然被硬拦截），并**强制校验锚定的 `expectedResourceHash`**。

---

## 4. 核心设计二：跨进程原子锁与 CAS 资源漂移防护
### Design Pillar 2: Cross-Process `withFileLock` + SHA-256 CAS Drift Detection

在多 Agent 并发（MCP stdio 进程 + Next.js API 进程 + 本地审查脚本）场景下，单纯的进程内 `Promise` 队列无法防止跨进程覆盖。DCOS 采用双层并发防护：

```mermaid
sequenceDiagram
    participant A as Agent A (MCP)
    participant B as Agent B (MCP / HTTP)
    participant L as .court_board.json.lock
    participant S as court_board.json

    A->>S: Read tasks (gets resourceHash = H1)
    B->>S: Read tasks (gets resourceHash = H1)
    A->>L: Acquire atomic wx lock (with stale-lock recovery)
    A->>S: Verify currentHash == H1 (Match) -> Atomic write (new hash = H2)
    A->>L: Release lock (verify lockId ownership)

    B->>L: Acquire atomic wx lock
    B->>S: Verify currentHash == H1 (Actual = H2 -> MISMATCH!)
    B-->>B: Abort with RESOURCE_DRIFT_CONFLICT (Zero Clobber)
    B->>L: Release lock
```

- **`withFileLock`（跨进程共享锁）**：基于 `fs.writeFile(..., { flag: "wx" })` 原子创建锁文件，写入 `{ lockId, pid, createdAt }`；超过 10s 的陈旧锁自动回收以防进程强杀死锁；释放时校验 `lockId` 归属。`courtBoardStore` 与 `lib/mcp-bridge` 共用同一把锁。
- **规范化资源哈希（`computeTaskResourceHash` / `computeFileContentHash`）**：对工单关键治理字段（`status` / `updatedAt` / `claimedBy` / `body` / `lastReview` / `commentsCount` 等）计算 SHA-256。写操作若携带 `expectedResourceHash`（或 Hold 放行时的强制锚定哈希），在锁内比对不一致即抛出 `RESOURCE_DRIFT_CONFLICT`。
- **长耗时审查防 TOCTOU**：`scripts/run-codex-review.mjs` 在外部只读审查结束后写回前，重读最新快照，拦截并发 `done`/状态漂移，并基于 `latestTask` 合并新评论，杜绝旧快照覆盖。

---

## 5. 核心设计三：完成权分离与人类终审凭据物理隔离
### Design Pillar 3: Physical Credential Isolation (`RULE-DONE-001`)

DCOS 将系统凭据严格拆分为两层，杜绝「拿到通用写令牌的 Agent 自我结案」：

| 凭据 | 持有方 | 允许范围 | 明确禁止 |
| :--- | :--- | :--- | :--- |
| `DCOS_WRITE_TOKEN` / `DCOS_API_KEY` | Agent / 脚本 / 操作员日常浏览 | 建单、领单、追加普通评论（`汇报`/`建议`/`提醒`）、触发只读 Dry-Run | 禁止调用 `/api/collab/signoff`、`/api/collab/bridge-holds`、`/api/human-intent-local-mvp/[runId]/decision`；禁止通过 `POST /api/court-board` 将 `review_pending` 或 `needs_human` 改为 `done`，禁止篡改 `lastReview`/`claimedBy` |
| `DCOS_HUMAN_SIGNOFF_TOKEN` | 仅人类终审者（内存输入，不落盘） | 终审拍板结案（`needs_human → done`）、打回重做、Hold 队列放行/改参/拒绝、LOCAL MVP 最终决议 | 服务端硬校验必须与 `DCOS_WRITE_TOKEN` / `DCOS_API_KEY` 值不同（否则返回 `403 HUMAN_SIGNOFF_NOT_ISOLATED`） |

此外，MCP Bridge 可通过会话环境变量 `DCOS_BRIDGE_PINNED_ROLE` 与 `DCOS_BRIDGE_PINNED_ACTOR_ID` 锁定当前进程身份，阻断单进程内切换 `actorId` 冒充审查官绕过自审检查。

---

## 6. 30 秒脱敏演示（Demo Mode）
### 30-Second Sanitized Demo Workflow

```bash
npm run demo
```

- 自动在隔离目录 `.demo-data/` 初始化 5 条脱敏工单、1 条已带 `PASS` 审查记录待拍板的 `needs_human` 工单、1 份 `memory/inbox` 草稿与 2 条带真实 CAS 哈希的 `pending_human` Hold 记录。
- 严格通过环境变量重定向运行态路径，**零触碰 `.env.local`、`data/court_board.json` 与 `data/bridge_holds.json`**。
- 打开终端打印的 `/collab` 与 `/court-board` 地址，使用终端提示的演示专用人类终审口令，即可现场演示：
  1. **Hold 队列改参放行**（修改草稿正文 JSON → 放行 → 自动重验 `deny` 边界与 SHA-256 哈希）；
  2. **高危 Hold 拒绝**（拒绝未领单 `open` 任务直接审查）；
  3. **终审拍板结案**（`DEMO-SIGN-004` 一键 `Approve → Done`，顶部四端计数实时联动）。
