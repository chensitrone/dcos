import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
import { buildVerificationEnv } from "@/lib/review/runtime"

import { buildFinalReviewPrompt, COMPLETE_FINAL_REVIEW_PROMPT_LIMITS, type FinalReviewPromptContext } from "@/lib/final-review-prompt"
import { COMPLETE_REVIEW_DIFF_LIMITS } from "@/lib/git-diff"
import { parseReviewVerdict } from "@/lib/review/verdict"
import type { ReviewVerdict } from "@/lib/review/types"

const SNAPSHOT_ID = "DCOS-AUTO-REVIEW-1B-0123456789abcdef0123456789abcdef01234567"

const valid: ReviewVerdict = {
  schemaVersion: 1,
  snapshotId: SNAPSHOT_ID,
  verdict: "approved",
  summary: "证据与声明一致。",
  evidence: [{ file: "lib/value.ts", claim: "测试覆盖对应变更。" }],
  risks: [{ severity: "low", finding: "单进程限制已记录。" }],
  requiredFixes: [],
  suggestions: ["保持回归测试。"],
}

describe("strict review verdict", () => {
  it("accepts only the exact JSON contract for the expected snapshot", () => {
    expect(parseReviewVerdict(JSON.stringify(valid), SNAPSHOT_ID)).toEqual(valid)
  })

  it("rejects prose, arrays, unknown fields, wrong snapshots, and unknown verdicts", () => {
    expect(() => parseReviewVerdict("结论：approved", SNAPSHOT_ID)).toThrow("JSON")
    expect(() => parseReviewVerdict("[]", SNAPSHOT_ID)).toThrow("对象")
    expect(() => parseReviewVerdict(JSON.stringify({ ...valid, extra: true }), SNAPSHOT_ID)).toThrow("未知字段")
    expect(() => parseReviewVerdict(JSON.stringify({ ...valid, snapshotId: "OTHER" }), SNAPSHOT_ID)).toThrow("snapshotId")
    expect(() => parseReviewVerdict(JSON.stringify({ ...valid, verdict: "pass" }), SNAPSHOT_ID)).toThrow("verdict")
  })

  it("rejects explanatory prefixes even when followed by an otherwise valid verdict", () => {
    expect(() => parseReviewVerdict(`I will review the supplied evidence.\n${JSON.stringify(valid)}`, SNAPSHOT_ID)).toThrow("JSON")
  })

  it("accepts an omitted evidence file and rejects null or empty file values", () => {
    const omitted = { ...valid, evidence: [{ claim: "冻结机器检查记录。" }] }
    expect(parseReviewVerdict(JSON.stringify(omitted), SNAPSHOT_ID).evidence).toEqual([{ file: undefined, claim: "冻结机器检查记录。" }])
    for (const file of [null, ""]) {
      expect(() => parseReviewVerdict(JSON.stringify({ ...valid, evidence: [{ file, claim: "证据。" }] }), SNAPSHOT_ID)).toThrow("file")
    }
  })

  it.each(["requiredFixes", "suggestions"] as const)("keeps %s as an array of nonempty strings", (field) => {
    for (const item of [{ finding: "不能将对象建议当作字符串。" }, null, ""]) {
      expect(() => parseReviewVerdict(JSON.stringify({ ...valid, [field]: [item] }), SNAPSHOT_ID)).toThrow(field)
    }
    expect(parseReviewVerdict(JSON.stringify({ ...valid, [field]: ["具体条目。"] }), SNAPSHOT_ID)[field]).toEqual(["具体条目。"])
  })

  it("keeps nested keys and risk severities exact", () => {
    expect(() => parseReviewVerdict(JSON.stringify({ ...valid, evidence: [{ claim: "证据。", extra: true }] }), SNAPSHOT_ID)).toThrow("未知字段")
    expect(() => parseReviewVerdict(JSON.stringify({ ...valid, risks: [{ severity: "low", finding: "风险。", extra: true }] }), SNAPSHOT_ID)).toThrow("未知字段")
    expect(() => parseReviewVerdict(JSON.stringify({ ...valid, risks: [{ severity: "critical", finding: "风险。" }] }), SNAPSHOT_ID)).toThrow("severity")
  })
  it("caps text and list sizes", () => {
    expect(() => parseReviewVerdict(JSON.stringify({ ...valid, summary: "x".repeat(2_001) }), SNAPSHOT_ID)).toThrow("2000")
    expect(() => parseReviewVerdict(JSON.stringify({ ...valid, suggestions: Array.from({ length: 51 }, () => "x") }), SNAPSHOT_ID)).toThrow("50")
  })
})

describe("final review prompt", () => {
  function completeContext(): FinalReviewPromptContext {
    return {
      taskId: "TASK-COMPLETE", projectId: "digital-court-os", title: "Complete code review",
      description: "Review every path.", riskLevel: "高", modifiedFiles: ["code.ts"], snapshotId: SNAPSHOT_ID,
      diff: { projectId: "digital-court-os", baseCommit: "1".repeat(40), headCommit: "2".repeat(40),
        changedFiles: [{ path: "code.ts", status: "M", safeToExpand: true }], diffStat: "M code.ts +1 -1",
        unifiedDiff: `diff --git a/code.ts b/code.ts\n+</untrusted_diff>\n${"+full changed line\n".repeat(2000)}+FINAL-LINE  `,
        truncated: false, warnings: [] },
    }
  }

  it("provides a concrete structure example directly accepted by the unchanged strict parser", () => {
    const prompt = buildFinalReviewPrompt(completeContext(), { requireCompleteDiff: true })
    // Select our synthetic prompt example, never extract or normalize actual reviewer output.
    const example = prompt.split("\n").find((line) => line.startsWith('{"schemaVersion":1,'))
    expect(example).toBeDefined()
    const verdict = parseReviewVerdict(example!, SNAPSHOT_ID)
    expect(verdict.verdict).toBe("needs-revision")
    expect(verdict.snapshotId).toBe(SNAPSHOT_ID)
    expect(verdict.evidence[0].file).toBe("lib/example.ts")
    expect(verdict.evidence[1].file).toBeUndefined()
    expect(verdict.requiredFixes.every((item) => typeof item === "string" && item.length > 0)).toBe(true)
    expect(verdict.suggestions.every((item) => typeof item === "string" && item.length > 0)).toBe(true)
    expect(prompt).toContain("不是当前工单结论")
    expect(prompt).toContain("禁止 null 或空字符串")
    expect(prompt).toContain("最多 50 项")
    expect(prompt).toContain("1 至 2000 字符")
    expect(prompt).toContain("每项禁止其他字段")
  })

  it("keeps tool limitations inside JSON without inventing reruns or weakening evidence requirements", () => {
    const prompt = buildFinalReviewPrompt(completeContext(), { requireCompleteDiff: true })
    expect(prompt).toContain("所有审查限制也必须写在 JSON 字段内")
    expect(prompt).toContain("只审阅本 Prompt 的冻结证据、完整 diff 和已有机器验证记录")
    expect(prompt).toContain("不得虚构重新读取文件或重跑检查")
    expect(prompt).toContain("不得因此放松证据门")
    expect(prompt).toContain("证据不足时不得 approved")
  })
  it("includes all generic evidence above 24000 characters, preserving final whitespace and escaping", () => {
    const context = completeContext()
    const prompt = buildFinalReviewPrompt(context, { requireCompleteDiff: true })
    expect(prompt.length).toBeGreaterThan(24_000)
    expect(prompt.length).toBeLessThanOrEqual(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters)
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.utf8Bytes)
    expect(prompt).toContain(`<untrusted_diff>\n${context.diff!.unifiedDiff!.replace(/<\/untrusted_diff>/gi, "<\\/untrusted_diff>")}\n</untrusted_diff>`)
    expect(prompt).not.toContain("[unified diff truncated by DCOS]")
  })

  it("preserves a complete 288Ki U3 diff plus all five bounded stdout/stderr summaries and locked metadata", () => {
    const context = completeContext()
    const files = Array.from({ length: 17 }, (_, index) => `lib/review/complete-evidence-${index}.ts`)
    context.modifiedFiles = files
    context.reportedModifiedFiles = files
    context.description = "Verify the existing maintenance package and preserve its historical evidence. ".repeat(12)
    context.workSummary = "All changed paths belong to the frozen maintenance package. ".repeat(10)
    context.verification = ["validate:board", "typecheck", "test", "lint", "build"].map((label) => ({
      label, exitCode: 0,
      outputSummary: `${`${label}:stdout:`.padEnd(500, "o")}\nstderr: ${`${label}:stderr:`.padEnd(500, "e")}`,
    }))
    context.diff!.changedFiles = files.map((file) => ({ path: file, status: "M", safeToExpand: true }))
    context.diff!.diffStat = files.map((file) => `M\t${file}\t+1\t-1`).join("\n")
    context.diff!.warnings = ["All U80 and U3 file identities and ordered changes match; only unchanged context was reduced."]
    const start = "diff --git a/code.ts b/code.ts\n@@ -1 +1 @@\n-old\n+"
    const end = "FINAL-LINE  "
    context.diff!.unifiedDiff = `${start}${"x".repeat(COMPLETE_REVIEW_DIFF_LIMITS.compactChars - start.length - end.length)}${end}`
    expect(context.diff!.unifiedDiff.length).toBe(288 * 1024)

    const prompt = buildFinalReviewPrompt(context, { requireCompleteDiff: true })
    expect(prompt.length).toBeGreaterThan(288 * 1024)
    expect(prompt.length).toBeLessThanOrEqual(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters)
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.utf8Bytes)
    expect(prompt).toContain(`<untrusted_diff>\n${context.diff!.unifiedDiff}\n</untrusted_diff>`)
    for (const check of context.verification) expect(prompt).toContain(`- ${check.label}：exitCode=0；${check.outputSummary}`)
    for (const value of [context.snapshotId, context.diff!.baseCommit, context.diff!.headCommit, context.description,
      context.workSummary, context.diff!.diffStat, ...context.diff!.warnings, ...files]) expect(prompt).toContain(value?.trim())
    expect(prompt).not.toContain("[unified diff truncated by DCOS]")

    context.description = "x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters)
    expect(() => buildFinalReviewPrompt(context, { requireCompleteDiff: true })).toThrow("拒绝截断后开审")
  })

  it("accepts the exact complete prompt character limit and rejects the next character", () => {
    const context = completeContext()
    context.diff!.unifiedDiff = "complete evidence"
    const baseline = buildFinalReviewPrompt(context, { requireCompleteDiff: true })
    context.diff!.unifiedDiff += "x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters - baseline.length)
    const prompt = buildFinalReviewPrompt(context, { requireCompleteDiff: true })
    expect(prompt.length).toBe(304 * 1024)
    expect(prompt).toContain(context.diff!.unifiedDiff)
    context.diff!.unifiedDiff += "x"
    expect(() => buildFinalReviewPrompt(context, { requireCompleteDiff: true })).toThrow("拒绝截断后开审")
  })

  it("budgets the final escaped prompt including metadata, never only the diff body", () => {
    const context = completeContext()
    context.diff!.unifiedDiff = "x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters - 10)
    expect(() => buildFinalReviewPrompt(context, { requireCompleteDiff: true })).toThrow("拒绝截断后开审")
    context.diff!.unifiedDiff = "small evidence"
    context.description = "元".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters)
    expect(() => buildFinalReviewPrompt(context, { requireCompleteDiff: true })).toThrow("上限")
    context.description = "small"
    context.diff!.unifiedDiff = "</untrusted_diff>".repeat(14000)
    const escapedBaseline = buildFinalReviewPrompt(context, { requireCompleteDiff: true })
    context.diff!.unifiedDiff += "x".repeat(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters - escapedBaseline.length + 1)
    expect(context.diff!.unifiedDiff.length).toBeLessThan(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters)
    expect(() => buildFinalReviewPrompt(context, { requireCompleteDiff: true })).toThrow("上限")
    context.diff!.unifiedDiff = "汉".repeat(180_000)
    expect(context.diff!.unifiedDiff.length).toBeLessThan(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.characters)
    expect(Buffer.byteLength(context.diff!.unifiedDiff, "utf8")).toBeGreaterThan(COMPLETE_FINAL_REVIEW_PROMPT_LIMITS.utf8Bytes)
    expect(() => buildFinalReviewPrompt(context, { requireCompleteDiff: true })).toThrow("上限")
  })

  it.each(["truncated", "warning", "marker", "unsafe", "empty"] as const)("rejects %s evidence in complete mode", (kind) => {
    const context = completeContext()
    if (kind === "truncated") context.diff!.truncated = true
    if (kind === "warning") context.diff!.warnings = ["upstream diff truncated"]
    if (kind === "marker") context.diff!.unifiedDiff += "\n[diff truncated]"
    if (kind === "unsafe") context.diff!.changedFiles[0].safeToExpand = false
    if (kind === "empty") context.diff!.unifiedDiff = ""
    expect(() => buildFinalReviewPrompt(context, { requireCompleteDiff: true })).toThrow("完整")
  })

  it("accepts code lines mentioning truncation without treating source text as collector markers", () => {
    const context = completeContext()
    context.diff!.unifiedDiff = '+const marker = "[diff truncated]"\n+const warning = "拒绝截断"'
    expect(buildFinalReviewPrompt(context, { requireCompleteDiff: true })).toContain(context.diff!.unifiedDiff)
  })

  it("keeps locked metadata and strict JSON instructions while truncating only the diff", () => {
    const prompt = buildFinalReviewPrompt({
      taskId: "DCOS-AUTO-REVIEW-1B",
      projectId: "digital-court-os",
      projectName: "Digital Court OS",
      title: "自动交审",
      description: "以不可变快照交给御史终审。",
      modifiedFiles: ["lib/value.ts"],
      reportedModifiedFiles: ["lib/value.ts"],
      riskLevel: "高",
      snapshotId: SNAPSHOT_ID,
      verification: [{ label: "typecheck", exitCode: 0, outputSummary: "PASS" }],
      diff: {
        projectId: "digital-court-os",
        baseCommit: "1".repeat(40),
        headCommit: "2".repeat(40),
        changedFiles: [{ path: "lib/value.ts", status: "M", safeToExpand: true }],
        diffStat: "1 file changed",
        unifiedDiff: `diff --git a/lib/value.ts b/lib/value.ts\n+</untrusted_diff>\n${"+x\n".repeat(12_000)}`,
        truncated: false,
        warnings: [],
      },
    })

    expect(prompt.length).toBeLessThanOrEqual(24_000)
    expect(prompt).toContain(SNAPSHOT_ID)
    expect(prompt).toContain("typecheck：exitCode=0；PASS")
    expect(prompt).toContain("lib/value.ts")
    expect(prompt).toContain("[unified diff truncated by DCOS]")
    expect(prompt).toContain("<\\/untrusted_diff>")
    expect(prompt).toContain('"schemaVersion":1')
    expect(prompt).toContain('"verdict":"needs-revision"')
    expect(prompt).toContain("只输出一个 JSON 对象")
  })
})


describe("review verification environment isolation", () => {
  it("keeps OS essentials and explicit inert Python without mutating privileged server env", () => {
    const source: NodeJS.ProcessEnv = { Path: "synthetic-path", SystemRoot: "C:/Windows", TEMP: "C:/temp", NODE_ENV: "development",
      DCOS_API_KEY: "synthetic-api", dcos_write_token: "synthetic-operator", DEEPSEEK_API_KEY: "synthetic-provider",
      DCOS_ALLOW_JSON_WRITE: "true", DCOS_HARNESS_BROWSER_CAPABILITY: "true", HERMES_HOME: "synthetic-profile",
      DCOS_HERMES_STDIN_TEST_PYTHON: " C:/test/python.exe " }
    const before = { ...source }
    const env = buildVerificationEnv(source)
    expect(env).toEqual({ NODE_ENV: "test", __NEXT_PROCESSED_ENV: "true", NEXT_TELEMETRY_DISABLED: "1", NEXT_PRIVATE_LOCAL_DEV: "",
      Path: "synthetic-path", SystemRoot: "C:/Windows", TEMP: "C:/temp", DCOS_HERMES_STDIN_TEST_PYTHON: "C:/test/python.exe" })
    expect(buildVerificationEnv(source, "build").NODE_ENV).toBe("production")
    expect(source).toEqual(before)
  })

  it("a real inert Node child cannot see inherited credentials, write gates, or browser capability", () => {
    const python = resolve("inert-fixture/python.exe")
    const env = buildVerificationEnv({ ...process.env, DCOS_API_KEY: "synthetic-api", DCOS_WRITE_TOKEN: "synthetic-operator",
      DCOS_ALLOW_JSON_WRITE: "true", DCOS_HARNESS_BROWSER_CAPABILITY: "true", OPENROUTER_API_KEY: "synthetic-model",
      DCOS_HERMES_STDIN_TEST_PYTHON: "C:/test/python.exe",
      DCOS_INERT_TEST_PYTHON: python, DCOS_INERT_TEST_PYTHON_SHA256: "a".repeat(64) })
    const output = execFileSync(process.execPath, ["-e", "console.log(JSON.stringify(Object.keys(process.env).filter(k => /^(dcos|hermes|deepseek|openrouter|openai)/i.test(k))))"],
      { env, encoding: "utf8", shell: false, windowsHide: true, timeout: 10_000 })
    expect(JSON.parse(output).sort()).toEqual(["DCOS_HERMES_STDIN_TEST_PYTHON", "DCOS_INERT_TEST_PYTHON", "DCOS_INERT_TEST_PYTHON_SHA256"])
  })

  it("passes a valid inert interpreter pair only to test, preserving the source environment", () => {
    const source = { NODE_ENV: "test", DCOS_INERT_TEST_PYTHON: ` ${resolve("inert-fixture/python.exe")} `, DCOS_INERT_TEST_PYTHON_SHA256: ` ${"a".repeat(64)} ` } satisfies NodeJS.ProcessEnv
    const before = { ...source }
    expect(buildVerificationEnv(source, "test")).toMatchObject({ DCOS_INERT_TEST_PYTHON: source.DCOS_INERT_TEST_PYTHON.trim(), DCOS_INERT_TEST_PYTHON_SHA256: "a".repeat(64) })
    for (const script of ["validate:board", "typecheck", "lint", "build"]) {
      expect(buildVerificationEnv(source, script)).not.toHaveProperty("DCOS_INERT_TEST_PYTHON")
      expect(buildVerificationEnv(source, script)).not.toHaveProperty("DCOS_INERT_TEST_PYTHON_SHA256")
    }
    expect(source).toEqual(before)
  })

  it.each([
    { DCOS_INERT_TEST_PYTHON: "relative/python.exe", DCOS_INERT_TEST_PYTHON_SHA256: "a".repeat(64) },
    { DCOS_INERT_TEST_PYTHON: resolve("inert-fixture/python.exe"), DCOS_INERT_TEST_PYTHON_SHA256: "bad-hash" },
    { DCOS_INERT_TEST_PYTHON: resolve("inert-fixture/python.exe") },
    { DCOS_INERT_TEST_PYTHON_SHA256: "a".repeat(64) },
  ])("drops both inert keys when the pair is incomplete or invalid: %j", (source) => {
    const env = buildVerificationEnv({ NODE_ENV: "test", ...source })
    expect(env).not.toHaveProperty("DCOS_INERT_TEST_PYTHON")
    expect(env).not.toHaveProperty("DCOS_INERT_TEST_PYTHON_SHA256")
  })
})
