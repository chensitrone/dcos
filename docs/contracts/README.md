# DCOS Agent-Native 契约轻索引（Entry）

> 借鉴有赞 SaaS CLI（`zan-saas`）的四层渐进式上下文披露设计：**只读当前任务真正命中的 Leaf 契约，不把全量细则塞进首屏系统提示词。**

## 按需加载目录

| 触发场景 | 读取目标 | 核心不变量 |
| --- | --- | --- |
| 多项目派单、并发 Agent 执行、恢复跨会话任务 | [task-context.md](./task-context.md) | 废弃全局可变“当前项目”，每次调用显式注入无状态 `DCOS_TASK_CONTEXT` 快照。 |
| 执行鉴权、写入闸门、交审或外部桥接失败 | [stage-errors.md](./stage-errors.md) | 四段式显式失败（`auth → context → write-gate → review`），零隐式身份兜底、零自动重放。 |
| 统计看板、日志拉取、AI 经营分析与汇报 | [bounded-query.md](./bounded-query.md) | 严格区分单页 `list` 与有界分片 `scan`，强制标注「官方实盘」与「派生估算」双口径。 |

## L0 / L1 / L2 渐进上下文加载规范

- **L0 索引路由**：先读取 [docs/contracts/index.yml](./index.yml)（或通过 `routeContractsByTrigger` 按触发词匹配），只定位与当前任务有关的契约与记忆条目，**不把未命中的全量细则塞进首屏上下文**。
- **L1 摘要筛选**：对于跨项目 Obsidian 记忆库 `memory/approved/`，运行 `npm run memory:index`（默认只读输出到标准输出，不写磁盘）生成 L0 摘要表；**空占位文件（如仅含只读声明的 `偏好.md` / `工作流.md`）在 L0 层直接标记跳过，无需展开 L2**。
- **L2 按需展开**：仅当 L0/L1 命中当前项目或任务边界时，才按需 `read_file` 读取具体契约或记忆正文；若需沉淀新索引提案，使用 `npm run memory:index -- --write-inbox` 仅向 `memory/inbox/` 写入待审草案，**严禁 Agent 直接修改 `memory/approved/`**。

## 代码落点

- 强类型契约与校验辅助：`lib/agent-native-contract.ts`
- L0 渐进索引与路由辅助：`lib/memory-index.ts`、`scripts/generate-memory-index.mjs`
- 单元测试：`tests/agent-native-contract.test.ts`、`tests/memory-index.test.ts`

## 与冻结安全内核的关系

本目录仅规范**应用层契约与上下文传递方式**，不改变 `SECURITY.md` 与 `PROJECT_OVERVIEW.md` 已冻结的 4 条安全不变量（鉴权、写入闸门、完成权分离、可追溯证据），也不新增任何重型审批或测试配置。
