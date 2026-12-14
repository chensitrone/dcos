# DCOS 本地 MCP 桥接服务与 Codex 御史台只读审查指南

本阶段打通 **「领单执行 → Codex 只读审查 → 结构化结论回写看板（待人工最终确认）」** 的半自动治理闭环，沿用现有 `data/court_board.json` 与 `lib/review/rejection-taxonomy.ts` 契约，不改动 Next.js 页面与数据库迁移。

## 一、暴露的 4 个受控 MCP 工具

入口脚本：`scripts/dcos-mcp-server.ts`（标准 stdio JSON-RPC 2.0 MCP Server）

| 工具名 | 权限要求 | 说明 |
| :--- | :--- | :--- |
| `dcos_list_unblocked_tasks` | 任意合法 `role` + `actorId` | 只读返回未被 `blockedBy` 阻塞且未被领取的 `open` 工单与验收标准 |
| `dcos_claim_task` | 仅执行角色（`executor` / `gongbu` / `works` / `工部`） | 领取未阻塞 `open` 工单，置为 `in_progress` 并记录 `claimedBy` |
| `dcos_write_memory_inbox` | 任意合法 `role` + `actorId` | 仅允许向 `memory/inbox/` 写入单层 `.md` 草稿，严禁写入 `memory/approved/` 或路径穿越 |
| `dcos_submit_review` | 仅审查角色（`yushitai` / `reviewer` / `censorate` / `御史台`） | 强校验 `reviewerId !== claimedBy` 与 `rejection-taxonomy.ts` 编码；`PASS` 置为 `needs_human` 等待人工最终确认，绝不自动 `done` |

> **Fail-Closed 红线**：缺少合法 `role` / `actorId`、越权调用、自审结案或路径越界时一律拒绝写入并抛错，不污染 `data/court_board.json` 或 `memory/approved/`。

---

## 二、Antigravity 挂载配置（`mcp_config.json`）

将以下片段合并到 Antigravity 的 `mcp_config.json` 中（按需替换仓库绝对路径）：

```json
{
  "mcpServers": {
    "dcos-bridge": {
      "command": "node",
      "args": [
        "/path/to/digital-court-os/node_modules/tsx/dist/cli.mjs",
        "/path/to/digital-court-os/scripts/dcos-mcp-server.ts"
      ],
      "env": {
        "DCOS_REPO_ROOT": "/path/to/digital-court-os",
        "DCOS_BOARD_PATH": "/path/to/digital-court-os/data/court_board.json",
        "DCOS_MEMORY_INBOX_DIR": "/path/to/digital-court-os/memory/inbox"
      }
    }
  }
}
```

---

## 三、Hermes 挂载配置示例

在 Hermes 的 MCP 配置文件（例如 `~/.hermes/mcp.json` 或 `config.yaml` 的 `mcp_servers` 段）中挂载同一本地 stdio 服务：

```json
{
  "mcp_servers": {
    "dcos-bridge": {
      "transport": "stdio",
      "command": "node",
      "args": [
        "/path/to/digital-court-os/node_modules/tsx/dist/cli.mjs",
        "/path/to/digital-court-os/scripts/dcos-mcp-server.ts"
      ],
      "env": {
        "DCOS_REPO_ROOT": "/path/to/digital-court-os",
        "DCOS_BOARD_PATH": "/path/to/digital-court-os/data/court_board.json",
        "DCOS_MEMORY_INBOX_DIR": "/path/to/digital-court-os/memory/inbox"
      }
    }
  }
}
```

---

## 四、手动触发 Codex 御史台只读审查

```bash
# 1. Dry-run 试跑（只读调用 codex exec 并校验 JSON，不回写看板）
node scripts/run-codex-review.mjs --task <TASK_ID> --base master --dry-run

# 2. 正式执行只读审查并回写看板（PASS -> needs_human 等待人工最终确认，绝不自动 DONE）
node scripts/run-codex-review.mjs --task <TASK_ID> --base master --reviewer codex-yushitai

# 3. 自定义超时时间或 codex 可执行文件路径
node scripts/run-codex-review.mjs --task <TASK_ID> --base master --timeout-ms 180000 --codex-bin codex
```

说明：
- Runner 始终以 `codex exec --sandbox read-only --color never -` 只读模式运行，不会修改工作区文件。
- 若本地未安装 `codex`、执行超时、或 Codex 返回非法 JSON / 非法驳回编码，脚本会优雅报错并以非零退出码终止，**绝不破坏或污染 `data/court_board.json`**。

---

## 五、模型分层、Thin Context 与返工预算环境变量

- `DCOS_HARNESS_MODE`（`thin` | `guided`，默认 `guided`）：
  - `thin`：面向旗舰强模型。`dcos_list_unblocked_tasks` 与 `dcos_claim_task` 默认启用 `contextMode: "thin"`（返回精简摘要 + `contextIndex` 文件索引，裁剪长历史评论，仍保留完整 CAS `resourceHash` 与全部写入/自审门禁）。
  - `guided`：面向本地/中档模型。保留完整正文与分步强约束。
  - 调用方也可在 `dcos_list_unblocked_tasks` / `dcos_claim_task` 参数中显式传 `contextMode: "thin" | "full"` 覆盖。
- `DCOS_MAX_REVIEW_ROUNDS`（正整数，默认 `3`）：
  - 同时作用于 HTTP `/api/court-board/review-return` 与 MCP `dcos_submit_review(verdict="REJECT")`。
  - 达到上限后严格 Fail-Closed 抛出 `REWORK_LIMIT_EXCEEDED`（或 `409 review-max-rounds-exceeded`），不静默改状态，要求人工接管；并在领单与打回回执中附带轻量 `meter` 读数。
