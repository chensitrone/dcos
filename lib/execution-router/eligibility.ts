import { createHash } from "node:crypto"
import {
  type ExecutionRequirements,
  type RuntimeDescriptor,
  type RuntimeRejection,
} from "@/lib/execution-router/types"

/**
 * Hard constraints(FILTER 先于 SCORE)。
 * 顺序:enabled → required capability → workspace isolation → trace firewall → security level。
 * 任何硬约束不满足即 ineligible,软评分不得救回。
 */
export function isEligible(
  runtime: RuntimeDescriptor,
  requirements: ExecutionRequirements,
): { eligible: true } | { eligible: false; rejection: RuntimeRejection } {
  if (!runtime.availability.enabled) {
    return { eligible: false, rejection: { runtimeId: runtime.id, reason: "disabled", detail: "runtime 未启用。" } }
  }
  const missing = requirements.requiredCapabilities.filter((cap) => !runtime.capabilities.includes(cap))
  if (missing.length > 0) {
    return { eligible: false, rejection: { runtimeId: runtime.id, reason: "missing_capability", detail: "缺少必需能力: " + missing.join(",") } }
  }
  if (requirements.requiresWorkspaceIsolation && !runtime.security.supportsWorkspaceBoundary) {
    return { eligible: false, rejection: { runtimeId: runtime.id, reason: "no_workspace_isolation", detail: "任务要求 workspace 隔离但 runtime 不支持。" } }
  }
  if (requirements.requiresTraceFirewall && !runtime.security.supportsTraceFirewall) {
    return { eligible: false, rejection: { runtimeId: runtime.id, reason: "no_trace_firewall", detail: "任务要求 Trace Firewall 但 runtime 不支持。" } }
  }
  if (requirements.securityLevel === "high" && runtime.security.isolationLevel !== "workspace") {
    return { eligible: false, rejection: { runtimeId: runtime.id, reason: "security_level_insufficient", detail: "high 安全级要求 workspace 隔离。" } }
  }
  if (requirements.securityLevel === "restricted" && runtime.security.isolationLevel === "process") {
    return { eligible: false, rejection: { runtimeId: runtime.id, reason: "security_level_insufficient", detail: "restricted 安全级不接受 process 级隔离。" } }
  }
  return { eligible: true }
}

/** 需求摘要(审计用,不记录整段 instruction)。 */
export function requirementsDigest(requirements: ExecutionRequirements): string {
  const canonical = [
    requirements.taskId,
    requirements.requiredCapabilities.slice().sort().join(","),
    (requirements.preferredCapabilities ?? []).slice().sort().join(","),
    requirements.securityLevel ?? "normal",
    requirements.costPreference ?? "balanced",
    requirements.latencyPreference ?? "balanced",
    String(requirements.requiresWorkspaceIsolation ?? false),
    String(requirements.requiresTraceFirewall ?? false),
    requirements.artifactPortability ?? "none",
    requirements.preferredModelClass ?? "",
  ].join("|")
  return createHash("sha256").update(canonical).digest("hex")
}