"use client"

import { useState } from "react"
import { Check, Copy, ExternalLink, Lightbulb, X } from "lucide-react"
import { DataTable } from "@/components/data-table"
import { PageHeader } from "@/components/page-header"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { getOfficialName, getProjectsForClient } from "@/lib/lookup"
import type { Project } from "@/lib/types"
import { ProjectWorkspaceCockpit } from "./project-workspace-cockpit"

const OBSERVATION_CATEGORIES = [
  { value: "pattern", label: "模式" },
  { value: "anomaly", label: "异常" },
  { value: "insight", label: "洞察" },
  { value: "risk", label: "风险" },
  { value: "opportunity", label: "机会" },
] as const

function BadgeList({ items }: { items: string[] }) {
  return (
    <div className="flex min-w-48 flex-wrap gap-1.5">
      {items.map((item) => (
        <Badge key={item} variant="secondary">
          {item}
        </Badge>
      ))}
    </div>
  )
}

function FanBoxButton({ project }: { project: Project }) {
  const [copied, setCopied] = useState(false)

  if (!project.projectLocalPath && !project.fanboxOpenUrl) return null

  const handleCopyPath = () => {
    const path = project.projectLocalPath || project.path
    navigator.clipboard.writeText(path).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {project.fanboxOpenUrl ? (
        <Button
          variant="outline"
          size="sm"
          onClick={() => window.open(project.fanboxOpenUrl, "_blank")}
          className="h-7 gap-1 border-amber-200 px-2 text-xs text-amber-700 hover:bg-amber-50"
        >
          <ExternalLink className="h-3 w-3" />
          用 FanBox 打开
        </Button>
      ) : null}
      <Button variant="ghost" size="sm" onClick={handleCopyPath} className="h-7 gap-1 px-2 text-xs">
        {copied ? <Check className="h-3 w-3 text-green-600" /> : <Copy className="h-3 w-3" />}
        {copied ? "已复制" : "复制路径"}
      </Button>
    </div>
  )
}

function ObservationModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const [category, setCategory] = useState<string>("insight")
  const [title, setTitle] = useState("")
  const [description, setDescription] = useState("")
  const [tags, setTags] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [result, setResult] = useState<"success" | "error" | null>(null)

  const handleSubmit = async () => {
    if (!title.trim() || !description.trim()) return
    setSubmitting(true)

    try {
      const res = await fetch("/api/observations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contributor_id: "tongtong",
          project_id: project.id,
          category,
          title: title.trim(),
          description: description.trim(),
          tags: tags
            .split(",")
            .map((tag) => tag.trim())
            .filter(Boolean),
        }),
      })

      if (res.ok) {
        setResult("success")
        setTimeout(onClose, 1500)
      } else {
        setResult("error")
      }
    } catch {
      setResult("error")
    }

    setSubmitting(false)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="mx-4 w-full max-w-md rounded-xl bg-white p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Lightbulb className="h-4 w-4 text-amber-500" />
            <h3 className="text-sm font-semibold">贡献观察 · {project.name}</h3>
          </div>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>

        {result === "success" ? (
          <div className="py-8 text-center text-sm text-green-600">观察已提交，已进入本地 World Model 演练层。</div>
        ) : (
          <div className="space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground">分类</label>
              <div className="flex flex-wrap gap-1.5">
                {OBSERVATION_CATEGORIES.map((item) => (
                  <button
                    key={item.value}
                    onClick={() => setCategory(item.value)}
                    className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                      category === item.value
                        ? "border-amber-300 bg-amber-100 text-amber-800"
                        : "border-transparent bg-muted text-muted-foreground hover:border-amber-200"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground">标题</label>
              <input
                type="text"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="你发现了什么？"
                className="w-full rounded-lg border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-300"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground">描述</label>
              <textarea
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="补充证据、背景和你认为值得沉淀的原因。"
                rows={3}
                className="w-full resize-none rounded-lg border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-300"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground">标签（逗号分隔）</label>
              <input
                type="text"
                value={tags}
                onChange={(event) => setTags(event.target.value)}
                placeholder="例如：DCxFB, World Model, 首次验证"
                className="w-full rounded-lg border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-300"
              />
            </div>

            {result === "error" ? <p className="text-xs text-red-500">提交失败，请检查输入后重试。</p> : null}

            <Button onClick={handleSubmit} disabled={submitting || !title.trim() || !description.trim()} className="w-full">
              {submitting ? "提交中..." : "提交观察"}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

export default function ProjectsPage() {
  const projects = getProjectsForClient()
  const [observationProject, setObservationProject] = useState<Project | null>(null)

  return (
    <>
      <PageHeader
        title="项目管理"
        description="维护纳入 Agent OS 的项目档案、技术栈、当前问题、禁止事项和关联 Agent。"
      />
      <ProjectWorkspaceCockpit projects={projects} />
      <DataTable
        rows={projects}
        getRowKey={(project) => project.id}
        columns={[
          { header: "项目名称", cell: (project) => <span className="font-medium">{project.name}</span> },
          { header: "项目路径", cell: (project) => <span className="text-xs text-muted-foreground">{project.path}</span> },
          { header: "类型", cell: (project) => project.type },
          { header: "阶段", cell: (project) => <Badge variant="outline">{project.phase}</Badge> },
          { header: "技术栈", cell: (project) => <BadgeList items={project.techStack} /> },
          { header: "当前问题", cell: (project) => project.currentIssues.join("；") },
          { header: "禁止事项", cell: (project) => project.prohibitions.join("；") },
          { header: "关联 Agent", cell: (project) => project.linkedAgents.map(getOfficialName).join("、") },
          {
            header: "操作",
            cell: (project) => (
              <div className="flex shrink-0 items-center gap-1.5">
                <FanBoxButton project={project} />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setObservationProject(project)}
                  className="h-7 gap-1 border-amber-200 px-2 text-xs text-amber-700 hover:bg-amber-50"
                >
                  <Lightbulb className="h-3 w-3" />
                  贡献观察
                </Button>
              </div>
            ),
          },
        ]}
      />
      {observationProject ? <ObservationModal project={observationProject} onClose={() => setObservationProject(null)} /> : null}
    </>
  )
}
