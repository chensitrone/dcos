import { basename, dirname, extname, relative, resolve, sep } from "path"
import { NextRequest, NextResponse } from "next/server"
import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import { getProjects } from "@/lib/data"
import type { ProjectWorkspaceEntry, ProjectWorkspaceSnapshot } from "@/lib/types"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type NodeFs = typeof import("node:fs")

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"])
const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx"])
const TEXT_EXTENSIONS = new Set([".txt", ".json", ".ts", ".tsx", ".js", ".jsx", ".css", ".scss", ".html", ".wxml", ".wxss", ".yaml", ".yml"])
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm"])
const SKIPPED_DIRECTORY_NAMES = new Set([".git", ".next", "node_modules", ".turbo", "dist", "build"])
const MAX_ENTRIES = 220
const MAX_ASSETS = 60
const MAX_ASSET_SCAN_DIRECTORIES = 80
const MAX_TEXT_PREVIEW_BYTES = 80_000

async function loadNodeFs(): Promise<NodeFs> {
  return import(/* turbopackIgnore: true */ "node:fs")
}

function projectRoot(projectId: string) {
  const project = getProjects().find((item) => item.id === projectId)
  if (!project) return null
  return {
    project,
    root: resolve(project.projectLocalPath || project.path),
  }
}

function isInsideRoot(root: string, target: string) {
  const normalizedRoot = root.toLowerCase()
  const normalizedTarget = target.toLowerCase()
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + sep)
}

function resolveProjectPath(root: string, relativePath: string | null) {
  const target = resolve(root, relativePath || ".")
  if (!isInsideRoot(root, target)) {
    throw new Error("路径越界，已被 Project Workspace 拦截。")
  }
  return target
}

function previewKind(fileName: string): ProjectWorkspaceEntry["previewKind"] {
  const ext = extname(fileName).toLowerCase()
  if (IMAGE_EXTENSIONS.has(ext)) return "image"
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown"
  if (TEXT_EXTENSIONS.has(ext)) return "text"
  if (VIDEO_EXTENSIONS.has(ext)) return "video"
  return "other"
}

function toEntry(fs: NodeFs, root: string, absolutePath: string): ProjectWorkspaceEntry {
  const stats = fs.statSync(absolutePath)
  const type = stats.isDirectory() ? "directory" : "file"
  const relativePath = relative(root, absolutePath).replace(/\\/g, "/")
  const ext = type === "file" ? extname(absolutePath).toLowerCase() : undefined

  return {
    name: basename(absolutePath),
    relativePath,
    type,
    extension: ext || undefined,
    size: stats.size,
    modifiedAt: stats.mtime.toISOString(),
    previewKind: type === "directory" ? "other" : previewKind(absolutePath),
  }
}

function sortEntries(a: ProjectWorkspaceEntry, b: ProjectWorkspaceEntry) {
  if (a.type !== b.type) return a.type === "directory" ? -1 : 1
  return a.name.localeCompare(b.name, "zh-Hans-CN")
}

function listDirectory(fs: NodeFs, root: string, current: string) {
  return fs.readdirSync(current)
    .map((name) => resolve(current, name))
    .filter((path) => {
      const stats = fs.statSync(path)
      return !stats.isDirectory() || !SKIPPED_DIRECTORY_NAMES.has(basename(path))
    })
    .map((path) => toEntry(fs, root, path))
    .sort(sortEntries)
    .slice(0, MAX_ENTRIES)
}

function collectAssets(fs: NodeFs, root: string, current: string) {
  const assets: ProjectWorkspaceEntry[] = []
  const stack = [current]
  let scannedDirectories = 0

  while (stack.length > 0 && assets.length < MAX_ASSETS && scannedDirectories < MAX_ASSET_SCAN_DIRECTORIES) {
    const dir = stack.shift()
    if (!dir) continue
    scannedDirectories += 1

    for (const name of fs.readdirSync(dir)) {
      const target = resolve(dir, name)
      const stats = fs.statSync(target)

      if (stats.isDirectory()) {
        if (!SKIPPED_DIRECTORY_NAMES.has(name) && assets.length < MAX_ASSETS) stack.push(target)
        continue
      }

      const entry = toEntry(fs, root, target)
      if (entry.previewKind === "image" || entry.previewKind === "video") {
        assets.push(entry)
      }
    }
  }

  return assets.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt)).slice(0, MAX_ASSETS)
}

function contentTypeFor(fileName: string) {
  const ext = extname(fileName).toLowerCase()
  if (ext === ".png") return "image/png"
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg"
  if (ext === ".gif") return "image/gif"
  if (ext === ".webp") return "image/webp"
  if (ext === ".svg") return "image/svg+xml"
  if (ext === ".mp4") return "video/mp4"
  if (ext === ".mov") return "video/quicktime"
  if (ext === ".webm") return "video/webm"
  return "application/octet-stream"
}

export async function GET(request: NextRequest) {
  const authError = checkDcosReadAccess(request)
  if (authError) return authError

  const fs = await loadNodeFs()
  const params = request.nextUrl.searchParams
  const projectId = params.get("projectId") || ""
  const mode = params.get("mode") || "list"
  const pathParam = params.get("path")

  const found = projectRoot(projectId)
  if (!found) {
    return NextResponse.json({ error: `Project ${projectId || "(empty)"} is not registered.` }, { status: 404 })
  }

  const { project, root } = found

  if (!fs.existsSync(root)) {
    return NextResponse.json(
      {
        error: "Project root does not exist on this machine.",
        projectId,
        rootPath: root,
      },
      { status: 404 },
    )
  }

  try {
    const target = resolveProjectPath(root, pathParam)
    if (!fs.existsSync(target)) {
      return NextResponse.json({ error: "Path not found.", path: pathParam || "." }, { status: 404 })
    }

    const stats = fs.statSync(target)

    if (mode === "raw") {
      if (!stats.isFile()) return NextResponse.json({ error: "Raw preview requires a file path." }, { status: 400 })
      const kind = previewKind(target)
      if (kind !== "image" && kind !== "video") {
        return NextResponse.json({ error: "Raw preview only supports image and video files." }, { status: 400 })
      }
      const bytes = fs.readFileSync(target)
      return new NextResponse(bytes, {
        headers: {
          "Content-Type": contentTypeFor(target),
          "Cache-Control": "no-store",
        },
      })
    }

    if (mode === "text") {
      if (!stats.isFile()) return NextResponse.json({ error: "Text preview requires a file path." }, { status: 400 })
      const kind = previewKind(target)
      if (kind !== "markdown" && kind !== "text") {
        return NextResponse.json({ error: "This file is not available for text preview." }, { status: 400 })
      }
      const buffer = fs.readFileSync(target)
      return NextResponse.json({
        path: relative(root, target).replace(/\\/g, "/"),
        truncated: buffer.byteLength > MAX_TEXT_PREVIEW_BYTES,
        content: buffer.subarray(0, MAX_TEXT_PREVIEW_BYTES).toString("utf-8"),
      })
    }

    const current = stats.isDirectory() ? target : dirname(target)
    const parent = current === root ? null : relative(root, dirname(current)).replace(/\\/g, "/") || ""
    const snapshot: ProjectWorkspaceSnapshot = {
      projectId: project.id,
      projectName: project.name,
      rootPath: root,
      currentPath: relative(root, current).replace(/\\/g, "/"),
      parentPath: parent,
      entries: listDirectory(fs, root, current),
      assetEntries: collectAssets(fs, root, current),
      readOnly: true,
      note: "Project Workspace Cockpit 当前为只读模式。它只读取已登记项目根目录，不执行命令，不写入文件。",
    }

    return NextResponse.json(snapshot)
  } catch (error) {
    return NextResponse.json(
      {
        error: "Project workspace request failed.",
        detail: error instanceof Error ? error.message : String(error),
      },
      { status: 400 },
    )
  }
}
