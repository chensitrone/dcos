import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { cpath } from "./helpers/authority-fixtures"
import type { CapabilityProjection } from "@/lib/execution-binding/projection"
import type { DshProcessOutcome, DshProcessRunner } from "@/lib/harness/dsh-process"
import type { HarnessExecutionRequest } from "@/lib/harness/types"
import { DeepSeekHarnessAdapter } from "@/lib/harness/deepseek-adapter"
import {
  auditHarnessToolCalls,
  checkHarnessArtifactScopes,
  HarnessEnforcementError,
  harnessToolCapability,
} from "@/lib/runtime-enforcement/harness"
import { ToolEnforcementEvidenceStore } from "@/lib/runtime-enforcement/evidence"

const NOW = () => new Date("2026-08-22T04:00:00.000Z")

function projection(overrides: Partial<CapabilityProjection> = {}): CapabilityProjection {
  return {
    version: "v1",
    authorityGrantId: "grant-harness-1",
    authorityDigest: "a".repeat(64),
    effectiveCapabilities: ["filesystem.read", "filesystem.write"],
    allowed: [
      { capability: "filesystem.read", allowedScopes: [{ kind: "directory", prefix: cpath("workspace/src") }] },
      { capability: "filesystem.write", allowedScopes: [{ kind: "directory", prefix: cpath("workspace/src") }] },
    ],
    deniedCapabilities: [],
    reason: "runtime-enforcement harness test",
    overlayRole: "defense-in-depth-narrowing",
    ...overrides,
  }
}

function outcome(): DshProcessOutcome {
  return {
    kind: "exited",
    exitCode: 0,
    stdout: "",
    stderr: "",
    pid: 123,
    startedAt: "2026-08-22T04:00:01.000Z",
    finishedAt: "2026-08-22T04:00:02.000Z",
    cleanupConfirmed: true,
    signal: null,
  }
}

function makeAdapter(projectRoot: string, runner: DshProcessRunner, enforcementRoot?: string) {
  return new DeepSeekHarnessAdapter({
    projectRoot,
    runner,
    invocation: { command: "dsh-test", prefixArgs: [] },
    ...(enforcementRoot ? { enforcementEvidenceRoot: enforcementRoot } : {}),
  })
}

function request(overrides: Partial<HarnessExecutionRequest> = {}): HarnessExecutionRequest {
  return {
    dcosTaskId: "TASK-HARNESS-RT-1",
    projectId: "digital-court-os",
    instruction: "use read_file",
    workspace: ".",
    externalExecutionId: "exec-harness-rt-1",
    authorityProjection: projection(),
    ...overrides,
  }
}

describe("runtime enforcement — harness integration", () => {
  it("1. real harness boundary: projection present + in-scope artifact → dsh spawns (tool path allowed)", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-rt-"))
    try {
      const { mkdir } = await import("node:fs/promises")
      await mkdir(join(root, "workspace", "src"), { recursive: true })
      const calls = { n: 0 }
      const runner: DshProcessRunner = async () => { calls.n += 1; return outcome() }
      const adapter = makeAdapter(root, runner)
      // no declared artifacts → pre-gate scope check trivially passes; dsh spawns
      const result = await adapter.execute(request())
      expect(result.status).toBe("succeeded")
      expect(calls.n).toBe(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("2. real harness boundary: out-of-scope artifact → DENY before spawn (tool invocation count = 0)", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-rt-"))
    try {
      const { mkdir } = await import("node:fs/promises")
      await mkdir(join(root, "workspace", "config"), { recursive: true })
      const calls = { n: 0 }
      const runner: DshProcessRunner = async () => { calls.n += 1; return outcome() }
      const adapter = makeAdapter(root, runner)
      const err1 = await adapter.execute(request({ expectedArtifacts: [{ relativePath: "workspace/config/x.ts" }] })).catch((e: unknown) => e)
      expect(err1).toBeInstanceOf(HarnessEnforcementError)
      expect((err1 as HarnessEnforcementError).code).toBe("ARTIFACT_SCOPE_DENIED")
      const err2 = await adapter.execute(request({ expectedArtifacts: [{ relativePath: "workspace/config/x.ts" }] })).catch((e: unknown) => e)
      expect((err2 as HarnessEnforcementError).code).toBe("ARTIFACT_SCOPE_DENIED")
      expect(calls.n).toBe(0)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("3. projection missing → DENY before spawn (tool invocation count = 0)", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-rt-"))
    try {
      const calls = { n: 0 }
      const runner: DshProcessRunner = async () => { calls.n += 1; return outcome() }
      const adapter = makeAdapter(root, runner)
      const req = request()
      delete req.authorityProjection
      const err = await adapter.execute(req).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(HarnessEnforcementError)
      expect((err as HarnessEnforcementError).code).toBe("AUTHORITY_PROJECTION_REQUIRED")
      expect(calls.n).toBe(0)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("4. capability mismatch: observed shell tool under read-only projection → DENIED evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-rt-"))
    try {
      const evidence = new ToolEnforcementEvidenceStore(root)
      const p = projection({
        allowed: [{ capability: "filesystem.read", allowedScopes: [{ kind: "directory", prefix: cpath("workspace/src") }] }],
        effectiveCapabilities: ["filesystem.read"],
      })
      const audit = await auditHarnessToolCalls({
        toolCalls: [{ name: "shell", summary: "exec" }],
        projection: p,
        executionId: "exec-harness-rt-1",
        runtimeId: "deepseek-harness",
        evidence,
        now: NOW(),
      })
      expect(audit.denied.length).toBe(1)
      expect(audit.denied[0]).toMatchObject({ toolName: "shell", capability: "process.execute", reason: "CAPABILITY_NOT_PROJECTED" })
      expect(audit.evidence[0].decision).toBe("DENIED")
      expect(audit.evidence[0].finalTruthAuthority).toBe(false)
      const files = await readdir(join(root, "tool-enforcement"))
      expect(files.length).toBe(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("5. capability mapping: read_file → filesystem.read; shell/pwsh → process.execute; unknown → null", () => {
    expect(harnessToolCapability("read_file")).toBe("filesystem.read")
    expect(harnessToolCapability("write_file")).toBe("filesystem.write")
    expect(harnessToolCapability("shell")).toBe("process.execute")
    expect(harnessToolCapability("pwsh")).toBe("process.execute")
    expect(harnessToolCapability("powershell")).toBe("process.execute")
    expect(harnessToolCapability("mystery_tool")).toBeNull()
  })

  it("6. bypass detection: write_file observed under read-only projection → DENIED + execution must fail (never upgraded)", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-rt-"))
    try {
      const evidence = new ToolEnforcementEvidenceStore(root)
      const p = projection({
        allowed: [{ capability: "filesystem.read", allowedScopes: [{ kind: "directory", prefix: cpath("workspace/src") }] }],
        effectiveCapabilities: ["filesystem.read"],
      })
      const audit = await auditHarnessToolCalls({
        toolCalls: [
          { name: "read_file", summary: "ok" },
          { name: "write_file", summary: "bypass attempt", status: "succeeded" },
        ],
        projection: p,
        executionId: "exec-harness-rt-1",
        runtimeId: "deepseek-harness",
        evidence,
        now: NOW(),
      })
      expect(audit.denied.length).toBe(1)
      expect(audit.denied[0].toolName).toBe("write_file")
      expect(audit.denied[0].capability).toBe("filesystem.write")
      // read_file allowed, write_file denied — both receipts, none upgraded
      const allowed = audit.evidence.find((e) => e.decision === "ALLOWED")
      const denied = audit.evidence.find((e) => e.decision === "DENIED")
      expect(allowed?.toolName).toBe("read_file")
      expect(denied?.toolName).toBe("write_file")
      for (const e of audit.evidence) {
        expect(e.evidenceType).toBe("supporting_runtime_receipt")
        expect(e.finalTruthAuthority).toBe(false)
      }
      expect((await readdir(join(root, "tool-enforcement"))).length).toBe(2)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("7. checkHarnessArtifactScopes: in-scope ok; out-of-scope + non-canonical fail closed", () => {
    const p = projection()
    expect(checkHarnessArtifactScopes({ projection: p, artifacts: [{ relativePath: "workspace/src/a.ts" }] })).toEqual([])
    expect(checkHarnessArtifactScopes({ projection: p, artifacts: [{ relativePath: "workspace/config/x.ts" }] }).length).toBe(1)
    expect(checkHarnessArtifactScopes({ projection: p, artifacts: [{ relativePath: "../escape.ts" }] }).length).toBe(1)
  })
})
