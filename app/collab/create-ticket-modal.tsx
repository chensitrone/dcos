"use client"

import { useState, type FormEvent } from "react"
import { Loader2, Plus, ShieldAlert, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { RegisteredAgent } from "@/lib/agent-hub-config"
import type { CourtBoardItem, CourtBoardProject } from "@/lib/types"

type Props = {
  open: boolean
  agents: RegisteredAgent[]
  onClose: () => void
  onCreated: (item: CourtBoardItem) => void
  onRequireOperatorAuth: (message: string) => void
}

const PROJECT_OPTIONS: Array<{ project: CourtBoardProject; projectId: string; label: string }> = [
  { project: "DCOS", projectId: "digital-court-os", label: "DCOS（治理系统）" },
  { project: "BeanLink", projectId: "beanlink", label: "业务应用（App A）" },
  { project: "BeanRecruit", projectId: "bean-recruit", label: "外部项目（App B）" },
  { project: "Career", projectId: "career", label: "个人成长（Career）" },
]

function buildClientTaskId(): string {
  const now = new Date()
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase()
  return `TASK-${stamp}-${suffix}`
}

export function CreateTicketModal({
  open,
  agents,
  onClose,
  onCreated,
  onRequireOperatorAuth,
}: Props) {
  const [projectIndex, setProjectIndex] = useState(0)
  const [targetAgentId, setTargetAgentId] = useState(
    agents.find((a) => a.role === "executor")?.id ?? agents[0]?.id ?? "antigravity-worker",
  )
  const [title, setTitle] = useState("")
  const [body, setBody] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!open) return null

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!title.trim() || !body.trim() || submitting) return
    setSubmitting(true)
    setError(null)

    const selectedProject = PROJECT_OPTIONS[projectIndex] ?? PROJECT_OPTIONS[0]!
    const taskId = buildClientTaskId()
    const nowIso = new Date().toISOString()

    const payload: CourtBoardItem = {
      id: taskId,
      threadId: `thread-${taskId.toLowerCase()}`,
      fromOfficialId: "human-lead",
      toOfficialId: targetAgentId || "works",
      type: "task",
      project: selectedProject.project,
      projectId: selectedProject.projectId,
      status: "open",
      title: title.trim(),
      body: body.trim(),
      nextAction: `已由工作台创建，指派给 ${targetAgentId} 领取执行。`,
      createdAt: nowIso,
      updatedAt: nowIso,
      comments: [],
    }

    try {
      const response = await fetch("/api/court-board", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      const json = (await response.json()) as { item?: CourtBoardItem; error?: string }
      if (response.status === 401) {
        onRequireOperatorAuth("新建工单需要操作员写入授权，请先输入口令登录。")
        setError("未通过操作员鉴权，请先在页面顶部完成登录。")
        return
      }
      if (!response.ok || !json.item) {
        setError(json.error ?? `建单失败（HTTP ${response.status}）`)
        return
      }
      setTitle("")
      setBody("")
      onCreated(json.item)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : "网络错误")
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="新建工单"
    >
      <div className="w-full max-w-lg rounded-lg border bg-background shadow-xl">
        <div className="flex items-center justify-between border-b px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Plus className="size-4 text-primary" />
            <h2 className="text-base font-semibold">新建工单</h2>
          </div>
          <Button type="button" size="icon" variant="ghost" onClick={onClose} aria-label="关闭新建工单弹窗">
            <X className="size-4" />
          </Button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-5 text-xs">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="create-ticket-project" className="block font-medium">归属项目</label>
              <select
                id="create-ticket-project"
                value={projectIndex}
                onChange={(e) => setProjectIndex(Number(e.target.value))}
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
              >
                {PROJECT_OPTIONS.map((opt, idx) => (
                  <option key={opt.projectId} value={idx}>{opt.label}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="create-ticket-agent" className="block font-medium">指派目标智能体</label>
              <select
                id="create-ticket-agent"
                value={targetAgentId}
                onChange={(e) => setTargetAgentId(e.target.value)}
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
              >
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name} ({agent.id})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="create-ticket-title" className="block font-medium">工单标题 *</label>
            <Input
              id="create-ticket-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="如：为订单导出接口补齐权限边界单测"
              className="h-9 text-xs"
              required
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="create-ticket-body" className="block font-medium">验收标准与范围约束 *</label>
            <textarea
              id="create-ticket-body"
              rows={4}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="明确验收条件、允许修改的目录范围与必需验证命令（typecheck / vitest）..."
              className="w-full rounded-md border border-input bg-background p-2.5 text-xs leading-5"
              required
            />
          </div>

          {error && (
            <p role="alert" className="flex items-center gap-1.5 text-red-700">
              <ShieldAlert className="size-3.5 shrink-0" />
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2 border-t pt-3">
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={submitting || !title.trim() || !body.trim()}>
              {submitting ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : <Plus className="mr-1 size-3.5" />}
              提交至待派发列
            </Button>
          </div>
        </form>
      </div>
    </div>
  )
}
