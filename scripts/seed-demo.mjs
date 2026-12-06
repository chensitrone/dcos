#!/usr/bin/env node

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const DEFAULT_DEMO_DIR = path.join(REPO_ROOT, ".demo-data")

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex")
}

/**
 * Mirrors lib/mcp-bridge/governance.ts computeTaskResourceHash() exactly
 * so seeded Hold records pass real CAS verification on human approval.
 */
export function computeDemoTaskHash(item) {
  const canonical = JSON.stringify({
    id: item.id,
    status: item.status,
    updatedAt: item.updatedAt,
    claimedBy: item.claimedBy ?? null,
    claimedAt: item.claimedAt ?? null,
    title: item.title,
    body: item.body,
    nextAction: item.nextAction ?? null,
    blockedBy: item.blockedBy ?? [],
    lastReview: item.lastReview ?? null,
    commentsCount: item.comments?.length ?? 0,
    lastCommentTs: item.comments?.at(-1)?.ts ?? null,
    decisionApproval: item.decisionApproval ?? null,
  })
  return sha256Hex(canonical)
}

export function buildSanitizedDemoData() {
  const boardItems = [
    {
      id: "DEMO-DONE-001",
      threadId: "thread-demo-001",
      fromOfficialId: "secretariat",
      toOfficialId: "works",
      type: "task",
      project: "DCOS",
      projectId: "demo-workspace",
      status: "done",
      title: "建立跨进程文件锁与资源版本哈希基线",
      body: "验收标准：实现 withFileLock 原子锁与 SHA-256 expectedResourceHash 校验，单测全绿。",
      nextAction: "已由人工终审拍板结案（Done）。",
      claimedBy: "demo-executor-01",
      claimedAt: "2026-12-05T09:00:00+08:00",
      createdAt: "2026-12-05T08:30:00+08:00",
      updatedAt: "2026-12-05T10:15:00+08:00",
      lastReview: {
        verdict: "PASS",
        reasonCodes: [],
        findings: [],
        reviewerId: "demo-yushitai-01",
        reviewedAt: "2026-12-05T10:05:00+08:00",
        requiresHumanConfirmation: true,
      },
      comments: [
        {
          ts: "2026-12-05T10:05:00+08:00",
          role: "御史台",
          type: "审核",
          verdict: "通过",
          body: "【御史台只读审查：PASS】锁文件与哈希校验逻辑清晰，边界测试齐全。",
        },
        {
          ts: "2026-12-05T10:15:00+08:00",
          role: "中书令/demo-human",
          type: "审核",
          verdict: "通过",
          body: "【人工终审拍板：Approve → Done】核验通过，准予结案。",
        },
      ],
    },
    {
      id: "DEMO-READY-002",
      threadId: "thread-demo-002",
      fromOfficialId: "secretariat",
      toOfficialId: "works",
      type: "task",
      project: "DCOS",
      projectId: "demo-workspace",
      status: "open",
      blockedBy: ["DEMO-DONE-001"],
      title: "接入只读零延迟查询缓存与任务列表字段精简",
      body: "验收标准：dcos_list_unblocked_tasks 零延迟直通并返回 resourceHash 与 boardHash，不触发写锁。",
      nextAction: "前置依赖 DEMO-DONE-001 已完成，可由执行 Agent 通过 MCP 领单。",
      createdAt: "2026-12-05T10:20:00+08:00",
      updatedAt: "2026-12-05T10:20:00+08:00",
      comments: [],
    },
    {
      id: "DEMO-PROG-003",
      threadId: "thread-demo-003",
      fromOfficialId: "secretariat",
      toOfficialId: "works",
      type: "task",
      project: "DCOS",
      projectId: "demo-workspace",
      status: "in_progress",
      title: "补充多 Agent 并发写漂移（CAS）集成测试",
      body: "验收标准：模拟两个执行者持同一 resourceHash 并发提交，后者必须收到 RESOURCE_DRIFT_CONFLICT 且不覆盖前者。",
      nextAction: "执行 Agent 正在补充并发冲突用例，完成后提审。",
      claimedBy: "demo-executor-01",
      claimedAt: "2026-12-05T10:40:00+08:00",
      createdAt: "2026-12-05T10:30:00+08:00",
      updatedAt: "2026-12-05T10:40:00+08:00",
      comments: [
        {
          ts: "2026-12-05T10:40:00+08:00",
          role: "executor/demo-executor-01",
          type: "汇报",
          body: "[MCP 领单] 已领取 DEMO-PROG-003，进入测试编写阶段。",
        },
      ],
    },
    {
      id: "DEMO-SIGN-004",
      threadId: "thread-demo-004",
      fromOfficialId: "secretariat",
      toOfficialId: "works",
      type: "task",
      project: "DCOS",
      projectId: "demo-workspace",
      status: "needs_human",
      title: "隔离人类终审令牌（DCOS_HUMAN_SIGNOFF_TOKEN）并封堵通用写绕过",
      body: "验收标准：通用 DCOS_WRITE_TOKEN 调用 /api/collab/signoff、/api/collab/bridge-holds 或 POST /api/court-board (needs_human→done) 均被拒绝。",
      nextAction: "御史台只读审查已 PASS，等待中书令在 /collab 终审拍板结案（Done）。",
      claimedBy: "demo-executor-01",
      claimedAt: "2026-12-05T11:00:00+08:00",
      createdAt: "2026-12-05T10:50:00+08:00",
      updatedAt: "2026-12-05T11:30:00+08:00",
      lastReview: {
        verdict: "PASS",
        reasonCodes: [],
        findings: [],
        reviewerId: "demo-yushitai-01",
        reviewedAt: "2026-12-05T11:30:00+08:00",
        requiresHumanConfirmation: true,
      },
      comments: [
        {
          ts: "2026-12-05T11:30:00+08:00",
          role: "御史台",
          type: "审核",
          verdict: "通过",
          body: "【御史台只读审查：PASS（待人工最终确认）】\n审查人：demo-yushitai-01\n摘要：已验证物理隔离令牌与公共状态机拦截，无阻断性缺陷。\n结案闸门：等待人工最终确认，未自动标为 DONE。",
        },
      ],
    },
    {
      id: "DEMO-REVIEW-005",
      threadId: "thread-demo-005",
      fromOfficialId: "secretariat",
      toOfficialId: "censorate",
      type: "task",
      project: "DCOS",
      projectId: "demo-workspace",
      status: "review_pending",
      title: "收敛 /collab 与 /court-board 前后端字段契约",
      body: "验收标准：移除前端已废弃的审核评论下拉项，修复回环免登录态 401 请求风暴。",
      nextAction: "已提交交审，等待御史台只读审查（可使用下方 Dry-Run 演练）。",
      claimedBy: "demo-executor-02",
      claimedAt: "2026-12-05T11:40:00+08:00",
      createdAt: "2026-12-05T11:35:00+08:00",
      updatedAt: "2026-12-05T12:00:00+08:00",
      comments: [
        {
          ts: "2026-12-05T12:00:00+08:00",
          role: "executor/demo-executor-02",
          type: "汇报",
          body: "已完成前端表单对齐与懒加载改造，typecheck 与核心单测全部通过，申请御史台审查。",
        },
      ],
    },
  ]

  const memoryDraftFileName = "2026-12-05-demo-governance-note.md"
  const memoryDraftContent = [
    "---",
    '来源: "DEMO-SIGN-004"',
    "复现次数: 1",
    '建议归入: "governance.md"',
    '写入角色: "executor"',
    '写入者: "demo-executor-01"',
    "生成日期: 2026-12-05",
    "---",
    "",
    "# 多 Agent 写操作三态治理备忘（脱敏示例）",
    "",
    "只读操作零延迟直通；覆写已有草稿或高危状态变更默认挂起进入 Hold 队列，必须由人类持独立终审凭据确认或改参后放行。",
    "",
  ].join("\n")

  const memoryDraftHash = sha256Hex(Buffer.from(memoryDraftContent, "utf8"))
  const readyTaskHash = computeDemoTaskHash(boardItems[1])

  const bridgeHolds = [
    {
      holdId: "HOLD-DEMO-20261205-001",
      status: "pending_human",
      toolName: "dcos_write_memory_inbox",
      actor: { role: "executor", actorId: "demo-executor-01" },
      args: {
        role: "executor",
        actorId: "demo-executor-01",
        fileName: memoryDraftFileName,
        title: "多 Agent 写操作三态治理备忘（v2 拟覆写）",
        content: "拟补充：当 Hold 放行携带 patchedArgs 时，服务端必须重新校验全部 deny 边界与资源哈希。",
        source: "DEMO-SIGN-004",
        recurrenceCount: 2,
        suggestedApprovedFile: "governance.md",
      },
      reason: `目标记忆草稿 ${memoryDraftFileName} 已存在，覆写操作进入 Hold 队列等待人工确认或改参（演示：可在下方改参框输入 {"content":"人工审定后的最终正文"} 后放行）。`,
      resourceTarget: `memory/inbox/${memoryDraftFileName}`,
      expectedResourceHash: memoryDraftHash,
      createdAt: "2026-12-05T12:05:00+08:00",
      updatedAt: "2026-12-05T12:05:00+08:00",
    },
    {
      holdId: "HOLD-DEMO-20261205-002",
      status: "pending_human",
      toolName: "dcos_submit_review",
      actor: { role: "yushitai", actorId: "demo-yushitai-01" },
      args: {
        role: "yushitai",
        actorId: "demo-yushitai-01",
        reviewerId: "demo-yushitai-01",
        taskId: "DEMO-READY-002",
        verdict: "PASS",
        reasonCodes: [],
        findings: [],
        summary: "演示高危状态变更拦截：对未领取的 open 工单直接提交 PASS 审查，自动挂起等人类裁定。",
      },
      reason: "工单 DEMO-READY-002 当前状态为 open，对其执行审查状态变更属于高危操作，已进入 Hold 队列等待人工确认或改参。",
      resourceTarget: "court_board:DEMO-READY-002",
      expectedResourceHash: readyTaskHash,
      createdAt: "2026-12-05T12:10:00+08:00",
      updatedAt: "2026-12-05T12:10:00+08:00",
    },
  ]

  return {
    boardItems,
    memoryDraftFileName,
    memoryDraftContent,
    bridgeHolds,
  }
}

export async function seedDemoWorkspace(demoDir = DEFAULT_DEMO_DIR) {
  const resolvedDemoDir = path.resolve(demoDir)
  // Hard isolation safety guard: never allow seeding into the real data/ directory.
  const realDataDir = path.resolve(REPO_ROOT, "data")
  if (
    resolvedDemoDir === realDataDir ||
    resolvedDemoDir.startsWith(`${realDataDir}${path.sep}`)
  ) {
    throw new Error(`安全拦截：Demo 目录禁止指向真实运行态目录 ${realDataDir}`)
  }

  const boardPath = path.join(resolvedDemoDir, "court_board.json")
  const holdsPath = path.join(resolvedDemoDir, "bridge_holds.json")
  const agentsPath = path.join(resolvedDemoDir, "agents.json")
  const memoryInboxDir = path.join(resolvedDemoDir, "memory-inbox")

  const { boardItems, memoryDraftFileName, memoryDraftContent, bridgeHolds } = buildSanitizedDemoData()

  await fs.rm(resolvedDemoDir, { recursive: true, force: true })
  await fs.mkdir(memoryInboxDir, { recursive: true })
  await fs.writeFile(boardPath, `${JSON.stringify(boardItems, null, 2)}\n`, "utf8")
  await fs.writeFile(holdsPath, `${JSON.stringify(bridgeHolds, null, 2)}\n`, "utf8")
  await fs.writeFile(agentsPath, "[]\n", "utf8")
  await fs.writeFile(path.join(memoryInboxDir, memoryDraftFileName), memoryDraftContent, "utf8")

  return {
    demoDir: resolvedDemoDir,
    boardPath,
    holdsPath,
    agentsPath,
    memoryInboxDir,
    counts: {
      tasks: boardItems.length,
      needsHumanReadyForSignoff: boardItems.filter((i) => i.status === "needs_human").length,
      holds: bridgeHolds.length,
      memoryDrafts: 1,
    },
  }
}

async function startDemoServer() {
  const seeded = await seedDemoWorkspace()
  const port = String(process.env.DCOS_DEMO_PORT || "3000").trim()
  const writeToken = process.env.DCOS_DEMO_WRITE_TOKEN || "demo-operator-token-local-only"
  const humanSignoffToken = process.env.DCOS_DEMO_HUMAN_SIGNOFF_TOKEN || "demo-human-signoff-local-only"

  const banner = [
    "",
    "================================================================",
    "  Digital Court OS — 脱敏 Demo 演示模式 (DCOS_DEMO_MODE=1)",
    "================================================================",
    `  隔离数据目录 : ${seeded.demoDir}`,
    "  真实数据保护 : data/court_board.json & .env.local 零触碰",
    `  示例数据     : ${seeded.counts.tasks} 条工单 / ${seeded.counts.needsHumanReadyForSignoff} 条待拍板 / ${seeded.counts.holds} 条 Hold 挂起`,
    "",
    `  工作台 (/collab)      : http://127.0.0.1:${port}/collab`,
    `  工单明细 (/court-board): http://127.0.0.1:${port}/court-board`,
    "",
    `  演示用人类终审口令 (DCOS_HUMAN_SIGNOFF_TOKEN) : ${humanSignoffToken}`,
    `  演示用操作员口令   (DCOS_WRITE_TOKEN)         : ${writeToken}`,
    "================================================================",
    "",
  ].join("\n")
  process.stdout.write(banner)

  const nextBin = path.join(
    REPO_ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "next.cmd" : "next",
  )

  const child = spawn(nextBin, ["dev", "-H", "127.0.0.1", "-p", port], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: {
      ...process.env,
      DCOS_DEMO_MODE: "1",
      HOSTNAME: "127.0.0.1",
      DCOS_BOARD_PATH: seeded.boardPath,
      DCOS_BRIDGE_HOLDS_PATH: seeded.holdsPath,
      DCOS_AGENTS_PATH: seeded.agentsPath,
      DCOS_MEMORY_INBOX_DIR: seeded.memoryInboxDir,
      DCOS_ALLOW_JSON_WRITE: "true",
      DCOS_WRITE_TOKEN: writeToken,
      DCOS_HUMAN_SIGNOFF_TOKEN: humanSignoffToken,
    },
  })

  child.on("exit", (code) => {
    process.exit(code ?? 0)
  })
}

async function main() {
  const args = new Set(process.argv.slice(2))
  if (args.has("--start")) {
    await startDemoServer()
    return
  }
  const seeded = await seedDemoWorkspace()
  process.stdout.write(`${JSON.stringify({ ok: true, mode: "seed-only", ...seeded }, null, 2)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`[seed-demo] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
