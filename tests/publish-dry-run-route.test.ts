import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// DCOS-AUTH-XFF-HARDENING-1：dry-run 路由现在走 checkDcosWriteAccess（依赖 server-only）。
vi.mock("server-only", () => ({}))

import { POST } from "@/app/api/publish/dry-run/route"
import type { PublishDryRunRecord } from "@/lib/publish/types"

const tempDirs: string[] = []

async function createTempDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "dcos-publish-"))
  tempDirs.push(directory)
  return directory
}

async function createImageFile() {
  const directory = await createTempDirectory()
  const imagePath = path.join(directory, "menu image.png")
  await writeFile(imagePath, Buffer.from("fake-image"))
  return imagePath
}

function requestBody(imagePath: string, overrides: Record<string, unknown> = {}) {
  return {
    taskId: "Z-DC-001",
    taskStatus: "已完成",
    approvalSource: "client-local",
    platform: "xiaohongshu",
    contentType: "note",
    mode: "dry-run",
    accountAlias: "meichengfang_test",
    title: "夏日新品",
    note: "今日上新，欢迎到店。",
    images: [imagePath],
    tags: ["咖啡"],
    ...overrides,
  }
}

const OPERATOR_TOKEN = "operator-token"

function makeRequest(body: unknown) {
  return new NextRequest("http://localhost/api/publish/dry-run", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", "x-dcos-token": OPERATOR_TOKEN },
  })
}

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("POST /api/publish/dry-run", () => {
  beforeEach(() => {
    // DCOS-AUTH-XFF-HARDENING-1：dry-run 需显式凭据。
    vi.stubEnv("DCOS_WRITE_TOKEN", OPERATOR_TOKEN)
  })

  it("合法图片生成 dry-run-ready、参数数组和素材元数据", async () => {
    const imagePath = await createImageFile()
    const response = await POST(makeRequest(requestBody(imagePath)))
    const body = await response.json() as PublishDryRunRecord

    expect(response.status).toBe(200)
    expect(body.status).toBe("dry-run-ready")
    expect(body.args).toContain(imagePath)
    expect(body.imageChecks).toEqual([
      expect.objectContaining({ path: imagePath, size: 10 }),
    ])
    expect(body.commandPreview).toContain("menu image.png")
  })

  it("非 dry-run 模式在文件检查前返回 400", async () => {
    const imagePath = await createImageFile()
    const response = await POST(makeRequest(requestBody(imagePath, { mode: "execute" })))
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.status).toBe("validation-failed")
    expect(body.errors).toContain("模式只允许 dry-run。")
  })

  it("不存在的绝对图片路径返回 422", async () => {
    const directory = await createTempDirectory()
    const missingPath = path.join(directory, "missing-image.png")
    const response = await POST(makeRequest(requestBody(missingPath)))
    const body = await response.json()

    expect(response.status).toBe(422)
    expect(body.status).toBe("validation-failed")
    expect(body.errors).toContain("图片不存在或无法读取：" + missingPath)
  })

  it("目录路径不是可发布图片文件", async () => {
    const directory = await createTempDirectory()
    const response = await POST(makeRequest(requestBody(directory)))
    const body = await response.json()

    expect(response.status).toBe(422)
    expect(body.errors).toContain("图片路径不是普通文件：" + directory)
  })

  it("错误响应不泄露 Cookie、环境变量或堆栈", async () => {
    const response = await POST(makeRequest({ mode: "execute" }))
    const text = await response.text()

    expect(response.status).toBe(400)
    expect(text.toLowerCase()).not.toContain("cookie")
    expect(text).not.toContain("process.env")
    expect(text).not.toContain(" at ")
  })
})
