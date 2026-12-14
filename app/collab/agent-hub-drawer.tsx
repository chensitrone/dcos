"use client"

import { useState, type FormEvent } from "react"
import { Bot, Check, ClipboardCopy, Loader2, Plug, Plus, ShieldAlert, X } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  AGENT_HARNESS_MODE_LABELS,
  AGENT_ROLE_LABELS,
  generateAgentConfigYaml,
  generateMcpConfigJson,
  resolveAgentHarnessMode,
  type AgentHarnessMode,
  type AgentRoleCategory,
  type RegisteredAgent,
} from "@/lib/agent-hub-config"

type Props = {
  open: boolean
  agents: RegisteredAgent[]
  codexAvailable: boolean
  onClose: () => void
  onAgentsChange: (agents: RegisteredAgent[]) => void
  onRequireOperatorAuth: (message: string) => void
  onToast: (message: string) => void
}

const ROLE_OPTIONS: Array<{ value: AgentRoleCategory; label: string }> = [
  { value: "executor", label: "执行（executor）" },
  { value: "reviewer", label: "审校（reviewer / 只读）" },
  { value: "ops", label: "运维（ops / 记忆巡检）" },
  { value: "strategist", label: "参谋（strategist / 派发）" },
]

const HARNESS_MODE_OPTIONS: Array<{ value: AgentHarnessMode; label: string }> = [
  { value: "guided", label: "Guided（分步强约束 — 本地/中档模型默认）" },
  { value: "thin", label: "Thin（极简文件索引 — 旗舰强模型）" },
]

export function AgentHubDrawer({
  open,
  agents,
  codexAvailable,
  onClose,
  onAgentsChange,
  onRequireOperatorAuth,
  onToast,
}: Props) {
  const [showAddForm, setShowAddForm] = useState(false)
  const [name, setName] = useState("")
  const [customId, setCustomId] = useState("")
  const [role, setRole] = useState<AgentRoleCategory>("executor")
  const [harnessMode, setHarnessMode] = useState<AgentHarnessMode>("guided")
  const [forceHold, setForceHold] = useState(true)
  const [description, setDescription] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  if (!open) return null

  async function copySnippet(key: string, text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      onToast(`已复制 ${label}`)
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 2000)
    } catch {
      onToast("剪贴板写入失败，请检查浏览器权限。")
    }
  }

  async function handleRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!name.trim() || submitting) return
    setSubmitting(true)
    setFormError(null)
    try {
      const response = await fetch("/api/collab/agents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(customId.trim() ? { id: customId.trim() } : {}),
          name: name.trim(),
          role,
          harnessMode,
          forceHold,
          description: description.trim() || undefined,
        }),
      })
      const json = (await response.json()) as {
        ok?: boolean
        agents?: RegisteredAgent[]
        agent?: RegisteredAgent
        error?: string
      }
      if (response.status === 401) {
        onRequireOperatorAuth("接入新智能体需要操作员写入授权，请先输入口令登录。")
        setFormError("未通过操作员鉴权，请先在页面顶部完成登录。")
        return
      }
      if (!response.ok || !json.ok || !json.agents) {
        setFormError(json.error ?? `接入失败（HTTP ${response.status}）`)
        return
      }
      onAgentsChange(json.agents)
      setName("")
      setCustomId("")
      setDescription("")
      setHarnessMode("guided")
      setForceHold(true)
      setShowAddForm(false)
      onToast(`已接入智能体：${json.agent?.name ?? name.trim()}`)
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "网络错误")
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/40"
      role="dialog"
      aria-modal="true"
      aria-label="智能体接入中心（Agent Hub）"
    >
      <div className="flex h-full w-full max-w-xl flex-col border-l bg-background shadow-xl">
        <div className="flex items-center justify-between border-b px-5 py-4">
          <div className="flex items-center gap-2">
            <Plug className="size-4 text-primary" />
            <div>
              <h2 className="text-base font-semibold">智能体接入（Agent Hub）</h2>
              <p className="text-xs text-muted-foreground">
                管理本地协作智能体身份绑定、Hold 策略，并一键生成 MCP / YAML 接入配置。
              </p>
            </div>
          </div>
          <Button type="button" size="icon" variant="ghost" onClick={onClose} aria-label="关闭智能体接入抽屉">
            <X className="size-4" />
          </Button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              已登记智能体（{agents.length}）
            </span>
            <Button
              type="button"
              size="sm"
              variant={showAddForm ? "outline" : "default"}
              onClick={() => {
                setShowAddForm((prev) => !prev)
                setFormError(null)
              }}
            >
              <Plus className="mr-1 size-3.5" />
              {showAddForm ? "收起表单" : "接入新智能体"}
            </Button>
          </div>

          {showAddForm && (
            <form onSubmit={handleRegister} className="space-y-3 rounded-lg border bg-muted/30 p-4 text-xs">
              <div className="font-semibold text-foreground">新增本地智能体</div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="agent-hub-name" className="block font-medium">名称 *</label>
                  <Input
                    id="agent-hub-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="如：Claude Code 审校端"
                    className="h-8 text-xs"
                    required
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="agent-hub-id" className="block font-medium">标识 ID（可选）</label>
                  <Input
                    id="agent-hub-id"
                    value={customId}
                    onChange={(e) => setCustomId(e.target.value)}
                    placeholder="如：claude-reviewer-01"
                    className="h-8 font-mono text-xs"
                  />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="agent-hub-role" className="block font-medium">角色权限</label>
                  <select
                    id="agent-hub-role"
                    value={role}
                    onChange={(e) => setRole(e.target.value as AgentRoleCategory)}
                    className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                  >
                    {ROLE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
                <div className="flex items-end pb-1">
                  <label className="flex cursor-pointer items-center gap-2 font-medium">
                    <input
                      type="checkbox"
                      checked={forceHold}
                      onChange={(e) => setForceHold(e.target.checked)}
                      className="size-4 accent-primary"
                    />
                    写操作默认强制进 Hold 队列
                  </label>
                </div>
              </div>
              <div className="space-y-1">
                <label htmlFor="agent-hub-harness-mode" className="block font-medium">模型分层策略（Harness Mode）</label>
                <select
                  id="agent-hub-harness-mode"
                  value={harnessMode}
                  onChange={(e) => setHarnessMode(e.target.value as AgentHarnessMode)}
                  className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
                >
                  {HARNESS_MODE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="agent-hub-desc" className="block font-medium">职责说明（可选）</label>
                <Input
                  id="agent-hub-desc"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="说明该智能体负责的仓库范围或治理边界"
                  className="h-8 text-xs"
                />
              </div>
              {formError && (
                <p role="alert" className="flex items-center gap-1.5 text-red-700">
                  <ShieldAlert className="size-3.5 shrink-0" />
                  {formError}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={() => setShowAddForm(false)}>
                  取消
                </Button>
                <Button type="submit" size="sm" disabled={submitting || !name.trim()}>
                  {submitting ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : null}
                  保存并生成配置
                </Button>
              </div>
            </form>
          )}

          <div className="space-y-3">
            {agents.map((agent) => {
              const jsonKey = `${agent.id}:json`
              const yamlKey = `${agent.id}:yaml`
              const isCodex = agent.id === "codex-reviewer"
              return (
                <div key={agent.id} className="space-y-2.5 rounded-lg border bg-card p-3.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Bot className="size-4 text-primary" />
                      <span className="font-semibold text-foreground">{agent.name}</span>
                      <span className="font-mono text-[11px] text-muted-foreground">{agent.id}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary">{AGENT_ROLE_LABELS[agent.role]}</Badge>
                      <Badge
                        variant="outline"
                        className={
                          resolveAgentHarnessMode(agent.harnessMode) === "thin"
                            ? "border-sky-300 bg-sky-50 text-sky-900"
                            : "border-slate-300 bg-slate-50 text-slate-800"
                        }
                      >
                        {AGENT_HARNESS_MODE_LABELS[resolveAgentHarnessMode(agent.harnessMode)]}
                      </Badge>
                      <Badge
                        variant="outline"
                        className={
                          agent.forceHold
                            ? "border-amber-300 bg-amber-50 text-amber-900"
                            : "border-emerald-300 bg-emerald-50 text-emerald-800"
                        }
                      >
                        {agent.forceHold ? "强制进 Hold" : "常规直通 + 高危挂起"}
                      </Badge>
                      {isCodex && (
                        <Badge variant="outline">
                          {codexAvailable ? "本地 CLI 就绪" : "未检测到 CLI"}
                        </Badge>
                      )}
                    </div>
                  </div>
                  <p className="text-muted-foreground">{agent.description}</p>
                  <div className="rounded bg-muted/50 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                    PINNED_ROLE={agent.pinnedRole} · PINNED_ACTOR_ID={agent.pinnedActorId}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() =>
                        void copySnippet(
                          jsonKey,
                          generateMcpConfigJson(agent),
                          `${agent.name} mcp_config.json`,
                        )
                      }
                    >
                      {copiedKey === jsonKey ? (
                        <Check className="mr-1 size-3 text-emerald-600" />
                      ) : (
                        <ClipboardCopy className="mr-1 size-3" />
                      )}
                      复制 mcp_config.json
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() =>
                        void copySnippet(
                          yamlKey,
                          generateAgentConfigYaml(agent),
                          `${agent.name} config.yaml`,
                        )
                      }
                    >
                      {copiedKey === yamlKey ? (
                        <Check className="mr-1 size-3 text-emerald-600" />
                      ) : (
                        <ClipboardCopy className="mr-1 size-3" />
                      )}
                      复制 config.yaml
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}
