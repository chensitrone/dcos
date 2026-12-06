import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  NATIVE_CODEX_EVIDENCE_DOMAIN_V1,
  NATIVE_CODEX_TRANSCRIPT_MAX_BYTES,
  parseNativeCodexEvidence,
  type NativeCodexEvidenceInput,
  type NativeCodexEvidenceRejectCode,
} from "../lib/human-intent-local-mvp/codex-native-evidence"

// Synthetic JSONL only: this suite never reads live logs or starts a model/process.
const requestDigest = "a".repeat(64)
const expectedMessage = "DCOS_NATIVE_CODEX_OK"
const thread = { type: "thread.started", thread_id: "01a123bf-d4ad-7f93-9836-664c0f126405" }
const start = { type: "turn.started" }
const message = { type: "item.completed", item: { id: "item_0", type: "agent_message", text: expectedMessage } }
const terminal = {
  type: "turn.completed",
  usage: { input_tokens: 25639, cached_input_tokens: 25472, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
}

function jsonl(...events: unknown[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n"
}

function successfulTranscript(...diagnostics: unknown[]): string {
  return jsonl(thread, start, ...diagnostics, message, terminal)
}

function parse(transcript = successfulTranscript(), overrides: Partial<NativeCodexEvidenceInput> = {}) {
  return parseNativeCodexEvidence({ transcript, exitCode: 0, requestDigest, expectedMessage, ...overrides })
}

function expectRejected(transcript: string, code: NativeCodexEvidenceRejectCode, overrides: Partial<NativeCodexEvidenceInput> = {}) {
  const result = parse(transcript, overrides)
  expect(result).toEqual({ ok: false, code })
  expect(Object.isFrozen(result)).toBe(true)
  expect(Object.keys(result)).toEqual(["ok", "code"])
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

describe("native Codex evidence", () => {
  it("accepts a complete native turn with a diagnostic and preserves native identity", () => {
    const transcript = successfulTranscript({ type: "error", message: "Synthetic reconnect diagnostic; never authority" })
    const result = parse(transcript)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("Expected synthetic success")
    expect(result.evidence).toMatchObject({
      schemaVersion: 1,
      backendKind: "codex-native",
      threadId: thread.thread_id,
      terminal: "turn.completed",
      exitCode: 0,
      requestDigest,
      transcriptDigest: sha256(transcript),
      transcriptBytes: Buffer.byteLength(transcript, "utf8"),
      eventCount: 5,
      itemCount: 1,
      messageCount: 1,
      toolCount: 0,
      diagnosticCount: 1,
      usage: terminal.usage,
      acceptanceMode: "fixed_message_no_tools",
      expectedMessageDigest: sha256(expectedMessage),
    })
    expect(result.evidence).not.toHaveProperty("sessionId")
    expect(result.evidence).not.toHaveProperty("endpoint")
    expect(result.evidence).not.toHaveProperty("agentDockIdentity")
    expect(JSON.stringify(result)).not.toContain("Synthetic reconnect")
    expect(JSON.stringify(result)).not.toContain(expectedMessage)
  })

  it("freezes the result, evidence and nested usage independently of input objects", () => {
    const result = parse()
    if (!result.ok) throw new Error("Expected synthetic success")
    expect([result, result.evidence, result.evidence.usage].every(Object.isFrozen)).toBe(true)
    expect(Reflect.set(result.evidence, "threadId", "changed")).toBe(false)
    expect(Reflect.set(result.evidence.usage, "output_tokens", 999)).toBe(false)
  })

  it("binds exact transcript bytes, request digest and acceptance mode in a distinct domain", () => {
    const transcript = successfulTranscript()
    const result = parse(transcript)
    const differentRequest = parse(transcript, { requestDigest: "b".repeat(64) })
    const generalAcceptance = parse(transcript, { expectedMessage: undefined })
    const crlf = parse(transcript.replaceAll("\n", "\r\n"))
    if (!result.ok || !differentRequest.ok || !generalAcceptance.ok || !crlf.ok) throw new Error("Expected synthetic successes")
    const { evidenceDigest, ...payload } = result.evidence
    const canonical = JSON.stringify({ ...payload, usage: Object.fromEntries(Object.entries(payload.usage).sort(([a], [b]) => a.localeCompare(b))) })
    expect(evidenceDigest).toBe(sha256(`${NATIVE_CODEX_EVIDENCE_DOMAIN_V1}\n${canonical}`))
    expect(evidenceDigest).not.toBe(sha256(canonical))
    expect(evidenceDigest).not.toBe(differentRequest.evidence.evidenceDigest)
    expect(evidenceDigest).not.toBe(generalAcceptance.evidence.evidenceDigest)
    expect(result.evidence.transcriptDigest).not.toBe(crlf.evidence.transcriptDigest)
    expect(generalAcceptance.evidence.expectedMessageDigest).toBeNull()
    expect(parse(transcript, { requestDigest: requestDigest.toUpperCase() })).toEqual(result)
  })

  it("counts completed tool entries once across their lifecycle outside connectivity mode", () => {
    const tool = { id: "item_1", type: "command_execution", command: "synthetic", status: "in_progress" }
    const transcript = jsonl(thread, start,
      { type: "item.started", item: tool },
      { type: "item.updated", item: { ...tool, aggregated_output: "fake" } },
      { type: "item.completed", item: { ...tool, status: "completed", exit_code: 0 } },
      { type: "item.completed", item: { id: "item_2", type: "reasoning", text: "Synthetic reasoning" } },
      message, terminal)
    const result = parse(transcript, { expectedMessage: undefined })
    if (!result.ok) throw new Error("Expected synthetic success")
    expect(result.evidence).toMatchObject({ itemCount: 3, messageCount: 1, toolCount: 1, eventCount: 8, acceptanceMode: "completed_turn" })
    expectRejected(transcript, "CONNECTIVITY_ITEM_REJECTED")
  })

  it.each(["command_execution", "file_change", "mcp_tool_call", "web_search", "todo_list", "reasoning"])(
    "refuses every non-message item in fixed no-tool acceptance: %s", (type) => {
      expectRejected(jsonl(thread, start, { type: "item.completed", item: { id: "item_1", type, text: expectedMessage } }, message, terminal), "CONNECTIVITY_ITEM_REJECTED")
    },
  )

  it.each(["", `${expectedMessage}\n`, `prefix ${expectedMessage}`, `${expectedMessage} suffix`])("requires each message body to match exactly: %j", (text) => {
    expectRejected(jsonl(thread, start, { ...message, item: { ...message.item, text } }, terminal), "MESSAGE_MISMATCH")
  })

  it("does not let a matching final message hide an earlier mismatched message", () => {
    expectRejected(jsonl(thread, start, { ...message, item: { ...message.item, id: "item_1", text: "earlier extra text" } }, message, terminal), "MESSAGE_MISMATCH")
  })

  it.each([
    [jsonl(thread, start, message), "MISSING_TERMINAL"],
    [jsonl(thread, start, { type: "error", message: "turn.completed exit0 DCOS_NATIVE_CODEX_OK" }), "MISSING_TERMINAL"],
    [jsonl({ type: "error", message: expectedMessage }), "MISSING_THREAD"],
    [jsonl(thread), "MISSING_TURN"],
    [jsonl(thread, start, terminal), "MISSING_MESSAGE"],
    [jsonl(thread, start, message, { type: "turn.failed", error: { message: "private failure" } }), "TURN_FAILED"],
  ] as const)("requires the full successful protocol: %s", (transcript, code) => expectRejected(transcript, code))

  it.each([
    [jsonl(thread, thread, start, message, terminal), "DUPLICATE_THREAD"],
    [jsonl(thread, start, start, message, terminal), "DUPLICATE_TURN"],
    [jsonl(thread, start, message, message, terminal), "DUPLICATE_ITEM_ID"],
    [jsonl(start, thread, message, terminal), "EVENT_OUT_OF_ORDER"],
    [jsonl(thread, message, start, terminal), "EVENT_OUT_OF_ORDER"],
    [jsonl(thread, terminal), "EVENT_OUT_OF_ORDER"],
    [jsonl(thread, start, message, terminal, terminal), "EVENT_AFTER_TERMINAL"],
    [jsonl(thread, start, message, terminal, { type: "error", message: "late private diagnostic" }), "EVENT_AFTER_TERMINAL"],
  ] as const)("refuses duplicate or out-of-order protocol: %s", (transcript, code) => expectRejected(transcript, code))

  it("rejects incomplete, repeated or type-changing item lifecycles", () => {
    const tool = { id: "item_1", type: "command_execution" }
    const options = { expectedMessage: undefined }
    expectRejected(jsonl(thread, start, { type: "item.started", item: tool }, message, terminal), "INCOMPLETE_ITEMS", options)
    expectRejected(jsonl(thread, start, { type: "item.started", item: tool }, { type: "item.started", item: tool }, message, terminal), "DUPLICATE_ITEM_ID", options)
    expectRejected(jsonl(thread, start, { type: "item.updated", item: tool }, message, terminal), "INVALID_ITEM_LIFECYCLE", options)
    expectRejected(jsonl(thread, start, { type: "item.started", item: tool }, { type: "item.completed", item: { ...message.item, id: tool.id } }, message, terminal), "INVALID_ITEM_LIFECYCLE", options)
  })

  it.each([
    [jsonl(thread, start, { type: "unknown.private-event" }, message, terminal), "UNKNOWN_EVENT_TYPE"],
    [jsonl(thread, start, { type: "item.completed", item: { id: "item_1", type: "unknown.private-item" } }, message, terminal), "UNKNOWN_ITEM_TYPE"],
    [jsonl({ ...thread, thread_id: "agentdock-session" }, start, message, terminal), "INVALID_THREAD_ID"],
    [jsonl(thread, start, { ...message, item: { ...message.item, id: "" } }, terminal), "INVALID_EVENT"],
    [jsonl(thread, start, { ...message, item: { ...message.item, text: 42 } }, terminal), "INVALID_EVENT"],
    [jsonl(thread, start, { type: "error", message: { private: "secret" } }, message, terminal), "INVALID_EVENT"],
    [jsonl(thread, { ...start, authority: "EXECUTE" }, message, terminal), "INVALID_EVENT"],
    [jsonl(thread, start, null, message, terminal), "INVALID_EVENT"],
  ] as const)("rejects unsupported or malformed shapes without retaining raw data: %s", (transcript, code) => expectRejected(transcript, code))

  it.each([
    null,
    { input_tokens: 1, cached_input_tokens: 0 },
    { ...terminal.usage, output_tokens: -1 },
    { ...terminal.usage, output_tokens: 1.5 },
    { ...terminal.usage, output_tokens: "10" },
    { ...terminal.usage, input_tokens: Number.MAX_SAFE_INTEGER + 1 },
    { ...terminal.usage, unknown_tokens: 0 },
  ])("requires complete numeric usage: %j", (usage) => {
    expectRejected(jsonl(thread, start, message, { type: "turn.completed", usage }), "INVALID_USAGE")
  })

  it("permits the original three-field usage shape", () => {
    expect(parse(jsonl(thread, start, message, { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } })).ok).toBe(true)
  })

  it("rejects truncated, invalid, blank or NUL-containing JSONL", () => {
    expectRejected("", "TRANSCRIPT_EMPTY")
    expectRejected(successfulTranscript().slice(0, -1), "TRANSCRIPT_TRUNCATED")
    expectRejected(jsonl(thread, start) + '{"type":"turn.completed"\n', "INVALID_JSON")
    expectRejected(jsonl(thread, start) + "\n" + jsonl(message, terminal), "INVALID_JSON")
    expectRejected(successfulTranscript({ type: "error", message: "private\x00secret" }), "TRANSCRIPT_NUL")
    expectRejected(successfulTranscript({ type: "error", message: "synthetic", ["\x00"]: "private" }), "TRANSCRIPT_NUL")
    expectRejected(successfulTranscript() + "\x00\n", "TRANSCRIPT_NUL")
  })

  it("rejects duplicate JSON properties including escaped keys that can hide tool entries", () => {
    const hiddenTool = '{"type":"item.completed","item":{"id":"item_0","type":"command_execution","t\\u0079pe":"agent_message","text":"DCOS_NATIVE_CODEX_OK"}}\n'
    expectRejected(jsonl(thread, start) + hiddenTool + jsonl(terminal), "DUPLICATE_JSON_KEY")
  })

  it("measures the one MiB bound in UTF-8 bytes and accepts exactly the bound", () => {
    const template = successfulTranscript({ type: "error", message: "" })
    const exact = successfulTranscript({ type: "error", message: "x".repeat(NATIVE_CODEX_TRANSCRIPT_MAX_BYTES - Buffer.byteLength(template)) })
    const result = parse(exact)
    if (!result.ok) throw new Error("Expected bounded synthetic success")
    expect(result.evidence.transcriptBytes).toBe(NATIVE_CODEX_TRANSCRIPT_MAX_BYTES)
    expectRejected(exact + "\n", "TRANSCRIPT_TOO_LARGE")
    expectRejected(successfulTranscript({ type: "error", message: "中".repeat(350000) }), "TRANSCRIPT_TOO_LARGE")
  })

  it.each([1, -1, 130])("rejects nonzero real exit codes even with a complete turn: %s", (exitCode) => {
    expectRejected(successfulTranscript(), "EXIT_NON_ZERO", { exitCode })
  })

  it.each([NaN, Infinity, 0.5])("rejects noninteger or unknown exit codes: %s", (exitCode) => {
    expectRejected(successfulTranscript(), "INVALID_EXIT_CODE", { exitCode })
  })

  it.each(["", "a".repeat(63), "a".repeat(65), "g".repeat(64)])("requires a 64-hex request binding: %s", (digest) => {
    expectRejected(successfulTranscript(), "INVALID_REQUEST_DIGEST", { requestDigest: digest })
  })

  it.each(["", "fixed\ntext", "fixed\x00text"])("rejects malformed fixed-text expectations: %j", (text) => {
    expectRejected(successfulTranscript(), "INVALID_EXPECTED_MESSAGE", { expectedMessage: text })
  })

  it("rejects unsupported inputs without consuming stderr or getter content", () => {
    const withStderr = { transcript: successfulTranscript(), exitCode: 0, requestDigest, stderr: expectedMessage }
    expect(parseNativeCodexEvidence(withStderr)).toEqual({ ok: false, code: "INVALID_INPUT" })
    const withGetter = { exitCode: 0, requestDigest, get transcript(): string { throw new Error("private getter text") } }
    expect(parseNativeCodexEvidence(withGetter)).toEqual({ ok: false, code: "INVALID_INPUT" })
    expect(parseNativeCodexEvidence(null as unknown as NativeCodexEvidenceInput)).toEqual({ ok: false, code: "INVALID_INPUT" })
  })
})
