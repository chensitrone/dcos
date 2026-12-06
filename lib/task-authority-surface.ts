import type { CourtBoardItem, TaskStatus } from "@/lib/types"

export type TaskSurfaceSource = "local_demo" | "local_overlay" | "legacy_seed"

export type TaskSurfaceProvenance = {
  source: TaskSurfaceSource
  label: string
  detail: string
}

export type TaskSurfaceStatusExplanation = {
  label: string
  authorityNote: string
  authoritative: false
}

export function resolveTaskSurfaceProvenance(taskId: string, persistedLocally: boolean): TaskSurfaceProvenance {
  if (taskId.startsWith("LOCAL-TASK")) {
    return {
      source: "local_demo",
      label: "本地原型 · localStorage",
      detail: "浏览器本地任务；状态变更只作用于本地兼容层，不改变 Court Board。",
    }
  }

  if (persistedLocally) {
    return {
      source: "local_overlay",
      label: "本地覆盖 · localStorage",
      detail: "历史任务的浏览器本地副本；本地值会覆盖展示，但不会晋升为 Court Board 权威状态。",
    }
  }

  return {
    source: "legacy_seed",
    label: "历史种子 · data/tasks.json",
    detail: "历史/演示数据源；用于兼容展示，不代表当前 Court Board 治理状态。",
  }
}

export function explainTaskSurfaceStatus(status: TaskStatus, provenance: TaskSurfaceProvenance): TaskSurfaceStatusExplanation {
  if (provenance.source === "legacy_seed") {
    return {
      label: `历史状态：${status}`,
      authorityNote: "data/tasks.json 展示值；不是当前 Court Board 状态。",
      authoritative: false,
    }
  }

  return {
    label: `本地状态：${status}`,
    authorityNote:
      status === "已完成"
        ? "仅表示浏览器本地流程完成；不等于 Court Board done。"
        : "仅作用于浏览器本地兼容层；不改变 Court Board。",
    authoritative: false,
  }
}

export function linkedCourtBoardItems(taskId: string, items: CourtBoardItem[]): CourtBoardItem[] {
  return items
    .filter((item) => item.linkedTaskId === taskId)
    .sort((left, right) => left.id.localeCompare(right.id))
}
