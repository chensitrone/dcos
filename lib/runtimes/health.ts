/**
 * Runtime Health model（DCOS-RUNTIME-HEALTH-RELIABILITY-1）。
 *
 * Capability says "can". Health evidence says "can now". Reliability says "how often recently".
 * 原则:
 *  - A Runtime does not certify its own health(分类 authority 在 DCOS)。
 *  - unknown != healthy。
 *  - stale 不是 healthy。
 *  - Health failure 不创建 Execution(不污染 reliability stats)。
 */
import { createHash } from "node:crypto"

export const RUNTIME_HEALTH_POLICY_VERSION = "runtime-health-policy-v1"

export type RuntimeHealthStatus = "healthy" | "degraded" | "unhealthy" | "unknown"

export type RuntimeHealthReasonCode =
  | "ok"
  | "binary_missing"
  | "process_unreachable"
  | "endpoint_unreachable"
  | "authentication_failed"
  | "required_service_unavailable"
  | "worker_unavailable"
  | "probe_timeout"
  | "probe_invalid_response"
  | "unknown"

export type RuntimeHealthEvidence = {
  runtimeId: string
  status: RuntimeHealthStatus
  observedAt: string
  validUntil: string
  evidenceType: string
  evidenceVersion: string
  reasonCode: RuntimeHealthReasonCode
  /** 可选版本串(allowlisted,非 raw stdout)。 */
  version?: string
}

export type RuntimeHealthProbeOptions = {
  /** 静态 TTL(ms)。 */
  ttlMs: number
  /** probe timeout(ms)。 */
  probeTimeoutMs: number
  now?: () => Date
}

export const DEFAULT_HEALTH_OPTIONS: RuntimeHealthProbeOptions = {
  ttlMs: 60_000,
  probeTimeoutMs: 10_000,
}

/** 纯函数:证据是否 fresh(注入 clock,确定性)。 */
export function isHealthFresh(evidence: RuntimeHealthEvidence, now: Date): boolean {
  return new Date(evidence.validUntil).getTime() > now.getTime()
}

export function isHealthStale(evidence: RuntimeHealthEvidence, now: Date): boolean {
  return !isHealthFresh(evidence, now)
}

export function healthEvidenceDigest(evidence: RuntimeHealthEvidence): string {
  const canonical = [
    evidence.runtimeId,
    evidence.status,
    evidence.observedAt,
    evidence.validUntil,
    evidence.reasonCode,
    evidence.evidenceVersion,
  ].join("|")
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16)
}

/**
 * 分类 policy:probe observation → status。
 * 分类 authority 在 DCOS;probe 只提供事实。
 */
export function classifyHealth(input: {
  runtimeId: string
  probeSucceeded: boolean
  reasonCode: RuntimeHealthReasonCode
  observedAt: Date
  options: RuntimeHealthProbeOptions
  version?: string
}): RuntimeHealthEvidence {
  const status: RuntimeHealthStatus = input.probeSucceeded
    ? input.reasonCode === "ok"
      ? "healthy"
      : "degraded"
    : "unhealthy"
  const observedAt = input.observedAt.toISOString()
  return {
    runtimeId: input.runtimeId,
    status,
    observedAt,
    validUntil: new Date(input.observedAt.getTime() + input.options.ttlMs).toISOString(),
    evidenceType: "runtime-health-probe",
    evidenceVersion: RUNTIME_HEALTH_POLICY_VERSION,
    reasonCode: input.probeSucceeded ? input.reasonCode : input.reasonCode,
    version: input.version,
  }
}

/** unknown 证据(fresh 但无结论;用于 corrupt/missing store)。 */
export function unknownEvidence(runtimeId: string, observedAt: Date, options: RuntimeHealthProbeOptions): RuntimeHealthEvidence {
  return {
    runtimeId,
    status: "unknown",
    observedAt: observedAt.toISOString(),
    validUntil: new Date(observedAt.getTime() + options.ttlMs).toISOString(),
    evidenceType: "runtime-health-probe",
    evidenceVersion: RUNTIME_HEALTH_POLICY_VERSION,
    reasonCode: "unknown",
  }
}
