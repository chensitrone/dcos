"use client"

import { useEffect, useMemo, useState } from "react"
import { ArrowUp, File, FileText, Folder, ImageIcon, Loader2, RefreshCw, ShieldCheck, Video } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import type { Project, ProjectWorkspaceEntry, ProjectWorkspaceSnapshot } from "@/lib/types"

type ProjectWorkspaceCockpitProps = {
  projects: Project[]
}

type TextPreview = {
  path: string
  content: string
  truncated: boolean
}

function formatSize(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

function entryIcon(entry: ProjectWorkspaceEntry) {
  if (entry.type === "directory") return <Folder className="size-4 text-amber-600" />
  if (entry.previewKind === "image") return <ImageIcon className="size-4 text-sky-600" />
  if (entry.previewKind === "video") return <Video className="size-4 text-violet-600" />
  if (entry.previewKind === "markdown" || entry.previewKind === "text") return <FileText className="size-4 text-slate-600" />
  return <File className="size-4 text-muted-foreground" />
}

function previewUrl(projectId: string, entry: ProjectWorkspaceEntry) {
  return `/api/project-workspace?projectId=${encodeURIComponent(projectId)}&mode=raw&path=${encodeURIComponent(entry.relativePath)}`
}

export function ProjectWorkspaceCockpit({ projects }: ProjectWorkspaceCockpitProps) {
  const workspaceProjects = useMemo(() => projects.filter((project) => project.projectLocalPath || project.path), [projects])
  const [projectId, setProjectId] = useState(workspaceProjects[0]?.id ?? "")
  const [currentPath, setCurrentPath] = useState("")
  const [snapshot, setSnapshot] = useState<ProjectWorkspaceSnapshot | null>(null)
  const [selectedEntry, setSelectedEntry] = useState<ProjectWorkspaceEntry | null>(null)
  const [textPreview, setTextPreview] = useState<TextPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const selectedProject = workspaceProjects.find((project) => project.id === projectId)

  const loadSnapshot = async (nextPath = currentPath) => {
    if (!projectId) return
    setLoading(true)
    setError(null)
    setTextPreview(null)

    try {
      const response = await fetch(`/api/project-workspace?projectId=${encodeURIComponent(projectId)}&path=${encodeURIComponent(nextPath)}`)
      const payload = await response.json()

      if (!response.ok) {
        setError(payload.error || "读取项目工作仓失败。")
        setSnapshot(null)
      } else {
        setSnapshot(payload)
        setCurrentPath(payload.currentPath || "")
        setSelectedEntry(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取项目工作仓失败。")
      setSnapshot(null)
    } finally {
      setLoading(false)
    }
  }

  const loadTextPreview = async (entry: ProjectWorkspaceEntry) => {
    setTextPreview(null)
    setError(null)
    try {
      const response = await fetch(`/api/project-workspace?projectId=${encodeURIComponent(projectId)}&mode=text&path=${encodeURIComponent(entry.relativePath)}`)
      const payload = await response.json()
      if (!response.ok) {
        setError(payload.error || "无法预览该文件。")
      } else {
        setTextPreview(payload)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法预览该文件。")
    }
  }

  const handleSelectEntry = (entry: ProjectWorkspaceEntry) => {
    if (entry.type === "directory") {
      void loadSnapshot(entry.relativePath)
      return
    }

    setSelectedEntry(entry)
    if (entry.previewKind === "markdown" || entry.previewKind === "text") {
      void loadTextPreview(entry)
    } else {
      setTextPreview(null)
    }
  }

  useEffect(() => {
    setCurrentPath("")
  }, [projectId])

  useEffect(() => {
    void loadSnapshot("")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  if (workspaceProjects.length === 0) {
    return null
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <CardTitle>Project Workspace Cockpit</CardTitle>
            <CardDescription>本地项目操作仓，只读浏览已登记项目目录、素材和关键文件。</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="gap-1">
              <ShieldCheck className="size-3" />
              Read-only
            </Badge>
            <select
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
              className="h-9 rounded-md border bg-background px-3 text-sm"
            >
              {workspaceProjects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
            <Button variant="outline" size="sm" onClick={() => loadSnapshot()} disabled={loading}>
              {loading ? <Loader2 className="mr-1 size-4 animate-spin" /> : <RefreshCw className="mr-1 size-4" />}
              刷新
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="grid gap-4">
        <div className="rounded-md border bg-muted/40 px-3 py-2 text-xs leading-6 text-muted-foreground">
          <div className="font-medium text-foreground">{selectedProject?.name}</div>
          <div className="break-all">{snapshot?.rootPath || selectedProject?.projectLocalPath || selectedProject?.path}</div>
          <div>{snapshot?.note || "只读模式，不写入文件，不执行命令。"}</div>
        </div>

        {error ? <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div> : null}

        <div className="grid gap-4 xl:grid-cols-[0.95fr_1.05fr]">
          <div className="rounded-md border">
            <div className="flex items-center justify-between border-b px-3 py-2">
              <div className="text-sm font-medium">文件仓 {snapshot?.currentPath ? `/ ${snapshot.currentPath}` : ""}</div>
              {snapshot?.parentPath !== null && snapshot ? (
                <Button variant="ghost" size="sm" onClick={() => loadSnapshot(snapshot.parentPath ?? "")}>
                  <ArrowUp className="mr-1 size-4" />
                  上级
                </Button>
              ) : null}
            </div>
            <div className="max-h-[520px] overflow-auto">
              {loading ? (
                <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  正在读取项目目录...
                </div>
              ) : null}
              {!loading && snapshot?.entries.length === 0 ? (
                <div className="p-4 text-sm text-muted-foreground">当前目录没有可展示文件。</div>
              ) : null}
              {snapshot?.entries.map((entry) => (
                <button
                  key={entry.relativePath || entry.name}
                  onClick={() => handleSelectEntry(entry)}
                  className="flex w-full items-center gap-3 border-b px-3 py-2 text-left text-sm hover:bg-muted/60"
                >
                  {entryIcon(entry)}
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  {entry.type === "file" ? <span className="shrink-0 text-xs text-muted-foreground">{formatSize(entry.size)}</span> : null}
                  <Badge variant="outline" className="shrink-0 text-[10px]">
                    {entry.type === "directory" ? "folder" : entry.previewKind}
                  </Badge>
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-4">
            <div className="rounded-md border">
              <div className="border-b px-3 py-2 text-sm font-medium">素材 / 截图墙</div>
              <div className="grid max-h-[260px] grid-cols-2 gap-3 overflow-auto p-3 sm:grid-cols-3 lg:grid-cols-4">
                {snapshot?.assetEntries.length === 0 ? (
                  <div className="col-span-full text-sm text-muted-foreground">未发现图片或视频素材。</div>
                ) : null}
                {snapshot?.assetEntries.map((entry) => (
                  <button
                    key={entry.relativePath}
                    onClick={() => setSelectedEntry(entry)}
                    className="group min-w-0 rounded-md border bg-background p-2 text-left hover:border-slate-300"
                  >
                    <div className="aspect-video overflow-hidden rounded bg-muted">
                      {entry.previewKind === "image" ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={previewUrl(projectId, entry)} alt={entry.name} className="h-full w-full object-cover" />
                      ) : (
                        <div className="flex h-full items-center justify-center">
                          <Video className="size-6 text-muted-foreground" />
                        </div>
                      )}
                    </div>
                    <div className="mt-2 truncate text-xs font-medium">{entry.name}</div>
                  </button>
                ))}
              </div>
            </div>

            <div className="rounded-md border">
              <div className="border-b px-3 py-2 text-sm font-medium">预览</div>
              <div className="min-h-[220px] p-3">
                {!selectedEntry ? <div className="text-sm text-muted-foreground">选择一个文件查看只读预览。</div> : null}
                {selectedEntry?.previewKind === "image" ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={previewUrl(projectId, selectedEntry)} alt={selectedEntry.name} className="max-h-[420px] w-full rounded-md border object-contain" />
                ) : null}
                {selectedEntry?.previewKind === "video" ? (
                  <video src={previewUrl(projectId, selectedEntry)} className="max-h-[420px] w-full rounded-md border" controls />
                ) : null}
                {(selectedEntry?.previewKind === "markdown" || selectedEntry?.previewKind === "text") && textPreview ? (
                  <div>
                    <div className="mb-2 flex flex-wrap items-center gap-2">
                      <Badge variant="outline">{textPreview.path}</Badge>
                      {textPreview.truncated ? <Badge variant="secondary">已截断预览</Badge> : null}
                    </div>
                    <pre className="max-h-[420px] overflow-auto rounded-md bg-slate-950 p-3 text-xs leading-6 text-slate-100">
                      {textPreview.content}
                    </pre>
                  </div>
                ) : null}
                {selectedEntry?.previewKind === "other" ? (
                  <div className="text-sm text-muted-foreground">
                    该文件暂不支持内嵌预览。你仍可在文件仓中查看名称、大小和位置。
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
