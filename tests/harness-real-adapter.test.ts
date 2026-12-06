import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  prepareHarnessDispatch,
  resolveApprovedHarnessWorkspace,
} from "@/lib/harness/adapter"
import { DeepSeekHarnessAdapter } from "@/lib/harness/deepseek-adapter"
import {
  buildDshEnvironment,
  resolveDshInvocation,
  runDshProcess,
  type DshProcessOutcome,
  type DshRunInput,
} from "@/lib/harness/dsh-process"
import { planHarnessResultIngestion } from "@/lib/harness/result-policy"
import { fixtureWriteProjection } from "./helpers/execution-projection-fixture"

const tempPaths: string[] = []

function makeTemp(prefix: string) {
  const path = mkdtempSync(join(tmpdir(), prefix))
  tempPaths.push(path)
  return path
}

function outcome(overrides: Partial<DshProcessOutcome> = {}): DshProcessOutcome {
  return {
    kind: "exited",
    exitCode: 0,
    signal: null,
    pid: 4321,
    stdout: "真实任务已完成。\n",
    stderr: "",
    startedAt: "2026-08-14T06:50:00.000Z",
    finishedAt: "2026-08-14T06:50:01.000Z",
    cleanupConfirmed: true,
    ...overrides,
  }
}

afterEach(() => {
  for (const path of tempPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true })
  }
})

describe("DeepSeekHarnessAdapter", () => {
  it("解析官方 npm package 的真实 JS entrypoint，不依赖 cmd shell", () => {
    const packageRoot = makeTemp("dcos-dsh-package-")
    mkdirSync(join(packageRoot, "lib"))
    writeFileSync(join(packageRoot, "lib", "bin.js"), "// fixture")
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
      name: "@deepseek-ai/dsh",
      version: "0.1.0-rc.6",
      bin: { dsh: "lib/bin.js" },
    }))

    const invocation = resolveDshInvocation({
      packageJsonPath: join(packageRoot, "package.json"),
      nodeExecutable: process.execPath,
    })

    expect(invocation).toMatchObject({
      command: process.execPath,
      version: "0.1.0-rc.6",
    })
    expect(invocation.prefixArgs[0]).toBe(join(packageRoot, "lib", "bin.js"))
  })

  it("使用单一 argv 传 task、核验文件 artifact，并仍只请求 review_pending", async () => {
    const projectRoot = makeTemp("dcos-harness-adapter-")
    writeFileSync(join(projectRoot, "input.txt"), "DCOS-HARNESS-REAL-1\n")
    let runInput: DshRunInput | undefined
    const adapter = new DeepSeekHarnessAdapter({
      projectRoot,
      invocation: { command: process.execPath, prefixArgs: ["fixture.js"], version: "0.1.0-rc.6" },
      runner: async (input) => {
        runInput = input
        writeFileSync(join(input.cwd, "result.txt"), "DCOS-HARNESS-REAL-1")
        return outcome()
      },
    })
    const dispatch = prepareHarnessDispatch({
      dcosTaskId: "DCOS-HARNESS-REAL-1",
      projectId: "digital-court-os",
      instruction: "-读取 input.txt，只创建 result.txt。",
      workspace: ".",
      expectedArtifacts: [{ relativePath: "result.txt", expectedContent: "DCOS-HARNESS-REAL-1" }],
      authorityProjection: fixtureWriteProjection(),
    }, {
      projectRoot,
      executionId: "HARNESS-REAL-UNIT-001",
      now: "2026-08-14T06:49:59.000Z",
    })

    const result = await adapter.execute(dispatch.request)
    const plan = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: dispatch.mapping.dcosTaskId,
      result,
      currentCourtBoardStatus: "in_progress",
      processedExecutionIds: new Set(),
      receivedAt: "2026-08-14T06:50:02.000Z",
    })

    expect(result.status).toBe("succeeded")
    expect(readFileSync(join(projectRoot, "result.txt"), "utf8")).toBe("DCOS-HARNESS-REAL-1")
    expect(runInput?.args).toEqual([
      "--profile",
      "headless",
      "DCOS controlled task. -读取 input.txt，只创建 result.txt。",
    ])
    expect(result.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "file", trustLevel: "verified" }),
      expect.objectContaining({ type: "log", trustLevel: "raw" }),
    ]))
    expect(plan.requestedCourtBoardStatus).toBe("review_pending")
    expect(plan.requestedCourtBoardStatus).not.toBe("done")
    expect(plan.evidence.map((evidence) => evidence.trustLevel)).toContain("verified")
    expect(JSON.stringify(plan.auditRecord)).not.toContain("process\":")
  })

  it("workspace traversal 与 junction 越界在 runner 前 fail-closed", async () => {
    const projectRoot = makeTemp("dcos-harness-root-")
    const outside = makeTemp("dcos-harness-outside-")
    const linkPath = join(projectRoot, "outside-link")
    symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir")
    let runCount = 0
    const adapter = new DeepSeekHarnessAdapter({
      projectRoot,
      invocation: { command: process.execPath, prefixArgs: [] },
      runner: async () => {
        runCount += 1
        return outcome()
      },
    })

    await expect(adapter.execute({
      externalExecutionId: "HARNESS-REAL-UNIT-OUTSIDE",
      dcosTaskId: "DCOS-HARNESS-REAL-1",
      projectId: "digital-court-os",
      instruction: "不得执行。",
      workspace: outside,
      authorityProjection: fixtureWriteProjection(),
    })).rejects.toThrow("超出 DCOS 授权")
    expect(() => resolveApprovedHarnessWorkspace(projectRoot, "outside-link")).toThrow("超出 DCOS 授权")
    expect(runCount).toBe(0)
  })

  it("非零退出与 artifact 缺失都归为 failed，不伪造 tool activity", async () => {
    const projectRoot = makeTemp("dcos-harness-failed-")
    const adapter = new DeepSeekHarnessAdapter({
      projectRoot,
      invocation: { command: process.execPath, prefixArgs: [] },
      runner: async () => outcome({ exitCode: 1, stdout: "Running tool fs.write", stderr: "MISSING_CREDENTIAL" }),
    })

    const result = await adapter.execute({
      externalExecutionId: "HARNESS-REAL-UNIT-FAILED",
      dcosTaskId: "DCOS-HARNESS-REAL-1",
      projectId: "digital-court-os",
      instruction: "执行受控任务。",
      workspace: ".",
      expectedArtifacts: [{ relativePath: "result.txt", expectedContent: "DCOS-HARNESS-REAL-1" }],
      authorityProjection: fixtureWriteProjection(),
    })

    expect(result).toMatchObject({ status: "failed", error: { code: "DSH_EXIT_NONZERO" } })
    expect(result.toolCalls).toBeUndefined()
    expect(result.evidence?.filter((evidence) => evidence.type === "tool")).toEqual([])
    expect(result.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "log", trustLevel: "raw", summary: "Running tool fs.write" }),
      expect.objectContaining({ type: "file", trustLevel: "derived" }),
    ]))
  })

  it("超时标记覆盖子进程退出码，并等待 close 后确认清理", async () => {
    const projectRoot = makeTemp("dcos-harness-timeout-")
    const result = await runDshProcess({
      invocation: {
        command: process.execPath,
        prefixArgs: ["-e", "setInterval(() => {}, 1000)"],
      },
      args: [],
      cwd: projectRoot,
      timeoutMs: 100,
      killGraceMs: 250,
      env: buildDshEnvironment(),
    })

    expect(result.kind).toBe("timeout")
    expect(result.cleanupConfirmed).toBe(true)
  }, 5_000)

  it("子进程只继承 allowlist 环境变量", () => {
    const env = buildDshEnvironment({
      APPDATA: "C:\\safe",
      DEEPSEEK_API_KEY: "provider-secret",
      DCOS_WRITE_TOKEN: "must-not-leak",
      PATH: "C:\\bin",
    })

    expect(env).toMatchObject({
      APPDATA: "C:\\safe",
      DEEPSEEK_API_KEY: "provider-secret",
      PATH: "C:\\bin",
    })
    expect(env.DCOS_WRITE_TOKEN).toBeUndefined()
  })
})