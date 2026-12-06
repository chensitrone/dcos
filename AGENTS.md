# AGENTS.md - Digital Court OS 协作准则

适用对象：Codex、Claude Code、Hermes、Reasonix，以及任何参与本项目的本地 Agent。

## 项目定位

Digital Court OS 是一个本地 Agent 组织操作系统原型。它用于管理项目、任务、官员 / Agent、复盘、制度、功劳、组织记忆、叙事和执行回填。

它不是招聘系统、CRM、普通任务看板或数据库后台。

## 文档导航（2026-08-23 接入 GPT-TaskBoard 协调层）

Agent 接手时按顺序阅读：

1. `docs/status.md` — 当前真实状态与唯一 NEXT。
2. `docs/roadmap.md` — 阶段顺序与 Stage Gate（索引；产品方向以人定）。
3. `docs/task-board.md` — 可领取任务、Owner、依赖、Allowed Paths、验收。
4. `docs/needs-decision.md` — 等待人工决定的问题与恢复条件。
5. `docs/contracts/README.md` — Agent-Native 渐进式契约索引（按需加载：无状态 `DCOS_TASK_CONTEXT` 快照、四段式显式失败、有界查询与双口径指标披露）。

权威边界：协调文档只是索引，`data/*.json` + court-board API + 服务端状态机仍是任务治理唯一权威；协调文档不得覆盖、绕过或改写运行态数据。

## 当前边界

- 默认不接真实 API。
- 默认不接数据库。
- 默认不自动调用真实 Agent。
- 默认不写回 `data/*.json`，除非明确开启本地实验开关；`data/court_board.json` 是议事厅运行态文件例外，按既有 court-board API 读写。
- 所有外部回调必须有清晰鉴权。
- 所有高成本 Agent 调用必须二次确认。

## 修改原则

1. 先读现有代码，再动手。
2. 只做与当前任务直接相关的改动。
3. 不重构无关页面、无关数据结构和无关样式。
4. 不把密钥、token、绝对私有命令写进代码。
5. 本地提交遵守下文 Git 基线制度；禁止 `git push`、破坏性删除或重置。
6. 本地验证必须说明结果：typecheck、build、audit 或具体页面验证。

## 数据原则

- 大部分 `data/*.json` 是静态种子数据 / mock 初始数据，不是数据库。
- `data/court_board.json` 和 `data/publish_approvals.json` 是 API 管理的运行态文件；后者只能由发布审批 API 写入。
- `court_board` 运行态数据必须通过现有 court-board API 端点读写；不允许退回 localStorage。
- 不允许绕过 API 直接随意修改 `data/court_board.json`，除非任务明确要求做受控迁移 / 修复。
- FanBox / 外部工具回填默认 dry-run。
- `/api/fanbox` 只有在同时满足以下条件时才允许写 `data/tasks.json`：
  - 设置 `DCOS_API_KEY`
  - 请求携带正确 `X-DCOS-API-Key`
  - 设置 `DCOS_ALLOW_JSON_WRITE=true`
- `DCOS_ALLOW_JSON_WRITE` 仍可作为其他 mock JSON 写入的实验开关；它不阻止 `court_board` 通过正式 API 进行运行态读写。
- `DCOS_ALLOW_PUBLISH_APPROVAL_WRITE=true` 只是审批 / 审计状态写入的会话级闸门；它默认关闭，绝不授权命令执行或真实发布。

## Agent 分工

- 中书令：人工协调、任务确认、成本控制。
- 工部 / Codex：明确边界内的代码实现、Bug 修复、页面优化。
- 翰林院 / Hermes：产品分析、UI 审查、需求拆解、长上下文整理。
- 军机处 / Reasonix：战略规划、路线图、复杂推理、优先级判断。
- 御史台：独立终审、架构审查、权限审查、数据库审查、上线前检查；具体身份以运行时配置为准。

高成本按实际运行时调用判定，不按产品名固定。已有授权不重复索取；本阶段启动御史审查仍遵守下文按钮闸门。

## 验收标准

代码变更交审前至少确认以下项目，并如实记录结果；纯文档/技能变更使用差异、引用与示例契约检查，不要求无关全库构建。当前票据另有必需门禁时仍须执行：

- TypeScript 是否通过。
- build 是否通过。
- audit 是否有新增高风险问题。
- 页面是否仍可打开。
- 是否引入了硬编码密钥。
- 是否破坏了现有任务状态流转。

## 文案与叙事规则

系统强调组织叙事，但所有叙事必须来自本地数据、localStorage 或规则派生。

禁止伪装成真实 AI 分析、真实统计因果证明或真实数据库事实。

建议在 UI 中使用：

- 本地规则推导
- 本地生成组织叙事
- 本地派生因果链
- dev mode / dry-run

## 咖啡招聘小程序边界

如涉及咖啡招聘小程序，只能定位为“咖啡行业招聘信息发布平台”。

避免表达为：

- 劳务派遣
- 人力资源服务
- 合同撮合
- 工资结算
- 平台担保录用
- 平台承诺薪资真实性

## 输出要求

每次完成后说明：

- 修改文件
- 新增文件
- 验证命令与结果
- 剩余风险

## Git 基线制度

- 自 RULE-GIT-001 生效后，工部每完成一个可验证任务，必须提交一次 Git commit。
- commit 格式：`<类型>: <任务标题> [任务编号]`
- 类型只使用：`feat` / `fix` / `refactor` / `docs` / `chore`。
- 禁止自动 `git push`；本项目已配置远程仓库，远程存在不代表获得推送授权。
- 禁止 force 操作，禁止改写历史。
- 提交前必须确认 `.env`、`.env.local`、密钥、token、本地缓存、截图交付物没有进入版本库。

**RULE-DONE-001(完成权分离)**
执行者完成任务后,只能将任务状态置为 REVIEW_PENDING,并提交汇报(汇报必须包含 `git log -1 --format="%h %ci %s"` 输出)。任务的 COMPLETED 状态只能由御史台审核通过或中书令确认后写入。执行者自行宣布"任务已完成"视为违规。

**RULE-WRITE-001(写入默认拒绝)**：对外部系统、生产状态及受控运行态文件的变更（含 board 写入和有副作用的 API 调用）默认拒绝，须有对应显式授权并满足目标端点现有闸门；环境变量不是跨端点的通用授权。用户已授权的本地源码、文档、技能编辑及相关验证可直接执行，不需要额外设置运行态写入开关。授权为会话级，不得写入持久配置默认开启。

**RULE-REVIEW-BIND-001(自动交审绑定)**
- 御史台当前身份：御史台（具体 Agent / 模型由当前运行时配置确定），不硬编码为某个产品名。
- 高成本确认按运行时成本判定；本阶段审查启动始终要求议事厅「开始御史审查」按钮，不自动开审（Stage D 未启用）。
- Codex 只有满足以下全部条件后，才允许在最终回复中输出精确 READY 标记 `DCOS_HANDOFF_READY_V1 taskId=<taskId> headCommit=<40位完整hash>`：
  1. 已完成任务提交；
  2. 必需检查（typecheck / lint / test / build）全部通过；
  3. 受审文件工作区干净；
  4. 已取得 `git log -1 --format="%h %ci %s"` 证据。
- 阻塞、提问或等待用户输入时禁止输出 READY。

## 跨项目永久记忆库

同一会话首次接手任务时读取 `C:\\Users\\chens\\Documents\\wiki-obsidian\\memory\\approved\\` 的全部内容作为长期上下文，后续任务确认有更新再补读。Agent 对 `approved/` 目录只读；新沉淀一律写入 `memory/inbox/`，文件名格式 `YYYY-MM-DD-主题.md`，文件头必须包含：来源（哪次会话/任务）、复现次数、建议归入哪个 approved 文件。
