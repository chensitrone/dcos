import { createHash } from "node:crypto"

export const NATIVE_CODEX_EVIDENCE_DOMAIN_V1 = "dcos:local-mvp:codex-native-evidence:v1" as const
export const NATIVE_CODEX_TRANSCRIPT_MAX_BYTES = 1024 * 1024

export interface NativeCodexEvidenceInput {
  readonly transcript: string
  readonly exitCode: number
  readonly requestDigest: string
  /** Supplying this enables fixed-message connectivity acceptance with no tools. */
  readonly expectedMessage?: string
}

export interface NativeCodexUsage {
  readonly input_tokens: number
  readonly cached_input_tokens: number
  readonly output_tokens: number
  readonly cache_write_input_tokens?: number
  readonly reasoning_output_tokens?: number
}

/**
 * Parsed stdout evidence, separate from the AgentDock V1 executor/reviewer evidence.
 * The caller must supply the complete UTF-8 stdout and the actual process exit code.
 * Hash binding does not authenticate that process, authorize execution, establish OS
 * isolation, or make this a product backend. No stderr or raw output is retained.
 */
export interface NativeCodexEvidence {
  readonly schemaVersion: 1
  readonly backendKind: "codex-native"
  readonly threadId: string
  readonly terminal: "turn.completed"
  readonly exitCode: 0
  readonly requestDigest: string
  readonly transcriptDigest: string
  readonly transcriptBytes: number
  readonly eventCount: number
  readonly itemCount: number
  readonly messageCount: number
  readonly toolCount: number
  readonly diagnosticCount: number
  readonly usage: NativeCodexUsage
  readonly acceptanceMode: "completed_turn" | "fixed_message_no_tools"
  readonly expectedMessageDigest: string | null
  readonly evidenceDigest: string
}

export type NativeCodexEvidenceRejectCode =
  | "INVALID_INPUT" | "INVALID_REQUEST_DIGEST" | "INVALID_EXPECTED_MESSAGE"
  | "INVALID_EXIT_CODE" | "EXIT_NON_ZERO" | "TRANSCRIPT_EMPTY"
  | "TRANSCRIPT_TOO_LARGE" | "TRANSCRIPT_NUL" | "TRANSCRIPT_TRUNCATED"
  | "INVALID_JSON" | "DUPLICATE_JSON_KEY" | "INVALID_EVENT"
  | "UNKNOWN_EVENT_TYPE" | "UNKNOWN_ITEM_TYPE" | "INVALID_THREAD_ID"
  | "DUPLICATE_THREAD" | "DUPLICATE_TURN" | "EVENT_OUT_OF_ORDER"
  | "DUPLICATE_ITEM_ID" | "INVALID_ITEM_LIFECYCLE" | "INCOMPLETE_ITEMS"
  | "MISSING_THREAD" | "MISSING_TURN" | "MISSING_TERMINAL" | "TURN_FAILED"
  | "EVENT_AFTER_TERMINAL" | "INVALID_USAGE" | "MISSING_MESSAGE"
  | "MESSAGE_MISMATCH" | "CONNECTIVITY_ITEM_REJECTED"

export type NativeCodexEvidenceResult =
  | { readonly ok: true; readonly evidence: NativeCodexEvidence }
  | { readonly ok: false; readonly code: NativeCodexEvidenceRejectCode }

const textItemTypes = new Set(["agent_message", "reasoning"])
const toolItemTypes = new Set(["command_execution", "file_change", "mcp_tool_call", "web_search", "todo_list"])
const usageRequiredKeys = ["input_tokens", "cached_input_tokens", "output_tokens"] as const
const usageOptionalKeys = ["cache_write_input_tokens", "reasoning_output_tokens"] as const

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
}

function shape(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!record(value)) return false
  const allowed = new Set([...required, ...optional])
  return required.every((key) => Object.hasOwn(value, key)) && Reflect.ownKeys(value).every((key) => {
    if (typeof key !== "string" || !allowed.has(key)) return false
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return Boolean(descriptor?.enumerable && Object.hasOwn(descriptor, "value"))
  })
}

function reject(code: NativeCodexEvidenceRejectCode): NativeCodexEvidenceResult {
  return Object.freeze({ ok: false, code })
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

// JSON.parse keeps the last duplicate property, which could hide a tool/type.
// This scans only already-valid JSON, preserving escaped property names.
function duplicateJsonKey(json: string): boolean {
  const stack: Array<{ keys: Set<string> | null; expectingKey: boolean }> = []
  for (let i = 0; i < json.length; i++) {
    const char = json[i]
    if (char === '"') {
      const start = i++
      while (i < json.length && json[i] !== '"') {
        if (json[i] === "\\") i++
        i++
      }
      const container = stack[stack.length - 1]
      if (container?.keys && container.expectingKey) {
        const key = JSON.parse(json.slice(start, i + 1)) as string
        if (container.keys.has(key)) return true
        container.keys.add(key)
        container.expectingKey = false
      }
    } else if (char === "{") {
      stack.push({ keys: new Set(), expectingKey: true })
    } else if (char === "[") {
      stack.push({ keys: null, expectingKey: false })
    } else if (char === "}" || char === "]") {
      stack.pop()
    } else if (char === ",") {
      const container = stack[stack.length - 1]
      if (container?.keys) container.expectingKey = true
    }
  }
  return false
}

/** Accept exactly one complete native CLI turn. Unknown protocol types fail closed. */
export function parseNativeCodexEvidence(input: NativeCodexEvidenceInput): NativeCodexEvidenceResult {
  if (!shape(input, ["transcript", "exitCode", "requestDigest"], ["expectedMessage"]) ||
      typeof input.transcript !== "string") return reject("INVALID_INPUT")
  if (typeof input.requestDigest !== "string" || !/^[a-f0-9]{64}$/i.test(input.requestDigest)) {
    return reject("INVALID_REQUEST_DIGEST")
  }
  if (input.expectedMessage !== undefined && (typeof input.expectedMessage !== "string" ||
      !input.expectedMessage || /[\r\n\x00]/.test(input.expectedMessage))) return reject("INVALID_EXPECTED_MESSAGE")
  if (!Number.isSafeInteger(input.exitCode)) return reject("INVALID_EXIT_CODE")
  if (input.exitCode !== 0) return reject("EXIT_NON_ZERO")
  const transcriptBytes = Buffer.byteLength(input.transcript, "utf8")
  if (transcriptBytes === 0) return reject("TRANSCRIPT_EMPTY")
  if (transcriptBytes > NATIVE_CODEX_TRANSCRIPT_MAX_BYTES) return reject("TRANSCRIPT_TOO_LARGE")
  if (input.transcript.includes("\x00")) return reject("TRANSCRIPT_NUL")
  // A CLI JSONL record must include its line terminator; never repair a partial capture.
  if (!input.transcript.endsWith("\n")) return reject("TRANSCRIPT_TRUNCATED")

  let threadId: string | undefined
  let turnStarted = false
  let usage: NativeCodexUsage | undefined
  let messageCount = 0
  let toolCount = 0
  let diagnosticCount = 0
  const items = new Map<string, { type: string; completed: boolean }>()
  const lines = input.transcript.slice(0, -1).split("\n")

  for (const rawLine of lines) {
    if (usage) return reject("EVENT_AFTER_TERMINAL")
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    let event: unknown
    let nul = false
    try {
      event = JSON.parse(line, (key, value: unknown) => {
        if (key.includes("\x00") || (typeof value === "string" && value.includes("\x00"))) {
          nul = true
          throw new Error("TRANSCRIPT_NUL")
        }
        return value
      }) as unknown
    } catch {
      return reject(nul ? "TRANSCRIPT_NUL" : "INVALID_JSON")
    }
    if (duplicateJsonKey(line)) return reject("DUPLICATE_JSON_KEY")
    if (!record(event) || typeof event.type !== "string") return reject("INVALID_EVENT")

    switch (event.type) {
      case "error":
        if (!shape(event, ["type", "message"]) || typeof event.message !== "string") return reject("INVALID_EVENT")
        diagnosticCount++ // Reconnection diagnostics never substitute for a terminal.
        break
      case "thread.started":
        if (threadId) return reject("DUPLICATE_THREAD")
        if (!shape(event, ["type", "thread_id"]) || typeof event.thread_id !== "string" ||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(event.thread_id)) {
          return reject("INVALID_THREAD_ID")
        }
        threadId = event.thread_id
        break
      case "turn.started":
        if (turnStarted) return reject("DUPLICATE_TURN")
        if (!threadId) return reject("EVENT_OUT_OF_ORDER")
        if (!shape(event, ["type"])) return reject("INVALID_EVENT")
        turnStarted = true
        break
      case "item.started":
      case "item.updated":
      case "item.completed": {
        if (!turnStarted) return reject("EVENT_OUT_OF_ORDER")
        if (!shape(event, ["type", "item"]) || !record(event.item) || typeof event.item.type !== "string" ||
            typeof event.item.id !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(event.item.id)) return reject("INVALID_EVENT")
        const item = event.item
        const itemType = item.type as string
        if (!textItemTypes.has(itemType) && !toolItemTypes.has(itemType)) return reject("UNKNOWN_ITEM_TYPE")
        if (input.expectedMessage !== undefined && itemType !== "agent_message") return reject("CONNECTIVITY_ITEM_REJECTED")
        if (textItemTypes.has(itemType) && (!shape(item, ["id", "type", "text"]) || typeof item.text !== "string")) {
          return reject("INVALID_EVENT")
        }
        if (input.expectedMessage !== undefined && item.text !== input.expectedMessage) return reject("MESSAGE_MISMATCH")
        const previous = items.get(item.id as string)
        if (previous?.completed || (event.type === "item.started" && previous)) return reject("DUPLICATE_ITEM_ID")
        if ((event.type === "item.updated" && !previous) || (previous && previous.type !== itemType)) {
          return reject("INVALID_ITEM_LIFECYCLE")
        }
        const completed = event.type === "item.completed"
        items.set(item.id as string, { type: itemType, completed })
        if (completed && itemType === "agent_message") messageCount++
        if (completed && toolItemTypes.has(itemType)) toolCount++
        break
      }
      case "turn.failed":
        return reject("TURN_FAILED")
      case "turn.completed": {
        if (!turnStarted) return reject("EVENT_OUT_OF_ORDER")
        if ([...items.values()].some((item) => !item.completed)) return reject("INCOMPLETE_ITEMS")
        if (!shape(event, ["type", "usage"]) || !shape(event.usage, usageRequiredKeys, usageOptionalKeys) ||
            Object.values(event.usage).some((value) => !Number.isSafeInteger(value) || (value as number) < 0)) {
          return reject("INVALID_USAGE")
        }
        usage = Object.freeze({ ...event.usage }) as unknown as NativeCodexUsage
        break
      }
      default:
        return reject("UNKNOWN_EVENT_TYPE")
    }
  }
  if (!threadId) return reject("MISSING_THREAD")
  if (!turnStarted) return reject("MISSING_TURN")
  if (!usage) return reject("MISSING_TERMINAL")
  if (messageCount === 0) return reject("MISSING_MESSAGE")

  const payload: Omit<NativeCodexEvidence, "evidenceDigest"> = {
    schemaVersion: 1,
    backendKind: "codex-native",
    threadId,
    terminal: "turn.completed",
    exitCode: 0,
    requestDigest: input.requestDigest.toLowerCase(),
    transcriptDigest: sha256(input.transcript),
    transcriptBytes,
    eventCount: lines.length,
    itemCount: items.size,
    messageCount,
    toolCount,
    diagnosticCount,
    usage,
    acceptanceMode: input.expectedMessage === undefined ? "completed_turn" : "fixed_message_no_tools",
    expectedMessageDigest: input.expectedMessage === undefined ? null : sha256(input.expectedMessage),
  }
  // Explicit field construction and sorted usage keys keep serialization deterministic.
  const canonical = JSON.stringify({ ...payload, usage: Object.fromEntries(Object.entries(usage).sort(([a], [b]) => a.localeCompare(b))) })
  const evidence = Object.freeze({ ...payload, evidenceDigest: sha256(`${NATIVE_CODEX_EVIDENCE_DOMAIN_V1}\n${canonical}`) })
  return Object.freeze({ ok: true, evidence })
}
