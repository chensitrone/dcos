import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { createReviewRuntimePaths } from "@/lib/review/runtime-paths"

describe("review runtime paths", () => {
  const created: string[] = []

  afterEach(async () => {
    await Promise.all(created.map((item) => rm(item, { recursive: true, force: true })))
    created.length = 0
  })

  it("uses an explicit DCOS_RUNTIME_DIR and keeps children inside it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dcos-review-runtime-"))
    created.push(root)
    const paths = createReviewRuntimePaths({ DCOS_RUNTIME_DIR: root })
    expect(paths.root).toBe(path.resolve(root))
    expect(paths.context("session-1").startsWith(paths.root)).toBe(true)
    expect(paths.handoff("snapshot-1").startsWith(paths.root)).toBe(true)
  })

  it("rejects separators and traversal in runtime identifiers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dcos-review-runtime-"))
    created.push(root)
    const paths = createReviewRuntimePaths({ DCOS_RUNTIME_DIR: root })
    expect(() => paths.context("../escape")).toThrow("运行态标识非法")
    expect(() => paths.handoff("a/b")).toThrow("运行态标识非法")
  })

  it("rejects a symlinked managed directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dcos-review-runtime-"))
    const outside = await mkdtemp(path.join(tmpdir(), "dcos-review-outside-"))
    created.push(root, outside)
    await mkdir(path.join(root, "task-contexts"), { recursive: true })
    await rm(path.join(root, "task-contexts"), { recursive: true })
    await symlink(outside, path.join(root, "task-contexts"), "junction")
    const paths = createReviewRuntimePaths({ DCOS_RUNTIME_DIR: root })
    await expect(paths.ensureSafe()).rejects.toThrow("符号链接")
  })
})
