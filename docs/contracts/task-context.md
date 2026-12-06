# 无状态任务上下文快照契约（`DCOS_TASK_CONTEXT`）

## 核心原则

1. **废弃隐式全局“当前激活项目”**：多 Agent 并发调度多个本地项目时，禁止读写共享的“当前项目”文件来决定操作目标。
2. **显式不可变快照**：每次任务执行或 CLI/API 调用独立传入 4 字段最小快照（可经环境变量 `DCOS_TASK_CONTEXT` 或结构化参数传入）：

```json
{
  "projectId": "digital-court-os",
  "workspacePath": "/path/to/your/workspace",
  "actor": "codex",
  "mode": "read_only"
}
```

## 字段边界

- `projectId`：非空小写字母/数字/连字符标识（如 `digital-court-os`、`demo-workspace`）。
- `workspacePath`：已核实的绝对路径；切换项目必须构造新快照，不得就地覆盖已进行中的调用。
- `actor`：当前执行角色（`codex` / `hermes` / `reasonix` / `censor` / `operator`）。
- `mode`：`read_only` | `dry_run` | `authorized_write`；默认为只读，写操作须另行满足既有写入闸门。
- **凭证隔离**：`DCOS_TASK_CONTEXT` 严禁包含密钥、API Key、OAuth Token 或完整客户隐私数据。

## 校验入口

使用 `lib/agent-native-contract.ts` 的 `parseDcosTaskContext(raw)` 解析与校验；无效或缺失直接返回 `stage: "context"` 结构化错误，不回退到任意“最近一次项目”。
