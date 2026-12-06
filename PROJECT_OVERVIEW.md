# Digital Court OS 项目总览

> 最后刷新：2026-12-06（与当前公开仓源码、[docs/ARCHITECTURE_FDE.md](./docs/ARCHITECTURE_FDE.md) 及 [docs/mcp-bridge.md](./docs/mcp-bridge.md) 对齐）。

## 1. 定位与初心

Digital Court OS（DCOS）是一个**本地多 Agent 组织操作系统**，用中国古代官制（中书令 / 工部 / 翰林院 / 军机处 / 御史台）抽象多 Agent 协作中的**派活、执行、独立审查、人工拍板、复盘沉淀与审计追踪**。

- **服务目标**：作为多项目工程与本地 AI 协作的开发治理控制面——DCOS 负责任务边界、锁保护与人工终审门禁。
- **不是**：招聘系统、CRM、普通任务看板或通用数据库后台。

---

## 2. 技术栈（当前真实版本）

- **框架**：Next.js `16.3.8`（App Router）+ React `19.2.8` + TypeScript `5.7.2`
- **样式与基础组件**：Tailwind CSS `3.4.17` + 轻量自定义 shadcn 风格基础组件（`@radix-ui/react-slot`、`class-variance-authority`、`lucide-react`，生产依赖共 **9 个**）
- **验证工具**：Vitest `4.1.10` + Playwright `1.62.1` + ESLint `9.39.4`
- **本地运行**：`npm run dev` → `http://localhost:3000`（无外部数据库依赖，设计如此）

---

## 3. 页面与产品面（10 个主导航模块 + 操作员授权页）

| 模块 | 路径 | 职责与权威级别 |
| :--- | :--- | :--- |
| 朝廷总览 | `/` | 组织健康度、动能指标、本地派生叙事与因果链 |
| 议事厅 | `/court-board` | **权威运行态共享黑板**：工单流转、审核队列、触发器只读观测、定时准入演练、起居注草稿、御史审查回证 |
| 意图办理 | `/human-intent` | 本地意图办理入口（当前默认自动隔离后端保持 `ready:false`） |
| 项目管理 | `/projects` | 挂载项目组合视图（DCOS、Demo Workspace 等本地项目） |
| 官员管理 | `/officials`、`/officials/[id]` | Agent 身份、职责分工与成长视图 |
| 任务中心 | `/tasks` | 本地/历史任务派发、Prompt 生成、发布干跑与审批视图（本地状态非权威，Board 列代表治理状态） |
| 执行解释 | `/executions` | 只读治理查询与 Evidence Graph 解释视图（`truth=false`） |
| 复盘中心 | `/reviews` | 任务复盘、家训反省与制度沉淀 |
| 决策录 | `/decisions` | 组织记忆与 append-only 运营决策账本（`truth=false`） |
| 功劳簿 | `/merit` | Agent 贡献追踪与声望视图 |
| 远程写入授权 | `/remote-access` | 本机/操作员登录鉴权入口（签发同源 Cookie） |

---

## 4. 活跃主线 vs 历史兼容 / 暂停支线（消除双轨认知税）

### 数据层真相源
1. **权威运行态主账（Active）**：`data/court_board.json`、`data/publish_approvals.json` —— 统一通过受控 API 读写，不允许退回 `localStorage`。
2. **静态种子 / Mock 数据（Prototype）**：其余 `data/*.json`（任务、项目、官员、复盘、制度、原则、功劳等初始数据）。
3. **历史兼容层（Legacy）**：`localStorage`（仅少量旧页面任务/复盘缓存兼容，新功能一律不以 `localStorage` 作为真相源）。

### 执行层路线
- **当前主力路径**：本地 Agent（如 Codex / Antigravity 等）在明确范围内修改代码、跑真实 `typecheck / lint / test / build`，通过议事厅交审与人工按钮确认收单。
- **在研未全量接通**：`/human-intent` 自动隔离执行闭环（`agentdock-adapter` 默认 `ready:false`）。
- **明确暂停（未经人工新决议不恢复）**：旧 Agent Run Panel 自动执行、ACL/Wrapper、research-evidence、Scheduler 定时唤醒（`ND-002`）、旧凭据支线、真实外部系统写入。

---

## 5. 分层治理原则：冻结的“安全小内核” vs “应用迭代层”

为了防止元治理复杂度反噬业务交付速度，项目分为两层：

### 安全小内核（4 条不变量，已冻结、不再反复扩建）
1. **显式鉴权**：操作员 Cookie、`X-DCOS-API-Key` 与外部回调鉴权默认 fail-closed。
2. **写入默认拒绝（`RULE-WRITE-001`）**：无显式授权与闸门不落盘、不写外部系统、不自动 `git push`。
3. **完成权分离（`RULE-DONE-001`）**：执行者只能提交待审，终态 `done` 仅由御史台审核或中书令确认写入。
4. **可追溯证据**：所有改动附带真实命令验证输出与 Git 提交；所有本地派生叙事如实标明“本地规则推导 / dry-run”，绝不伪装真实 AI 结论。

### 应用迭代层（保持轻快节奏）
- UI / 交互手感优化、业务工作流打磨、多项目任务交付、文档刷新；
- 按小工单推进：先读代码 → 最小改动 → 跑真实检查 → 独立本地 commit。

---

## 6. Agent 接手导航

1. 先读 [docs/ARCHITECTURE_FDE.md](./docs/ARCHITECTURE_FDE.md)（FDE 技术架构白皮书：三面治理闭环、跨进程文件锁 + CAS 漂移防护与人类终审凭据物理隔离）。
2. 阅读 [docs/mcp-bridge.md](./docs/mcp-bridge.md)（`dcos-bridge` 本地 MCP 桥接服务挂载配置与 Codex 御史台只读审查指南）。
3. 查看 `data/court_board.json`（或启动后访问 `/collab`、`/court-board`）了解当前工单与治理队列状态。
4. 改动 UI 遵守 [DESIGN.md](./DESIGN.md)；改动代码与提交规范遵守 [AGENTS.md](./AGENTS.md) 与 [CONTRIBUTING.md](./CONTRIBUTING.md)。
