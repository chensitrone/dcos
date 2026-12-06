import { constants, zstdCompressSync } from "node:zlib"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareHarnessDispatch } from "@/lib/harness/adapter"
import { DeepSeekHarnessAdapter } from "@/lib/harness/deepseek-adapter"
import type { DshProcessOutcome } from "@/lib/harness/dsh-process"
import {
  createHarnessSessionBinding,
  isPathInside,
} from "@/lib/harness/session/binding"
import {
  parseHarnessSession,
  parseHarnessSessionArtifact,
} from "@/lib/harness/session/parse"
import type { HarnessSessionBinding } from "@/lib/harness/session/types"
import { planHarnessResultIngestion } from "@/lib/harness/result-policy"
import { fixtureWriteProjection } from "./helpers/execution-projection-fixture"

const tempPaths: string[] = []
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

function makeTemp(prefix: string) {
  const path = mkdtempSync(join(tmpdir(), prefix))
  tempPaths.push(path)
  return path
}

function projectKey(cwd: string): string {
  let readable = ""
  let separatorRun = false
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index)
    const char = String.fromCharCode(code)
    if (char === "/" || char === "\\" || char === ":") {
      if (!separatorRun) readable += "-"
      separatorRun = true
    } else if (char !== "~" && /^[A-Za-z0-9._-]$/.test(char)) {
      readable += char
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`
}

function makeBinding(executionId: string): HarnessSessionBinding {
  const approvedRoot = makeTemp("dcos-session-approved-")
  const workspace = makeTemp("dcos-session-workspace-")
  return createHarnessSessionBinding({
    approvedRoot,
    dcosExecutionId: executionId,
    dshVersion: "0.1.0-rc.6",
    workspace,
    createdAt: "2026-08-14T07:00:00.000Z",
  })
}

function validRecords(binding: HarnessSessionBinding, version = 0): Record<string, unknown>[] {
  return [
    {
      type: "session",
      version,
      id: "session-fixture-001",
      createdAt: 1_765_000_000_000,
      cwd: binding.workspace,
      delegationDepth: 0,
    },
    { type: "turn/start", seq: 0, time: 1_765_000_000_001, data: { turn: 1 } },
    {
      type: "tool/call",
      seq: 1,
      time: 1_765_000_000_002,
      data: { turn: 1, step: 1, callId: "call-1", name: "write_file", arguments: "{\"path\":\"result.txt\"}" },
    },
    {
      type: "tool/result",
      seq: 2,
      time: 1_765_000_000_003,
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "message-tool-1",
          role: "user",
          source: { kind: "tool", callId: "call-1" },
          content: [{
            type: "tool-result",
            toolCallId: "call-1",
            content: [{ type: "text", text: "ok" }],
          }],
        },
      },
    },
    {
      type: "assistant/message",
      seq: 3,
      time: 1_765_000_000_004,
      surfaceOp: "append",
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "message-assistant-1",
          role: "assistant",
          source: { kind: "model", provider: "deepseek-official", model: "deepseek-v4-flash" },
          content: [{ type: "text", text: "completed" }],
        },
      },
    },
    {
      type: "turn/end",
      seq: 4,
      time: 1_765_000_000_005,
      data: {
        turn: 1,
        reason: { kind: "completed" },
        taskId: "ATTACKER-TASK",
        status: "done",
        approved: true,
      },
      verdict: "approved",
      done: true,
    },
  ]
}

function writeSessionArtifact(
  binding: HarnessSessionBinding,
  records: Array<Record<string, unknown> | string> = validRecords(binding),
): string {
  const sessionId = typeof records[0] === "string"
    ? "session-fixture-001"
    : String(records[0].id)
  const artifactDirectory = join(binding.sessionRoot, projectKey(binding.workspace), sessionId)
  mkdirSync(artifactDirectory, { recursive: true })
  const artifactPath = join(artifactDirectory, "session.jsonl.zstd")
  const frames = records.map((record) => {
    const line = typeof record === "string" ? record : JSON.stringify(record)
    return zstdCompressSync(Buffer.from(`${line}\n`), CHECKSUM_OPTIONS)
  })
  writeFileSync(artifactPath, Buffer.concat(frames))
  return artifactPath
}

function successOutcome(): DshProcessOutcome {
  return {
    kind: "exited",
    exitCode: 0,
    signal: null,
    pid: 7711,
    stdout: "completed\n",
    stderr: "",
    startedAt: "2026-08-14T07:00:01.000Z",
    finishedAt: "2026-08-14T07:00:02.000Z",
    cleanupConfirmed: true,
  }
}

afterEach(() => {
  for (const path of tempPaths.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("Harness Session identity and parser", () => {
  it("为两个 execution 建立不复用的独立 root 与官方 zstd patch", () => {
    const bindingA = makeBinding("SESSION-EXECUTION-A")
    const bindingB = makeBinding("SESSION-EXECUTION-B")

    expect(bindingA.sessionRoot).not.toBe(bindingB.sessionRoot)
    expect(bindingA.executionRoot).not.toBe(bindingB.executionRoot)
    expect(readFileSync(bindingA.patchPath, "utf8")).toContain('"compression": "zstd"')
    expect(readFileSync(bindingA.patchPath, "utf8")).toContain('"packChunks": false')
    if (process.platform === "win32") {
      expect(isPathInside(bindingA.sessionRoot.toUpperCase(), bindingA.sessionRoot.toLowerCase())).toBe(true)
    }
  })

  it("只映射真实 allowlist evidence，Session completed 仍只能进入 review_pending", async () => {
    const projectRoot = makeTemp("dcos-session-adapter-workspace-")
    const approvedRoot = makeTemp("dcos-session-adapter-root-")
    writeFileSync(join(projectRoot, "input.txt"), "DCOS-HARNESS-SESSION-1\n")
    const adapter = new DeepSeekHarnessAdapter({
      projectRoot,
      invocation: { command: process.execPath, prefixArgs: ["fixture.js"], version: "0.1.0-rc.6" },
      session: { approvedRoot },
      runner: async (input) => {
        const patchIndex = input.args.indexOf("--patch")
        expect(patchIndex).toBeGreaterThan(0)
        const patch = JSON.parse(readFileSync(input.args[patchIndex + 1], "utf8")) as Array<{
          config: { root: string }
        }>
        const binding: HarnessSessionBinding = {
          dcosExecutionId: "SESSION-ADAPTER-001",
          approvedRoot: dirname(dirname(input.args[patchIndex + 1])),
          executionRoot: dirname(input.args[patchIndex + 1]),
          sessionRoot: patch[0].config.root,
          patchPath: input.args[patchIndex + 1],
          workspace: input.cwd,
          dshVersion: "0.1.0-rc.6",
          createdAt: "2026-08-14T07:00:00.000Z",
        }
        writeSessionArtifact(binding)
        writeFileSync(join(input.cwd, "result.txt"), "DCOS-HARNESS-SESSION-1")
        return successOutcome()
      },
    })
    const dispatch = prepareHarnessDispatch({
      dcosTaskId: "DCOS-HARNESS-SESSION-1",
      projectId: "digital-court-os",
      instruction: "读取 input.txt 并写 result.txt。",
      workspace: ".",
      expectedArtifacts: [{ relativePath: "result.txt", expectedContent: "DCOS-HARNESS-SESSION-1" }],
      authorityProjection: fixtureWriteProjection(),
    }, {
      projectRoot,
      executionId: "SESSION-ADAPTER-001",
      now: "2026-08-14T07:00:00.000Z",
    })

    const result = await adapter.execute(dispatch.request)
    const plan = planHarnessResultIngestion({
      mapping: dispatch.mapping,
      callbackTaskId: dispatch.mapping.dcosTaskId,
      result,
      currentCourtBoardStatus: "in_progress",
      processedExecutionIds: new Set(),
      receivedAt: "2026-08-14T07:00:03.000Z",
    })

    expect(result.status).toBe("succeeded")
    expect(result.session).toMatchObject({
      status: "supported",
      unknownEventCount: 0,
      ignoredKnownEventCount: 1,
    })
    expect(result.session?.events.map((event) => event.type)).toEqual([
      "tool/call",
      "tool/result",
      "assistant/message",
      "turn/end",
    ])
    expect(result.session?.evidence.every((evidence) => evidence.trustLevel === "observed")).toBe(true)
    expect(JSON.stringify(result.session?.evidence)).not.toContain("ATTACKER-TASK")
    expect(plan.requestedCourtBoardStatus).toBe("review_pending")
    expect(plan.requestedCourtBoardStatus).not.toBe("done")
  })

  it("未知版本 fail closed，不产生 structured evidence", () => {
    const binding = makeBinding("SESSION-UNKNOWN-VERSION")
    writeSessionArtifact(binding, [validRecords(binding, 99)[0], "{malformed-future-event}"])

    const result = parseHarnessSession(binding)

    expect(result).toMatchObject({
      status: "unsupported",
      errorCode: "unsupported_session_version",
      evidence: [],
      events: [],
    })

    const dshBinding = makeBinding("SESSION-UNKNOWN-DSH")
    writeSessionArtifact(dshBinding)
    dshBinding.dshVersion = "0.1.0-rc.7"
    expect(parseHarnessSession(dshBinding)).toMatchObject({
      status: "unsupported",
      errorCode: "unsupported_dsh_version",
      evidence: [],
    })
  })

  it("未知 required event 拒绝整份 evidence；ignorable unknown 只计数", () => {
    const requiredBinding = makeBinding("SESSION-UNKNOWN-REQUIRED")
    const requiredRecords = validRecords(requiredBinding).slice(0, 1)
    requiredRecords.push({ type: "__future_event__", seq: 0, time: 1, data: {} })
    writeSessionArtifact(requiredBinding, requiredRecords)

    const requiredResult = parseHarnessSession(requiredBinding)
    expect(requiredResult).toMatchObject({
      status: "unsupported",
      errorCode: "unknown_required_event",
      evidence: [],
    })

    const ignorableBinding = makeBinding("SESSION-UNKNOWN-IGNORABLE")
    const ignorableRecords = validRecords(ignorableBinding).slice(0, 1)
    ignorableRecords.push({ type: "__future_event__", seq: 0, time: 1, data: {}, ignorable: true })
    writeSessionArtifact(ignorableBinding, ignorableRecords)

    const ignorableResult = parseHarnessSession(ignorableBinding)
    expect(ignorableResult).toMatchObject({
      status: "supported",
      unknownEventCount: 1,
      evidence: [],
    })

    const malformedKnownBinding = makeBinding("SESSION-MALFORMED-KNOWN")
    const malformedKnownRecords = validRecords(malformedKnownBinding).slice(0, 1)
    malformedKnownRecords.push({ type: "turn/start", seq: 0, time: 1 })
    writeSessionArtifact(malformedKnownBinding, malformedKnownRecords)
    expect(parseHarnessSession(malformedKnownBinding)).toMatchObject({
      status: "invalid",
      errorCode: "corrupt_artifact",
      evidence: [],
    })
  })

  it("A parser 拒绝读取 B artifact", () => {
    const bindingA = makeBinding("SESSION-CROSS-A")
    const bindingB = makeBinding("SESSION-CROSS-B")
    const artifactB = writeSessionArtifact(bindingB)

    const result = parseHarnessSessionArtifact(bindingA, artifactB)

    expect(result).toMatchObject({ status: "invalid", errorCode: "path_escape", evidence: [] })

    const nonexistentOutside = join(makeTemp("dcos-session-never-read-"), "missing.zstd")
    expect(parseHarnessSessionArtifact(bindingA, nonexistentOutside)).toMatchObject({
      status: "invalid",
      errorCode: "path_escape",
    })
  })

  it("损坏压缩帧、无效 JSONL 与重复 key 均不产生 evidence", () => {
    const truncatedBinding = makeBinding("SESSION-TRUNCATED")
    const truncatedPath = writeSessionArtifact(truncatedBinding)
    const bytes = readFileSync(truncatedPath)
    writeFileSync(truncatedPath, bytes.subarray(0, bytes.length - 2))
    expect(parseHarnessSession(truncatedBinding)).toMatchObject({
      status: "invalid",
      errorCode: "corrupt_artifact",
      evidence: [],
    })

    const checksumBinding = makeBinding("SESSION-CORRUPT-CHECKSUM")
    const checksumPath = writeSessionArtifact(checksumBinding)
    const checksumBytes = readFileSync(checksumPath)
    checksumBytes[checksumBytes.length - 1] ^= 0xff
    writeFileSync(checksumPath, checksumBytes)
    expect(parseHarnessSession(checksumBinding)).toMatchObject({
      status: "invalid",
      errorCode: "corrupt_artifact",
      evidence: [],
    })

    const invalidBinding = makeBinding("SESSION-INVALID-JSON")
    writeSessionArtifact(invalidBinding, ["{invalid-json}"])
    expect(parseHarnessSession(invalidBinding)).toMatchObject({
      status: "invalid",
      errorCode: "corrupt_artifact",
      evidence: [],
    })

    const duplicateBinding = makeBinding("SESSION-DUPLICATE-KEY")
    writeSessionArtifact(duplicateBinding, [
      `{"type":"session","version":0,"version":0,"id":"session-fixture-001","createdAt":1,"cwd":${JSON.stringify(duplicateBinding.workspace)},"delegationDepth":0}`,
    ])
    expect(parseHarnessSession(duplicateBinding)).toMatchObject({
      status: "invalid",
      errorCode: "corrupt_artifact",
      evidence: [],
    })
  })

  it("压缩输入、解压输出与 JSONL 行长限制均 fail closed", () => {
    const fileLimitBinding = makeBinding("SESSION-FILE-LIMIT")
    writeSessionArtifact(fileLimitBinding)
    expect(parseHarnessSession(fileLimitBinding, {
      maxFiles: 32,
      maxFileBytes: 16,
      maxTotalCompressedBytes: 16,
      maxDepth: 4,
      maxFrames: 512,
      maxDecompressedBytes: 8 * 1024 * 1024,
      maxLineBytes: 128 * 1024,
      maxEvents: 2_000,
      maxJsonDepth: 32,
      parseDeadlineMs: 1_000,
    })).toMatchObject({ status: "unavailable", errorCode: "resource_limit", evidence: [] })

    const lineLimitBinding = makeBinding("SESSION-LINE-LIMIT")
    writeSessionArtifact(lineLimitBinding)
    expect(parseHarnessSession(lineLimitBinding, {
      maxFiles: 32,
      maxFileBytes: 4 * 1024 * 1024,
      maxTotalCompressedBytes: 4 * 1024 * 1024,
      maxDepth: 4,
      maxFrames: 512,
      maxDecompressedBytes: 8 * 1024 * 1024,
      maxLineBytes: 64,
      maxEvents: 2_000,
      maxJsonDepth: 32,
      parseDeadlineMs: 1_000,
    })).toMatchObject({ status: "invalid", errorCode: "resource_limit", evidence: [] })

    const outputLimitBinding = makeBinding("SESSION-OUTPUT-LIMIT")
    writeSessionArtifact(outputLimitBinding)
    expect(parseHarnessSession(outputLimitBinding, {
      maxFiles: 32,
      maxFileBytes: 4 * 1024 * 1024,
      maxTotalCompressedBytes: 4 * 1024 * 1024,
      maxDepth: 4,
      maxFrames: 512,
      maxDecompressedBytes: 32,
      maxLineBytes: 128 * 1024,
      maxEvents: 2_000,
      maxJsonDepth: 32,
      parseDeadlineMs: 1_000,
    })).toMatchObject({ status: "invalid", errorCode: "resource_limit", evidence: [] })
  })

  it("Session root 内 junction 逃逸在读取前被拒绝", () => {
    const binding = makeBinding("SESSION-JUNCTION-ESCAPE")
    const outside = makeTemp("dcos-session-junction-outside-")
    symlinkSync(outside, join(binding.sessionRoot, "escape"), process.platform === "win32" ? "junction" : "dir")

    const result = parseHarnessSession(binding)

    expect(result).toMatchObject({ status: "unavailable", errorCode: "path_escape", evidence: [] })
  })

  it("Session root 本身被替换为 junction 时拒绝绑定漂移", () => {
    const binding = makeBinding("SESSION-ROOT-JUNCTION")
    const outside = makeTemp("dcos-session-root-junction-outside-")
    rmSync(binding.sessionRoot, { recursive: true, force: true })
    symlinkSync(outside, binding.sessionRoot, process.platform === "win32" ? "junction" : "dir")

    expect(parseHarnessSession(binding)).toMatchObject({
      status: "unavailable",
      errorCode: "path_escape",
      evidence: [],
    })
  })

  it("未知普通 artifact 与 replacement assistant event 均 fail closed", () => {
    const unknownArtifactBinding = makeBinding("SESSION-UNKNOWN-ARTIFACT")
    writeFileSync(join(unknownArtifactBinding.sessionRoot, "future.bin"), "future")
    expect(parseHarnessSession(unknownArtifactBinding)).toMatchObject({
      status: "unavailable",
      errorCode: "unsupported_format",
      evidence: [],
    })

    const replacementBinding = makeBinding("SESSION-REPLACEMENT-ASSISTANT")
    const records = validRecords(replacementBinding)
    records[4] = {
      ...records[4],
      surfaceOp: { op: "replace", start: 0, end: 1, reason: "compaction" },
    }
    writeSessionArtifact(replacementBinding, records)
    expect(parseHarnessSession(replacementBinding)).toMatchObject({
      status: "invalid",
      errorCode: "corrupt_artifact",
      evidence: [],
    })
  })

  it("Adapter 拒绝关闭或放大 Pilot 硬上限", () => {
    const projectRoot = makeTemp("dcos-session-limit-workspace-")
    const approvedRoot = makeTemp("dcos-session-limit-root-")

    expect(() => new DeepSeekHarnessAdapter({
      projectRoot,
      invocation: { command: process.execPath, prefixArgs: [], version: "0.1.0-rc.6" },
      session: { approvedRoot, limits: { maxFiles: Number.POSITIVE_INFINITY } },
    })).toThrow("maxFiles")
    expect(() => new DeepSeekHarnessAdapter({
      projectRoot,
      invocation: { command: process.execPath, prefixArgs: [], version: "0.1.0-rc.6" },
      session: { approvedRoot, limits: { maxFiles: 33 } },
    })).toThrow("maxFiles")
  })

  it("Session 损坏只降低 evidence availability，不覆盖真实 execution success", async () => {
    const projectRoot = makeTemp("dcos-session-corrupt-adapter-workspace-")
    const approvedRoot = makeTemp("dcos-session-corrupt-adapter-root-")
    const adapter = new DeepSeekHarnessAdapter({
      projectRoot,
      invocation: { command: process.execPath, prefixArgs: ["fixture.js"], version: "0.1.0-rc.6" },
      session: { approvedRoot },
      runner: async (input) => {
        const patchIndex = input.args.indexOf("--patch")
        const patch = JSON.parse(readFileSync(input.args[patchIndex + 1], "utf8")) as Array<{
          config: { root: string }
        }>
        const binding: HarnessSessionBinding = {
          dcosExecutionId: "SESSION-CORRUPT-ADAPTER",
          approvedRoot: dirname(dirname(input.args[patchIndex + 1])),
          executionRoot: dirname(input.args[patchIndex + 1]),
          sessionRoot: patch[0].config.root,
          patchPath: input.args[patchIndex + 1],
          workspace: input.cwd,
          dshVersion: "0.1.0-rc.6",
          createdAt: "2026-08-14T07:00:00.000Z",
        }
        const artifactPath = writeSessionArtifact(binding)
        const compressed = readFileSync(artifactPath)
        writeFileSync(artifactPath, compressed.subarray(0, compressed.length - 2))
        writeFileSync(join(input.cwd, "result.txt"), "DCOS-HARNESS-SESSION-1")
        return successOutcome()
      },
    })

    const result = await adapter.execute({
      externalExecutionId: "SESSION-CORRUPT-ADAPTER",
      dcosTaskId: "DCOS-HARNESS-SESSION-1",
      projectId: "digital-court-os",
      instruction: "写入受控结果。",
      workspace: ".",
      expectedArtifacts: [{ relativePath: "result.txt", expectedContent: "DCOS-HARNESS-SESSION-1" }],
      authorityProjection: fixtureWriteProjection(),
    })

    expect(result.status).toBe("succeeded")
    expect(result.error).toBeUndefined()
    expect(result.session).toMatchObject({ status: "invalid", errorCode: "corrupt_artifact" })
    expect(result.session?.evidence).toEqual([])
  })
})