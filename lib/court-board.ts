import type { CourtBoardDraft, CourtBoardHeartbeat, CourtBoardHeartbeatAction, CourtBoardItem } from "@/lib/types"

export type BoardViewFilter = "all" | "ready_to_claim" | "needs_human" | "convoy"
export const UNGROUPED_CONVOY_ID = "__ungrouped__"

export interface ConvoyGroup {
  convoyId: string
  label: string
  isNamed: boolean
  items: CourtBoardItem[]
  doneCount: number
  readyCount: number
  blockedCount: number
}

export function getUnresolvedBlockers(item: CourtBoardItem, allItems: readonly CourtBoardItem[]): string[] {
  const deps = item.blockedBy
  if (!deps || deps.length === 0) return []
  const byId = new Map(allItems.map((candidate) => [candidate.id, candidate]))
  const unresolved: string[] = []
  const seen = new Set<string>()
  for (const rawId of deps) {
    const depId = rawId.trim()
    if (!depId || seen.has(depId)) continue
    seen.add(depId)
    const depItem = byId.get(depId)
    if (!depItem || depItem.status !== "done") {
      unresolved.push(depId)
    }
  }
  return unresolved
}

export function isReadyToClaim(item: CourtBoardItem, allItems: readonly CourtBoardItem[]): boolean {
  return item.status === "open" && getUnresolvedBlockers(item, allItems).length === 0
}

export function filterBoardItemsByView(items: readonly CourtBoardItem[], view: BoardViewFilter): CourtBoardItem[] {
  if (view === "ready_to_claim") {
    return items.filter((item) => isReadyToClaim(item, items))
  }
  if (view === "needs_human") {
    return items.filter((item) => item.status === "needs_human")
  }
  if (view === "convoy") {
    return items.toSorted((left, right) => {
      const leftConvoy = left.convoyId?.trim() ?? ""
      const rightConvoy = right.convoyId?.trim() ?? ""
      if (Boolean(leftConvoy) !== Boolean(rightConvoy)) {
        return leftConvoy ? -1 : 1
      }
      if (leftConvoy !== rightConvoy) {
        return leftConvoy.localeCompare(rightConvoy)
      }
      const weightDiff = STATUS_WEIGHT[right.status] - STATUS_WEIGHT[left.status]
      if (weightDiff !== 0) return weightDiff
      return right.updatedAt.localeCompare(left.updatedAt)
    })
  }
  return [...items]
}

export function groupBoardItemsByConvoy(items: readonly CourtBoardItem[]): ConvoyGroup[] {
  const grouped = Object.groupBy(items, (item) => item.convoyId?.trim() || UNGROUPED_CONVOY_ID)
  return Object.entries(grouped)
    .map(([convoyId, groupItems]): ConvoyGroup => {
      const list = [...(groupItems ?? [])]
      const isNamed = convoyId !== UNGROUPED_CONVOY_ID
      const doneCount = list.filter((item) => item.status === "done").length
      const readyCount = list.filter((item) => isReadyToClaim(item, items)).length
      const blockedCount = list.filter(
        (item) => item.status === "blocked" || getUnresolvedBlockers(item, items).length > 0,
      ).length
      return {
        convoyId,
        label: isNamed ? convoyId : "未编组",
        isNamed,
        items: list,
        doneCount,
        readyCount,
        blockedCount,
      }
    })
    .toSorted((left, right) => {
      if (left.isNamed !== right.isNamed) return left.isNamed ? -1 : 1
      return left.convoyId.localeCompare(right.convoyId)
    })
}

const STATUS_WEIGHT: Record<CourtBoardItem["status"], number> = {
  needs_human: 6,
  review_pending: 5,
  open: 4,
  in_progress: 3,
  blocked: 2,
  done: 0,
}

function sortByUrgency(items: CourtBoardItem[]) {
  return [...items].sort((a, b) => {
    const weightDiff = STATUS_WEIGHT[b.status] - STATUS_WEIGHT[a.status]
    if (weightDiff !== 0) return weightDiff
    return b.updatedAt.localeCompare(a.updatedAt)
  })
}

function getFocusThreadId(items: CourtBoardItem[]) {
  return sortByUrgency(items.filter((item) => item.status !== "done"))[0]?.threadId ?? null
}

function formatItemLine(item: CourtBoardItem) {
  const task = item.linkedTaskId ? `，任务：${item.linkedTaskId}` : ""
  const nextAction = item.nextAction ? `，下一步：${item.nextAction}` : ""
  return `- [${item.status}] ${item.title}（${item.fromOfficialId} -> ${item.toOfficialId}，项目：${item.projectId}，线程：${item.threadId}${task}${nextAction}）`
}

function formatActionLine(action: CourtBoardHeartbeatAction) {
  return `- ${action.title}：${action.description}`
}

function createAction(item: CourtBoardItem): CourtBoardHeartbeatAction | null {
  if (item.status === "open") {
    return {
      id: `ACTION-${item.id}`,
      priority: "high",
      targetOfficialId: item.toOfficialId,
      title: "领取 open 工单",
      description: `${item.toOfficialId === "all" ? "相关官员" : item.toOfficialId} 应先领取「${item.title}」，领取后再进入执行。`,
      evidence: [`工单 ${item.id} 当前状态为 open`, `线程 ${item.threadId} 等待下一棒`],
      linkedBoardItemIds: [item.id],
    }
  }

  if (item.status === "blocked") {
    return {
      id: `ACTION-${item.id}`,
      priority: "medium",
      targetOfficialId: item.fromOfficialId,
      title: "解除阻塞或补充依赖",
      description: `「${item.title}」仍处于阻塞状态，本轮只记录依赖，不唤醒高成本 Agent。`,
      evidence: [`工单 ${item.id} 当前状态为 blocked`, item.nextAction ?? "缺少明确下一步"],
      linkedBoardItemIds: [item.id],
    }
  }

  if (item.status === "in_progress") {
    return {
      id: `ACTION-${item.id}`,
      priority: "low",
      targetOfficialId: item.toOfficialId,
      title: "等待执行结果回写",
      description: `「${item.title}」已经执行中，本轮不重复派发，避免空转和重复 token 消耗。`,
      evidence: [`工单 ${item.id} 当前状态为 in_progress`],
      linkedBoardItemIds: [item.id],
    }
  }

  if (item.status === "review_pending") {
    return {
      id: `ACTION-${item.id}`,
      priority: "high",
      targetOfficialId: "censorate",
      title: "御史台审查待收单交付",
      description: `「${item.title}」已提交审核，御史台应发「审核」评论给出通过/打回/升级裁决后收单。`,
      evidence: [`工单 ${item.id} 当前状态为 review_pending`, "收单（done）需要「审核·通过」评论"],
      linkedBoardItemIds: [item.id],
    }
  }

  return null
}

export function calculateCourtBoardHeartbeat(items: CourtBoardItem[], now = new Date()): CourtBoardHeartbeat {
  const unresolved = items.filter((item) => item.status !== "done")
  const humanApprovals = sortByUrgency(items.filter((item) => item.status === "needs_human"))
  const actions = sortByUrgency(unresolved)
    .map(createAction)
    .filter((action): action is CourtBoardHeartbeatAction => Boolean(action))

  const focusThreadId = getFocusThreadId(items)
  const openCount = items.filter((item) => item.status === "open").length
  const blockedCount = items.filter((item) => item.status === "blocked").length
  const reviewPendingCount = items.filter((item) => item.status === "review_pending").length

  return {
    generatedAt: now.toISOString(),
    mode: "dry-run",
    focusThreadId,
    summary: `本轮发现 ${unresolved.length} 条未结工单，其中 ${openCount} 条待领取、${reviewPendingCount} 条待审核、${blockedCount} 条阻塞、${humanApprovals.length} 条待朱批。建议先处理最高优先级线程，再决定是否进入自动心跳。`,
    actions: actions.slice(0, 6),
    humanApprovals,
    constraints: [
      "dry-run 只生成建议，不自动修改 court_board.json。",
      "不自动调用 Codex、Hermes、Claude Code 或任何真实 Agent。",
      "高成本、对外发布、动核心的事项必须停在待朱批。",
    ],
    nextWakeup: "手动确认后再启动下一轮；暂不启用常驻轮询。",
  }
}

/** 端点级规范时间戳：秒级 + +08:00（与 comment 端点一致的唯一实现）。 */
export function toIsoSecondsBeijing(date: Date = new Date()) {
  const beijingTime = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  return `${beijingTime.toISOString().slice(0, 19)}+08:00`
}

export const HEARTBEAT_ROLE = "中书省/宰相心跳"

/** 把心跳结果整理成一条可读的建议评论正文（dry-run 语义，仅建议不驱动）。 */
export function buildHeartbeatSuggestion(heartbeat: CourtBoardHeartbeat): string {
  const actionLines = heartbeat.actions.length
    ? heartbeat.actions.map((action) => `- [${action.priority}] ${action.title}：${action.description}`).join("\n")
    : "- 本轮无可执行建议。"
  return [
    "[宰相心跳 dry-run 定时巡检]",
    "",
    heartbeat.summary,
    "",
    "本轮建议：",
    actionLines,
    "",
    "本评论由定时心跳自动生成，只作建议、不改状态、不唤醒任何真实 Agent。",
  ].join("\n")
}

/** 同日幂等：焦点工单当天已有心跳建议则不再追加，防止重复触发刷屏。 */
export function hasHeartbeatSuggestionOn(comments: CourtBoardItem["comments"], dayPrefix: string): boolean {
  return (comments ?? []).some(
    (comment) => comment.role === HEARTBEAT_ROLE && comment.type === "建议" && comment.ts.startsWith(dayPrefix),
  )
}

export function calculateCourtBoardDraft(
  items: CourtBoardItem[],
  heartbeat: CourtBoardHeartbeat,
  now = new Date(),
): CourtBoardDraft {
  const generatedAt = now.toISOString()
  const unresolved = sortByUrgency(items.filter((item) => item.status !== "done"))
  const delivered = sortByUrgency(items.filter((item) => item.status === "done")).slice(0, 8)
  const focusItems = heartbeat.focusThreadId ? items.filter((item) => item.threadId === heartbeat.focusThreadId) : []

  const chronicleMarkdown = [
    "# 议事厅起居注草稿",
    "",
    `- 生成时间：${generatedAt}`,
    "- 生成方式：本地规则生成草稿，只用于复制整理；不会自动写入 .hermes / SOUL / 知识库。",
    `- 本轮焦点：${heartbeat.focusThreadId ?? "无"}`,
    "",
    "## 本轮摘要",
    "",
    heartbeat.summary,
    "",
    "## 焦点线程",
    "",
    focusItems.length ? focusItems.map(formatItemLine).join("\n") : "- 本轮没有明确焦点线程。",
    "",
    "## 未结工单",
    "",
    unresolved.length ? unresolved.map(formatItemLine).join("\n") : "- 当前没有未结工单。",
    "",
    "## 已交付记录",
    "",
    delivered.length ? delivered.map(formatItemLine).join("\n") : "- 当前没有已交付记录。",
    "",
    "## 下一轮建议",
    "",
    heartbeat.actions.length ? heartbeat.actions.map(formatActionLine).join("\n") : "- 暂无可执行建议，等待中书令确认。",
    "",
    "## 安全约束",
    "",
    heartbeat.constraints.map((item) => `- ${item}`).join("\n"),
    "",
    `## 下一次唤醒`,
    "",
    heartbeat.nextWakeup,
  ].join("\n")

  const decisionMarkdown = [
    "# 待朱批决策草稿",
    "",
    `- 生成时间：${generatedAt}`,
    "- 生成方式：本地规则生成草稿；中书令确认前不代表正式决策。",
    "",
    heartbeat.humanApprovals.length
      ? heartbeat.humanApprovals
          .map((item, index) =>
            [
              `## DECISION-CANDIDATE-${String(index + 1).padStart(3, "0")}`,
              "",
              `- 事项：${item.title}`,
              `- 关联工单：${item.id}`,
              `- 关联线程：${item.threadId}`,
              `- 关联项目：${item.projectId}`,
              `- 背景：${item.body}`,
              `- 建议动作：${item.nextAction ?? "请中书令补充最终裁决。"}`,
              `- 证据：工单状态为 ${item.status}，已停在待朱批队列。`,
              "- 决策人：中书令",
              "- 状态：待朱批",
            ].join("\n"),
          )
          .join("\n\n")
      : "## 本轮无待朱批事项\n\n- 当前没有需要中书令拍板的议事厅工单。",
  ].join("\n")

  return {
    generatedAt,
    chronicleMarkdown,
    decisionMarkdown,
    combinedMarkdown: `${chronicleMarkdown}\n\n---\n\n${decisionMarkdown}`,
  }
}
