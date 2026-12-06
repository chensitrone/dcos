import { createHash } from "node:crypto"
import {
  readFileSync,
  statSync,
} from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { TextDecoder } from "node:util"
import { zstdDecompressSync } from "node:zlib"

import {
  isPathInside,
  samePathString,
  validateHarnessSessionBindingRoot,
} from "@/lib/harness/session/binding"
import {
  discoverHarnessSessionArtifacts,
  HarnessSessionDiscoveryError,
} from "@/lib/harness/session/discover"
import {
  DEFAULT_HARNESS_SESSION_LIMITS,
  resolveHarnessSessionLimits,
  SUPPORTED_DSH_SESSION_VERSION,
  SUPPORTED_SESSION_SCHEMA_VERSION,
  type HarnessSessionAllowedEvent,
  type HarnessSessionBinding,
  type HarnessSessionFormat,
  type HarnessSessionLimits,
  type HarnessSessionParseErrorCode,
  type HarnessSessionParseResult,
} from "@/lib/harness/session/types"
import type { HarnessEvidence } from "@/lib/harness/types"

const ZSTD_MAGIC = 0xfd2fb528
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true })

const KNOWN_RC6_EVENT_TYPES = new Set([
  "agent-preset/selected",
  "agent/inbox/spliced",
  "approval/asked",
  "approval/decided",
  "approval/policy",
  "assistant/chunk",
  "assistant/message",
  "command/done",
  "command/run",
  "compaction/end",
  "compaction/prune",
  "compaction/start",
  "compaction/summary",
  "feedback/record",
  "goal/change",
  "hook/invoked",
  "hook/result",
  "llm/retry",
  "llm/retry-started",
  "permission/preset",
  "plan/mode",
  "request/context",
  "request/header",
  "sandbox/mode",
  "schedule/change",
  "session/end-seed",
  "session/title",
  "session/title-llm-request",
  "step/end",
  "step/start",
  "subagent/descriptor",
  "todo/write",
  "tool-workflow/agent-end",
  "tool-workflow/agent-start",
  "tool-workflow/run-end",
  "tool-workflow/run-start",
  "tool/call",
  "tool/code-dispatch",
  "tool/code-dispatch-start",
  "tool/result",
  "turn/end",
  "turn/start",
  "user/message",
  "web/deepseek-search-llm-request",
])

const EVIDENCE_EVENT_TYPES = new Set([
  "assistant/message",
  "tool/call",
  "tool/result",
  "turn/end",
])

const SURFACE_EVENT_TYPES = new Set(["user/message", "assistant/message", "tool/result"])

const TURN_END_REASONS = new Set([
  "completed",
  "aborted",
  "blocked",
  "error",
  "max-tokens",
  "interrupted",
])

type JsonRecord = Record<string, unknown>
type FrameRange = { start: number; end: number }

class SessionParseFailure extends Error {
  constructor(
    readonly code: HarnessSessionParseErrorCode,
    message: string,
    readonly status: HarnessSessionParseResult["status"] = "invalid",
  ) {
    super(message)
    this.name = "SessionParseFailure"
  }
}

function asRecord(value: unknown, label: string): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SessionParseFailure("corrupt_artifact", `${label} 必须是 JSON object。`)
  }
  return value as JsonRecord
}

function requiredString(record: JsonRecord, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== "string" || !value) {
    throw new SessionParseFailure("corrupt_artifact", `${label}.${key} 必须是非空字符串。`)
  }
  return value
}

function requiredInteger(record: JsonRecord, key: string, label: string): number {
  const value = record[key]
  if (!Number.isSafeInteger(value) || (value as number) < 0 || Object.is(value, -0)) {
    throw new SessionParseFailure("corrupt_artifact", `${label}.${key} 必须是非负安全整数。`)
  }
  return value as number
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function scanJsonSafety(source: string, maxDepth: number) {
  const containers: Array<{ kind: "object"; keys: Set<string> } | { kind: "array" }> = []
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (char === '"') {
      const start = index
      index += 1
      let closed = false
      while (index < source.length) {
        if (source[index] === "\\") {
          index += 2
          continue
        }
        if (source[index] === '"') {
          index += 1
          closed = true
          break
        }
        index += 1
      }
      if (!closed) throw new SessionParseFailure("corrupt_artifact", "JSONL 包含未闭合字符串。")
      let cursor = index
      while (/\s/.test(source[cursor] ?? "")) cursor += 1
      if (source[cursor] === ":") {
        const container = containers.at(-1)
        if (!container || container.kind !== "object") {
          throw new SessionParseFailure("corrupt_artifact", "JSON key 出现在 object 之外。")
        }
        let key: unknown
        try {
          key = JSON.parse(source.slice(start, index))
        } catch {
          throw new SessionParseFailure("corrupt_artifact", "JSON key 编码无效。")
        }
        if (typeof key !== "string" || container.keys.has(key)) {
          throw new SessionParseFailure("corrupt_artifact", "JSONL 包含重复 object key。")
        }
        container.keys.add(key)
      }
      continue
    }
    if (char === "{") containers.push({ kind: "object", keys: new Set() })
    if (char === "[") containers.push({ kind: "array" })
    if (containers.length > maxDepth) {
      throw new SessionParseFailure("resource_limit", "JSON 嵌套深度超出上限。")
    }
    if (char === "}" || char === "]") containers.pop()
    index += 1
  }
}

function parseJsonLine(bytes: Buffer, limits: HarnessSessionLimits): unknown {
  if (bytes.byteLength > limits.maxLineBytes) {
    throw new SessionParseFailure("resource_limit", "Session JSONL 单行大小超出上限。")
  }
  let source: string
  try {
    source = UTF8_DECODER.decode(bytes)
  } catch {
    throw new SessionParseFailure("corrupt_artifact", "Session artifact 包含无效 UTF-8。")
  }
  scanJsonSafety(source, limits.maxJsonDepth)
  try {
    return JSON.parse(source) as unknown
  } catch {
    throw new SessionParseFailure("corrupt_artifact", "Session artifact 包含无效 JSONL。")
  }
}

function scanZstdFrames(
  buffer: Buffer,
  maxFrames: number,
  deadline: number,
  stopAfterFirst = false,
): FrameRange[] {
  const frames: FrameRange[] = []
  let offset = 0
  while (offset < buffer.length) {
    if (Date.now() > deadline) {
      throw new SessionParseFailure("resource_limit", "Zstandard frame 扫描超出处理时限。")
    }
    if (frames.length >= maxFrames) {
      throw new SessionParseFailure("resource_limit", "Zstandard frame 数量超出上限。")
    }
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new SessionParseFailure("corrupt_artifact", `Zstandard frame magic 在 byte ${offset} 无效。`)
    }
    offset += 4
    if (offset === buffer.length) {
      throw new SessionParseFailure("corrupt_artifact", "Zstandard frame header 被截断。")
    }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) {
      throw new SessionParseFailure("corrupt_artifact", "Zstandard frame 使用保留 header bit。")
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    if (!checksum) {
      throw new SessionParseFailure("unsupported_format", "Session Zstandard frame 缺少 rc.6 checksum。", "unsupported")
    }
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? singleSegment ? 1 : 0
      : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) {
      throw new SessionParseFailure("corrupt_artifact", "Zstandard frame header 被截断。")
    }
    offset += remainingHeaderBytes

    for (;;) {
      if (Date.now() > deadline) {
        throw new SessionParseFailure("resource_limit", "Zstandard block 扫描超出处理时限。")
      }
      if (buffer.length - offset < 3) {
        throw new SessionParseFailure("corrupt_artifact", "Zstandard block header 被截断。")
      }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) {
        throw new SessionParseFailure("corrupt_artifact", "Zstandard frame 使用保留 block type。")
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) {
        throw new SessionParseFailure("corrupt_artifact", "Zstandard block payload 被截断。")
      }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) {
        throw new SessionParseFailure("corrupt_artifact", "Zstandard checksum 被截断。")
      }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (stopAfterFirst) return frames
  }
  return frames
}

function decompressFrames(
  compressed: Buffer,
  frames: FrameRange[],
  limits: HarnessSessionLimits,
  deadline: number,
): Buffer {
  const chunks: Buffer[] = []
  let decompressedBytes = 0
  for (const frame of frames) {
    if (Date.now() > deadline) {
      throw new SessionParseFailure("resource_limit", "Session 解压超出处理时限。")
    }
    const remaining = limits.maxDecompressedBytes - decompressedBytes
    if (remaining <= 0) {
      throw new SessionParseFailure("resource_limit", "Session 解压输出超出上限。")
    }
    let decoded: Buffer
    try {
      decoded = zstdDecompressSync(compressed.subarray(frame.start, frame.end), {
        maxOutputLength: remaining,
      })
    } catch (error) {
      if (error instanceof RangeError || String(error).includes("maxOutputLength")) {
        throw new SessionParseFailure("resource_limit", "Session 解压输出超出上限。")
      }
      throw new SessionParseFailure("corrupt_artifact", "Zstandard frame 解压或 checksum 校验失败。")
    }
    decompressedBytes += decoded.byteLength
    chunks.push(decoded)
  }
  return Buffer.concat(chunks, decompressedBytes)
}

function jsonlRecords(
  buffer: Buffer,
  limits: HarnessSessionLimits,
  deadline: number,
  maxRecords: number,
): unknown[] {
  if (buffer.length === 0 || buffer.at(-1) !== 0x0a) {
    throw new SessionParseFailure("corrupt_artifact", "Session JSONL 为空或末行不完整。")
  }
  const records: unknown[] = []
  let lineStart = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (Date.now() > deadline) {
      throw new SessionParseFailure("resource_limit", "Session JSONL 解析超出处理时限。")
    }
    if (buffer[index] !== 0x0a) continue
    let lineEnd = index
    if (lineEnd > lineStart && buffer[lineEnd - 1] === 0x0d) lineEnd -= 1
    if (lineEnd === lineStart) {
      throw new SessionParseFailure("corrupt_artifact", "Session JSONL 包含空行。")
    }
    if (records.length >= maxRecords) {
      throw new SessionParseFailure("resource_limit", "Session JSONL record 数量超出上限。")
    }
    records.push(parseJsonLine(buffer.subarray(lineStart, lineEnd), limits))
    lineStart = index + 1
  }
  return records
}

function encodeSegment(raw: string): string {
  if (!raw) throw new SessionParseFailure("corrupt_artifact", "Session id 不能为空。")
  if (raw === ".") return "~002E"
  if (raw === "..") return "~002E~002E"
  let output = ""
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const char = String.fromCharCode(code)
    output += char !== "~" && /^[A-Za-z0-9._-]$/.test(char)
      ? char
      : `~${code.toString(16).toUpperCase().padStart(4, "0")}`
  }
  return output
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

function sameWorkspaceClaim(claimedWorkspace: string, canonicalWorkspace: string): boolean {
  return isAbsolute(claimedWorkspace)
    && samePathString(resolve(claimedWorkspace), canonicalWorkspace)
}

export function detectHarnessSessionFormat(input: {
  compressed: Buffer
  dshVersion: string
  sessionVersion: unknown
}): HarnessSessionFormat {
  if (input.dshVersion !== SUPPORTED_DSH_SESSION_VERSION) {
    return { kind: "unsupported", reason: `unsupported dsh version: ${input.dshVersion}` }
  }
  if (input.compressed.length < 4 || input.compressed.readUInt32LE(0) !== ZSTD_MAGIC) {
    return { kind: "unsupported", reason: "unsupported Session container magic" }
  }
  if (input.sessionVersion !== SUPPORTED_SESSION_SCHEMA_VERSION) {
    return { kind: "unsupported", reason: `unsupported Session schema version: ${String(input.sessionVersion)}` }
  }
  return {
    kind: "supported",
    container: "zstd-jsonl",
    compression: "zstd",
    dshVersion: SUPPORTED_DSH_SESSION_VERSION,
    sessionVersion: SUPPORTED_SESSION_SCHEMA_VERSION,
  }
}

function validateEventEnvelope(event: JsonRecord, type: string, seq: number) {
  asRecord(event.data, `${type}.data`)
  if (event.ignorable !== undefined && event.ignorable !== true) {
    throw new SessionParseFailure("corrupt_artifact", `${type}.ignorable 只能省略或为 true。`)
  }
  if (event.sourceEventSeqs !== undefined) {
    if (!SURFACE_EVENT_TYPES.has(type) || !Array.isArray(event.sourceEventSeqs)) {
      throw new SessionParseFailure("corrupt_artifact", `${type}.sourceEventSeqs 不符合 rc.6 envelope。`)
    }
    for (const sourceSeq of event.sourceEventSeqs) {
      if (!Number.isSafeInteger(sourceSeq) || (sourceSeq as number) < 0 || (sourceSeq as number) >= seq) {
        throw new SessionParseFailure("corrupt_artifact", `${type}.sourceEventSeqs 包含无效 seq。`)
      }
    }
  }
  if (event.surfaceOp !== undefined) {
    if (!SURFACE_EVENT_TYPES.has(type)) {
      throw new SessionParseFailure("corrupt_artifact", `${type} 不允许 surfaceOp。`)
    }
    if (event.surfaceOp === "append") return
    const surfaceOp = asRecord(event.surfaceOp, `${type}.surfaceOp`)
    if (
      surfaceOp.op !== "replace"
      || !Number.isSafeInteger(surfaceOp.start)
      || !Number.isSafeInteger(surfaceOp.end)
      || (surfaceOp.start as number) < 0
      || (surfaceOp.end as number) < (surfaceOp.start as number)
    ) {
      throw new SessionParseFailure("corrupt_artifact", `${type}.surfaceOp replace shape 无效。`)
    }
  }
}

function projectAllowedEvent(event: JsonRecord): {
  event: HarnessSessionAllowedEvent
  evidence: HarnessEvidence
} {
  const type = requiredString(event, "type", "event") as HarnessSessionAllowedEvent["type"]
  const seq = requiredInteger(event, "seq", "event")
  const time = requiredInteger(event, "time", "event")
  const data = asRecord(event.data, `${type}.data`)

  if (type === "assistant/message") {
    if (event.surfaceOp !== "append") {
      throw new SessionParseFailure("corrupt_artifact", "assistant/message 只接受 fresh execution 的 append surfaceOp。")
    }
    const turn = requiredInteger(data, "turn", type)
    const step = requiredInteger(data, "step", type)
    const message = asRecord(data.message, `${type}.message`)
    const source = asRecord(message.source, `${type}.message.source`)
    if (message.role !== "assistant" || source.kind !== "model") {
      throw new SessionParseFailure("corrupt_artifact", "assistant/message provenance 不符合 rc.6 schema。")
    }
    const provider = requiredString(source, "provider", `${type}.message.source`)
    const model = requiredString(source, "model", `${type}.message.source`)
    if (!Array.isArray(message.content)) {
      throw new SessionParseFailure("corrupt_artifact", "assistant/message.content 必须是数组。")
    }
    const text = message.content
      .filter((block): block is JsonRecord => typeof block === "object" && block !== null && !Array.isArray(block))
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text as string)
      .join("")
    const metadata = {
      turn,
      step,
      provider,
      model,
      textBytes: Buffer.byteLength(text),
      textSha256: sha256(text),
    }
    return {
      event: { type, seq, time, metadata },
      evidence: {
        type: "message",
        trustLevel: "observed",
        summary: `Session 观察到 assistant/message（turn=${turn}, step=${step}）。`,
        metadata: { sessionEventType: type, seq, ...metadata },
      },
    }
  }

  if (type === "tool/call") {
    const turn = requiredInteger(data, "turn", type)
    const step = requiredInteger(data, "step", type)
    const callId = requiredString(data, "callId", type)
    const name = requiredString(data, "name", type)
    const argumentsText = requiredString(data, "arguments", type)
    const metadata = {
      turn,
      step,
      callId,
      name,
      argumentsBytes: Buffer.byteLength(argumentsText),
      argumentsSha256: sha256(argumentsText),
    }
    return {
      event: { type, seq, time, metadata },
      evidence: {
        type: "tool",
        trustLevel: "observed",
        summary: `Session 观察到 tool/call：${name}。`,
        metadata: { sessionEventType: type, seq, ...metadata },
      },
    }
  }

  if (type === "tool/result") {
    if (event.surfaceOp !== "append") {
      throw new SessionParseFailure("corrupt_artifact", "tool/result 只接受 fresh execution 的 append surfaceOp。")
    }
    const turn = requiredInteger(data, "turn", type)
    const step = requiredInteger(data, "step", type)
    const message = asRecord(data.message, `${type}.message`)
    const source = asRecord(message.source, `${type}.message.source`)
    const callId = requiredString(source, "callId", `${type}.message.source`)
    if (message.role !== "user" || source.kind !== "tool" || !Array.isArray(message.content)) {
      throw new SessionParseFailure("corrupt_artifact", "tool/result message 不符合 rc.6 schema。")
    }
    const block = asRecord(message.content[0], `${type}.message.content[0]`)
    if (block.type !== "tool-result" || block.toolCallId !== callId) {
      throw new SessionParseFailure("corrupt_artifact", "tool/result callId 关联不一致。")
    }
    if (block.isError !== undefined && typeof block.isError !== "boolean") {
      throw new SessionParseFailure("corrupt_artifact", "tool/result.isError 必须是 boolean。")
    }
    const isError = block.isError === true
    let error: { name: string; code: string } | undefined
    if (data.error !== undefined) {
      const rawError = asRecord(data.error, `${type}.error`)
      error = {
        name: requiredString(rawError, "name", `${type}.error`),
        code: requiredString(rawError, "code", `${type}.error`),
      }
    }
    const metadata = { turn, step, callId, isError, error }
    return {
      event: { type, seq, time, metadata },
      evidence: {
        type: "tool",
        trustLevel: "observed",
        summary: `Session 观察到 tool/result：${callId}（${isError ? "error" : "ok"}）。`,
        metadata: { sessionEventType: type, seq, ...metadata },
      },
    }
  }

  const turn = requiredInteger(data, "turn", type)
  const reason = asRecord(data.reason, `${type}.reason`)
  const reasonKind = requiredString(reason, "kind", `${type}.reason`)
  if (!TURN_END_REASONS.has(reasonKind)) {
    throw new SessionParseFailure("unknown_required_event", `未知 turn/end reason：${reasonKind}。`, "unsupported")
  }
  const metadata = { turn, reasonKind }
  return {
    event: { type: "turn/end", seq, time, metadata },
    evidence: {
      type: "message",
      trustLevel: "observed",
      summary: `Session 观察到 turn/end：${reasonKind}；该事件不拥有 DCOS 完成权。`,
      metadata: { sessionEventType: type, seq, ...metadata, governanceEffect: "none" },
    },
  }
}

function failureResult(input: {
  binding: HarnessSessionBinding
  artifactPaths?: string[]
  artifactCount?: number
  error: SessionParseFailure | HarnessSessionDiscoveryError
  format?: HarnessSessionFormat
}): HarnessSessionParseResult {
  return {
    executionId: input.binding.dcosExecutionId,
    status: input.error instanceof SessionParseFailure ? input.error.status : "unavailable",
    format: input.format ?? { kind: "unsupported", reason: input.error.message },
    artifactCount: input.artifactCount ?? 0,
    artifactPaths: input.artifactPaths ?? [],
    events: [],
    evidence: [],
    unknownEventCount: 0,
    ignoredKnownEventCount: 0,
    warnings: [input.error.message],
    errorCode: input.error.code,
    errorMessage: input.error.message,
  }
}

export function parseHarnessSessionArtifact(
  binding: HarnessSessionBinding,
  artifactPath: string,
  limits: HarnessSessionLimits = DEFAULT_HARNESS_SESSION_LIMITS,
): HarnessSessionParseResult {
  const candidatePath = isAbsolute(artifactPath)
    ? resolve(artifactPath)
    : resolve(binding.sessionRoot, artifactPath)
  const relativeArtifactPath = relative(binding.sessionRoot, candidatePath)
  let detectedFormat: HarnessSessionFormat | undefined
  try {
    const safeLimits = resolveHarnessSessionLimits(limits)
    if (binding.dshVersion !== SUPPORTED_DSH_SESSION_VERSION) {
      throw new SessionParseFailure(
        "unsupported_dsh_version",
        `不支持的 dsh Session 版本：${binding.dshVersion}。`,
        "unsupported",
      )
    }
    let canonicalRoot: string
    try {
      canonicalRoot = validateHarnessSessionBindingRoot(binding)
    } catch (error) {
      throw new SessionParseFailure(
        "path_escape",
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!isPathInside(canonicalRoot, candidatePath)) {
      throw new SessionParseFailure("path_escape", "Session artifact 不属于本次 execution root。")
    }
    const discovery = discoverHarnessSessionArtifacts(binding, safeLimits)
    const canonicalArtifact = discovery.artifactPaths[0]
    if (!samePathString(canonicalArtifact, candidatePath)) {
      throw new SessionParseFailure("path_escape", "请求的 artifact 不是本次 execution 唯一 transcript。")
    }
    const artifactInfoBefore = statSync(canonicalArtifact)
    if (!artifactInfoBefore.isFile()) {
      throw new SessionParseFailure("path_escape", "Session artifact 不是普通文件。")
    }
    if (
      artifactInfoBefore.size > safeLimits.maxFileBytes
      || artifactInfoBefore.size > safeLimits.maxTotalCompressedBytes
    ) {
      throw new SessionParseFailure("resource_limit", "Session artifact 压缩输入超出上限。")
    }

    const compressed = readFileSync(canonicalArtifact)
    const artifactInfoAfter = statSync(canonicalArtifact)
    if (
      compressed.byteLength !== artifactInfoBefore.size
      || compressed.byteLength > safeLimits.maxFileBytes
      || compressed.byteLength > safeLimits.maxTotalCompressedBytes
      || artifactInfoAfter.size !== artifactInfoBefore.size
      || artifactInfoAfter.mtimeMs !== artifactInfoBefore.mtimeMs
    ) {
      throw new SessionParseFailure("resource_limit", "Session artifact 在有界读取期间发生变化或超限。")
    }
    if (compressed.length < 4 || compressed.readUInt32LE(0) !== ZSTD_MAGIC) {
      throw new SessionParseFailure("unsupported_format", "Session artifact 不是受支持的 Zstandard JSONL。", "unsupported")
    }
    const deadline = Date.now() + safeLimits.parseDeadlineMs
    const headerFrames = scanZstdFrames(compressed, safeLimits.maxFrames, deadline, true)
    if (headerFrames.length === 0) {
      throw new SessionParseFailure("corrupt_artifact", "Session artifact 缺少 header。")
    }
    const headerLimits = {
      ...safeLimits,
      maxDecompressedBytes: Math.min(safeLimits.maxDecompressedBytes, safeLimits.maxLineBytes + 1),
    }
    const headerBytes = decompressFrames(compressed, headerFrames, headerLimits, deadline)
    const headerRecords = jsonlRecords(headerBytes, safeLimits, deadline, 1)
    if (headerRecords.length !== 1) {
      throw new SessionParseFailure("corrupt_artifact", "Session 首帧必须只包含一个 header record。")
    }

    const header = asRecord(headerRecords[0], "session header")
    const format = detectHarnessSessionFormat({
      compressed,
      dshVersion: binding.dshVersion,
      sessionVersion: header.version,
    })
    detectedFormat = format
    if (format.kind === "unsupported") {
      throw new SessionParseFailure(
        "unsupported_session_version",
        format.reason,
        "unsupported",
      )
    }
    const frames = scanZstdFrames(compressed, safeLimits.maxFrames, deadline)
    if (header.type !== "session") {
      throw new SessionParseFailure("corrupt_artifact", "Session header type 无效。")
    }
    const sessionId = requiredString(header, "id", "session header")
    requiredInteger(header, "createdAt", "session header")
    requiredInteger(header, "delegationDepth", "session header")
    const cwd = requiredString(header, "cwd", "session header")
    if (!sameWorkspaceClaim(cwd, binding.workspace)) {
      throw new SessionParseFailure("path_escape", "Session header cwd 与本次 execution workspace 不一致。")
    }

    const relativeParts = relative(canonicalRoot, canonicalArtifact).split(sep)
    if (
      relativeParts.length !== 3
      || relativeParts[0] !== projectKey(cwd)
      || relativeParts[1] !== encodeSegment(sessionId)
      || relativeParts[2] !== "session.jsonl.zstd"
    ) {
      throw new SessionParseFailure("corrupt_artifact", "Session artifact 布局与 rc.6 header 不自洽。")
    }

    const events: HarnessSessionAllowedEvent[] = []
    const evidence: HarnessEvidence[] = []
    let unknownEventCount = 0
    let ignoredKnownEventCount = 0
    let eventRecords: unknown[] = []
    if (frames.length > 1) {
      const remainingDecompressedBytes = safeLimits.maxDecompressedBytes - headerBytes.byteLength
      if (remainingDecompressedBytes <= 0) {
        throw new SessionParseFailure("resource_limit", "Session 解压输出超出上限。")
      }
      const eventBytes = decompressFrames(
        compressed,
        frames.slice(1),
        { ...safeLimits, maxDecompressedBytes: remainingDecompressedBytes },
        deadline,
      )
      eventRecords = jsonlRecords(eventBytes, safeLimits, deadline, safeLimits.maxEvents)
    }

    for (let index = 0; index < eventRecords.length; index += 1) {
      if (Date.now() > deadline) {
        throw new SessionParseFailure("resource_limit", "Session event 解析超出处理时限。")
      }
      const event = asRecord(eventRecords[index], `event[${index}]`)
      const type = requiredString(event, "type", `event[${index}]`)
      const seq = requiredInteger(event, "seq", `event[${index}]`)
      requiredInteger(event, "time", `event[${index}]`)
      if (seq !== index) {
        throw new SessionParseFailure("corrupt_artifact", "Session event seq 不连续。")
      }
      validateEventEnvelope(event, type, seq)
      if (!KNOWN_RC6_EVENT_TYPES.has(type)) {
        if (event.ignorable === true) {
          unknownEventCount += 1
          continue
        }
        throw new SessionParseFailure(
          "unknown_required_event",
          `未知且不可忽略的 Session event：${type}。`,
          "unsupported",
        )
      }
      if (!EVIDENCE_EVENT_TYPES.has(type)) {
        ignoredKnownEventCount += 1
        continue
      }
      const projected = projectAllowedEvent(event)
      events.push(projected.event)
      evidence.push(projected.evidence)
    }

    return {
      executionId: binding.dcosExecutionId,
      status: "supported",
      format,
      artifactCount: 1,
      artifactPaths: [relative(canonicalRoot, canonicalArtifact)],
      sessionId,
      events,
      evidence,
      unknownEventCount,
      ignoredKnownEventCount,
      warnings: unknownEventCount > 0
        ? [`已忽略 ${unknownEventCount} 个明确标记 ignorable 的未知事件。`]
        : [],
    }
  } catch (error) {
    if (error instanceof HarnessSessionDiscoveryError) {
      return failureResult({
        binding,
        artifactPaths: [relativeArtifactPath],
        artifactCount: 1,
        error,
        format: detectedFormat,
      })
    }
    const failure = error instanceof SessionParseFailure
      ? error
      : new SessionParseFailure("corrupt_artifact", error instanceof Error ? error.message : String(error))
    return failureResult({
      binding,
      artifactPaths: [relativeArtifactPath],
      artifactCount: 1,
      error: failure,
      format: detectedFormat,
    })
  }
}

export function parseHarnessSession(
  binding: HarnessSessionBinding,
  limits: HarnessSessionLimits = DEFAULT_HARNESS_SESSION_LIMITS,
  options: {
    onDiscoveryComplete?: (observation:
      | {
          status: "succeeded"
          artifactCount: number
          totalCompressedBytes: number
        }
      | {
          status: "failed" | "skipped"
          errorCode?: HarnessSessionParseErrorCode
        }
    ) => void
  } = {},
): HarnessSessionParseResult {
  const observeDiscovery = (observation: Parameters<NonNullable<typeof options.onDiscoveryComplete>>[0]) => {
    try {
      options.onDiscoveryComplete?.(observation)
    } catch {
      // Diagnostics are observational and cannot change Session parsing semantics.
    }
  }
  try {
    const safeLimits = resolveHarnessSessionLimits(limits)
    if (binding.dshVersion !== SUPPORTED_DSH_SESSION_VERSION) {
      observeDiscovery({ status: "skipped", errorCode: "unsupported_dsh_version" })
      throw new SessionParseFailure(
        "unsupported_dsh_version",
        `不支持的 dsh Session 版本：${binding.dshVersion}。`,
        "unsupported",
      )
    }
    const discovery = discoverHarnessSessionArtifacts(binding, safeLimits)
    observeDiscovery({
      status: "succeeded",
      artifactCount: discovery.artifactPaths.length,
      totalCompressedBytes: discovery.totalCompressedBytes,
    })
    return parseHarnessSessionArtifact(binding, discovery.artifactPaths[0], safeLimits)
  } catch (error) {
    if (error instanceof HarnessSessionDiscoveryError) {
      observeDiscovery({ status: "failed", errorCode: error.code })
      return failureResult({ binding, error })
    }
    if (error instanceof SessionParseFailure) {
      return failureResult({ binding, error })
    }
    const failure = new SessionParseFailure(
      "corrupt_artifact",
      error instanceof Error ? error.message : String(error),
    )
    return failureResult({ binding, error: failure })
  }
}
