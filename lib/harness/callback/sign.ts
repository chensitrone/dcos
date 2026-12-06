import { createHmac, timingSafeEqual } from "node:crypto"
import { canonicalCallbackBytes } from "@/lib/harness/callback/canonicalize"
import type { HarnessCallbackEnvelopeV1 } from "@/lib/harness/callback/types"

/** 用 execution-scoped secret 对 canonical bytes 计算 HMAC-SHA256。 */
export function signCallbackEnvelope(
  envelope: HarnessCallbackEnvelopeV1,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(canonicalCallbackBytes(envelope))
    .digest("hex")
}

/** 恒定时间比较；长度不一致先安全拒绝，不做任何 early-exit 信息泄漏。 */
export function verifyCallbackSignature(
  envelope: HarnessCallbackEnvelopeV1,
  secret: string,
): boolean {
  const expected = Buffer.from(signCallbackEnvelope(envelope, secret), "hex")
  const supplied = Buffer.from(envelope.integrity.signature, "hex")
  if (expected.length !== supplied.length) return false
  return timingSafeEqual(expected, supplied)
}
