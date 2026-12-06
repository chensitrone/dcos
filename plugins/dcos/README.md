# DCOS Agent Plugin

DCOS Plugin 是现有 Digital Court OS 的最小增量适配层。它为 Codex / ChatGPT Work 提供四个治理 Skills 和九个 MCP 工具，复用当前 `/api/court-board` 与 `/api/court-board/comment`，不重写 Web 系统，也不直接读写 `data/court_board.json`。

## 边界

- 只连接本机回环地址上的现有 DCOS Web API。
- API 请求拒绝重定向，凭据不会被转发给重定向地址。
- 不提供 shell、任意命令、任意路径或通用文件写入能力。
- 只读工具不修改状态。
- 所有写工具都要求显式 `confirm`；`confirm=false` 只返回计划。
- 读取和确认写入均需要 `DCOS_API_KEY`，并继续接受现有 DCOS 服务端状态机、认证和审计规则约束。
- 人工裁定通过议事厅的操作员专用 `decision-approval` 端点；`approve_decision` 的 MCP API-key 客户端仍只能预览，确认时 fail-closed，不会替代操作员或直接编辑 JSON。

人工裁定只适用于 `question` / `escalation` 的 `needs_human` 状态，先预览再确认；需要现有操作员凭据及会话级 `DCOS_ALLOW_JSON_WRITE=true`，不接受 API key 或调用方自报批准人。服务端将与提案内容绑定的 `decisionApproval` 和决策状态原子保存；内容陈旧、相反裁定和不同载荷重放均拒绝。此记录只裁定提案，不完成执行任务或启动 Agent。MCP 读取新记录时核对内容摘要及时间，失配不回退到旧审核评论；旧记录仍按原有结构化审核证据读取。通用 upsert 不能注入/修改裁定、转换记录类型或覆盖已裁定内容，新建记录也不能注入结构化审核。open提案提交朱批时，须提供当前更新时间及内容摘要；原子事务只改服务器记录的状态/时间，陈旧页面不能覆盖新正文。修改这些契约不会默认开启运行态写闸；更新源码也不等于已更新桌面安装缓存。
- `create_execution_task` 只接受状态为 `done` 且有有效操作员 `decisionApproval` 批准记录或兼容旧 `审核/通过` 结构化证据的决策；已批准旧提案的内容/身份与状态也不能通过通用 upsert 覆写，修改范围须新建提案。

## 目录

```text
plugins/dcos/
├── .codex-plugin/plugin.json
├── .mcp.json
├── README.md
├── skills/
│   ├── decision-review/
│   ├── governance-audit/
│   ├── project-diagnosis/
│   └── task-orchestration/
└── mcp-server/
    ├── src/
    ├── tests/
    ├── scripts/smoke-local.mjs
    └── package.json
```

仓库内 Marketplace 位于 `.agents/plugins/marketplace.json`，其源路径是可移动的相对路径 `./plugins/dcos`。

## 准备与构建

先启动仓库根目录的 DCOS Web 服务，再构建 MCP Server：

```powershell
# 终端 1：仓库根目录
npm.cmd run dev

# 终端 2：plugins/dcos/mcp-server
npm.cmd ci
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
npm.cmd run provenance:verify
```

根 `.gitignore` 会忽略 `dist/`。仓库跟踪 `mcp-server/provenance.json`，其中绑定 reviewed source inputs、build contract 与 `dist/server.bundle.mjs` 的 SHA-256。首次克隆或清理构建产物后必须重新运行 `npm.cmd run build`，随后 `npm.cmd run provenance:verify`；只有验证通过的 bundle 才会被 `.mcp.json` 的 `scripts/run-verified.mjs` 启动。source/build/artifact 任一漂移、attestation 缺失或 provenance authority 字段异常都会 fail closed。

若 MCP source/build contract 被有意修改，维护流程是先提交 source 变更，再基于该 40 位 source commit 重新 build，并显式执行：

```powershell
npm.cmd run provenance:attest -- --source-commit <40-char-source-commit>
npm.cmd run provenance:verify
```

`provenance.json` 必须与 source change 一起进入独立审核；attestation 只证明 runnable artifact provenance，不授予 execution、Board、finalization、external-write 或 final-truth authority。

## 环境变量

| 变量 | 必需 | 用途 |
|---|---:|---|
| `DCOS_BASE_URL` | 否 | DCOS 本机 origin，默认 `http://127.0.0.1:3000`。只接受 `localhost`、`127.0.0.1` 或 `::1`，不接受凭证、路径、query 或 fragment。 |
| `DCOS_API_KEY` | 读取和确认写入 | 通过 `X-DCOS-API-Key` 请求头传给现有 API；不要写入仓库或示例文件。 |

DCOS Web 服务从仓库 `.env.local` 加载凭据，不会自动把该变量传给已经运行的 Codex。插件 `.mcp.json` 的 `env_vars` 只继承启动宿主已有的环境；安装成功或新建任务不能证明密钥已传入。如果独立 stdio 传 key 后可读、宿主仍 401，应核对宿主请求是否携带鉴权头，再修复启动环境，不反复重装插件。只向新进程注入凭据的恢复方式及读取会话说明见 [读取会话说明](../../docs/dcos-read-session-quickstart.md)；已有宿主运行时先保存工作并完全退出，不自动终止其他聊天，不把密钥写入共享配置、命令行或日志。启动器的只读预验不代替新宿主真实 MCP 验收。

`submit_role_opinion` 即使收到 `confirm=true`，仍服从现有 DCOS 服务端的默认 dry-run 规则。只有 DCOS Web 进程由操作人明确启用其本地 JSON 写入开关时才会持久化；MCP 不会自行更改该开关。

## 本地 Marketplace 安装

这是仓库内的非默认 Marketplace，需要先显式登记 Marketplace 根目录：

```powershell
codex plugin marketplace add <repository-root>
codex plugin add dcos@personal
codex plugin list
```

`<repository-root>` 是包含 `.agents/plugins/marketplace.json` 的仓库根目录。安装或更新后新建一个 Codex 任务，让客户端重新发现 Skills 和 MCP tools。

如果使用 Codex Desktop / ChatGPT Work 图形界面，也可以在 Plugin 管理页添加同一 Marketplace 根目录，再安装 `DCOS`。禁用或卸载时，在同一 Plugin 管理页关闭或移除 `DCOS`；这不会删除 DCOS Web 数据。

## 启动与本机冒烟检查

MCP 由宿主通过 `.mcp.json` 以 stdio 启动。手工验证现有 DCOS 项目和决策时，先确保 Web 服务正在运行，然后执行：

```powershell
cd plugins/dcos/mcp-server
npm.cmd run build
npm.cmd run smoke:local
```

冒烟脚本只调用 `list_projects` 和 `list_decisions`，需要通过当前进程环境配置有效的 `DCOS_API_KEY`，不会写入。缺失或错误的凭据仍由服务端拒绝；服务端未配置读取鉴权时也不会放行。

## Skills

- `decision-review`：读取决策和角色意见，区分事实、缺失信息与推断，未满足条件时不虚构审批结论。
- `task-orchestration`：先验证结构化批准证据，再预览执行任务，只有明确确认后才请求写入。
- `governance-audit`：以稳定顺序读取项目、决策、评论、审核和任务轨迹，不修改历史。
- `project-diagnosis`：只读诊断阻塞、待审议事项和执行风险，不自动触发写操作。

## MCP 工具

只读：

- `list_projects`
- `get_project`
- `list_decisions`
- `get_decision`
- `get_audit_timeline`

受控写入：

- `create_decision`
- `submit_role_opinion`
- `approve_decision`
- `create_execution_task`

所有工具都有显式输入与结构化输出 Schema。错误使用稳定代码区分参数无效、对象不存在、状态冲突、前置条件失败、权限不足、上游错误和审批路由不可用。写工具用 `idempotencyKey` 防止相同请求产生重复记录；同一 key 对应不同内容时返回冲突。

## 可复制测试提示词

1. `使用 DCOS 查看当前项目的待审议决策。`
2. `让 DCOS 的不同角色评审这个决策，并列出主要争议；不要把模型推断写成系统事实。`
3. `查看该决策的完整审计时间线，并按系统记录与推断分类。`
4. `诊断当前项目最重要的三个阻塞，不执行任何写操作。`
5. `为已批准的决策生成执行任务，在真正写入前先展示计划并等待我确认。`
6. `为这个待审决策提交一条风险意见，先用 confirm=false 预览。`

## 当前限制

- 项目列表是从现有 court board 的 `projectId` 聚合出的薄适配层，不引入新的多项目存储。
- 决策映射现有 `question`、`review` 和 `escalation` 类型；当前数据量取决于已有 court board。
- 审计时间线来自现有记录的创建、更新时间和评论，全部标为 `system_record`；Plugin 不伪造缺失历史。
- Web操作员专用裁定通道已实现本地候选；MCP API-key 客户端仍只有预览能力，确认裁定 fail-closed。源码候选与本地产物绑定不等于独立审查通过或安装缓存已更新。
- 本 Plugin 不提供网络发现、云同步、账号登录或外部 Agent 执行能力。
