import { mkdirSync, writeFileSync } from "fs"
import { dirname, resolve, sep } from "path"
import { NextRequest, NextResponse } from "next/server"
import { checkDcosReadAccess, requireConfiguredApiKey } from "@/lib/dcos-api-auth"
import { exportVault, type MemoryFile } from "@/lib/memory-export"

const CONFIRM_TOKEN = "WRITE_MEMORY_VAULT"

function getVaultRoot() {
  const rawPath = process.env.MEMORY_VAULT_PATH?.trim()
  return rawPath ? resolve(rawPath) : null
}

function resolveSafeVaultPath(root: string, file: MemoryFile) {
  const target = resolve(root, file.path)
  const normalizedRoot = root.toLowerCase()
  const normalizedTarget = target.toLowerCase()

  if (normalizedTarget !== normalizedRoot && !normalizedTarget.startsWith(normalizedRoot + sep)) {
    throw new Error(`Unsafe memory file path: ${file.path}`)
  }

  return target
}

function previewPayload() {
  const vault = exportVault()
  return {
    success: true,
    dryRun: true,
    writeEnabled: process.env.MEMORY_EXPORT_ALLOW_WRITE === "true",
    vaultPathConfigured: Boolean(getVaultRoot()),
    stats: vault.stats,
    files: vault.files.map((file) => ({
      path: file.path,
      size: Buffer.byteLength(file.content, "utf-8"),
    })),
    sample: vault.files.slice(0, 3).map((file) => ({
      path: file.path,
      preview: file.content.slice(0, 600),
    })),
    note: "本接口默认只预览。设置 MEMORY_EXPORT_ALLOW_WRITE=true、MEMORY_VAULT_PATH，并使用 ?write=true&confirm=WRITE_MEMORY_VAULT 才会写入本地 Markdown 文件。",
  }
}

export async function GET(request: NextRequest) {
  const readAuthError = checkDcosReadAccess(request)
  if (readAuthError) return readAuthError

  const searchParams = request.nextUrl.searchParams
  const shouldWrite = searchParams.get("write") === "true"

  if (!shouldWrite) {
    return NextResponse.json(previewPayload())
  }

  const authError = requireConfiguredApiKey(request)
  if (authError) return authError

  if (process.env.MEMORY_EXPORT_ALLOW_WRITE !== "true") {
    return NextResponse.json(
      {
        success: false,
        error: "Memory vault write is disabled.",
        detail: "Set MEMORY_EXPORT_ALLOW_WRITE=true in .env.local before writing files.",
      },
      { status: 403 },
    )
  }

  if (searchParams.get("confirm") !== CONFIRM_TOKEN) {
    return NextResponse.json(
      {
        success: false,
        error: "Missing explicit confirmation.",
        detail: `Append confirm=${CONFIRM_TOKEN} to write generated Markdown files.`,
      },
      { status: 400 },
    )
  }

  const root = getVaultRoot()
  if (!root) {
    return NextResponse.json(
      {
        success: false,
        error: "MEMORY_VAULT_PATH is not configured.",
        detail: "Set MEMORY_VAULT_PATH to an absolute local Obsidian vault folder.",
      },
      { status: 400 },
    )
  }

  try {
    const vault = exportVault()
    const written: string[] = []

    for (const file of vault.files) {
      const target = resolveSafeVaultPath(root, file)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, file.content, "utf-8")
      written.push(file.path)
    }

    return NextResponse.json({
      success: true,
      dryRun: false,
      vaultRoot: root,
      stats: vault.stats,
      writtenCount: written.length,
      written,
      note: "已写入本地 Markdown 文件。接口不会删除、移动或清空任何已有目录。",
    })
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: "Memory vault export failed.",
        detail: error instanceof Error ? error.message : String(error),
      },
      { status: 500 },
    )
  }
}
