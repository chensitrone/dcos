import { createHash } from "node:crypto"
import type { HarnessCallbackEnvelopeV1 } from "@/lib/harness/callback/types"
import type { HarnessEvidence } from "@/lib/harness/types"

/**
 * 稳定 canonical 序列化:同一逻辑 payload 必须生成相同签名输入。
 * 不使用 JSON.stringify(untrustedObject) 直接签名——字段顺序、空白、键序
 * 都不影响签名,且安全关键字段全部纳入。
 */

/** 规范化字符串:去除首尾空白,拒绝内部控制字符污染签名输入。 */
function canonicalText(value: string): string {
  const trimmed = value.trim()
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(trimmed)) {
    throw new Error("callback canonical: 字段含非法控制字符")
  }
  return trimmed
}

function canonicalOptionalText(value: string | undefined | null): string {
  return value === undefined || value === null ? "" : canonicalText(value)
}

/** Evidence 列表的稳定 digest:先对每项字段做稳定序列化,再整体 SHA-256。 */
export function evidenceDigest(evidence: HarnessEvidence[] | undefined): string {
  const lines: string[] = []
  for (const item of evidence ?? []) {
    const meta = item.metadata === undefined ? "" : JSON.stringify(item.metadata, Object.keys(item.metadata).sort())
    lines.push([
      canonicalText(item.type),
      canonicalText(item.summary),
      item.trustLevel ?? "",
      canonicalOptionalText(item.uri),
      meta,
    ].join("|"))
  }
  lines.sort()
  return createHash("sha256").update(lines.join("\n")).digest("hex")
}

/**
 * 语义 payload digest:覆盖 result + evidence(不含 callbackId/sentAt 等消息身份)。
 * 用于幂等 duplicate/conflict 判定:同 idempotencyKey + 同语义 → duplicate;
 * 同 idempotencyKey + 不同语义 → conflict。
 */
export function callbackSemanticDigest(envelope: HarnessCallbackEnvelopeV1): string {
  const semantic = [
    envelope.result.status,
    envelope.result.exitCode === undefined || envelope.result.exitCode === null
      ? ""
      : String(envelope.result.exitCode),
    canonicalText(envelope.result.summary ?? ""),
    envelope.runtime.provider,
    envelope.runtime.version ?? "",
    evidenceDigest(envelope.evidence),
  ].join("\n")
  return createHash("sha256").update(semantic).digest("hex")
}

/**
 * 签名输入 = 版本 + 消息身份 + 结果 + evidence digest。
 * 顺序固定;任何字段变化都会改变 canonical bytes。
 */
export function canonicalCallbackBytes(envelope: HarnessCallbackEnvelopeV1): Buffer {
  const parts: string[] = [
    String(envelope.version),
    canonicalText(envelope.callbackId),
    canonicalText(envelope.executionId),
    canonicalText(envelope.runtime.provider),
    canonicalOptionalText(envelope.runtime.version),
    envelope.result.status,
    envelope.result.exitCode === undefined || envelope.result.exitCode === null
      ? ""
      : String(envelope.result.exitCode),
    canonicalText(envelope.result.summary ?? ""),
    canonicalText(envelope.sentAt),
    canonicalText(envelope.idempotencyKey),
    evidenceDigest(envelope.evidence),
  ]
  return Buffer.from(parts.join("\n"), "utf8")
}