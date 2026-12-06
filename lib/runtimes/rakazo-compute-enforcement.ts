/**
 * Rakazo Compute Enforcement（DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1）。
 *
 * 把 ComputeIntent(二维) → exact enforcement plan → supervisor resources →
 * Docker HostConfig → inspect readback → applied evidence。
 * 核心 invariant:Requested compute is not applied compute until independently verified.
 * Applied resource truth 来自 substrate(docker inspect),不是 agent self-report。
 *
 * 实测(2026-08-17):supervisor POST /computers resources → HostConfig.Memory/NanoCpus
 * → inspect readback exact match(536870912|500000000 与独立 docker inspect 一致)。
 */
import { createHash } from "node:crypto"

/** 二维模型:Environment × Resource(§十一;dev ≠ 线性更高资源档)。 */
export type ComputeEnvironmentClass = "general" | "development"
export type ComputeResourceClass = "light" | "standard" | "high"

export type ComputeIntent = {
  environmentClass: ComputeEnvironmentClass
  resourceClass: ComputeResourceClass
}

/** Legacy profile 兼容映射(§四十)。 */
export const LEGACY_PROFILE_TO_INTENT: Record<string, ComputeIntent> = {
  light: { environmentClass: "general", resourceClass: "light" },
  standard: { environmentClass: "general", resourceClass: "standard" },
  dev: { environmentClass: "development", resourceClass: "standard" },
  high: { environmentClass: "general", resourceClass: "high" },
}

export function normalizeLegacyProfile(profile: string): ComputeIntent {
  const intent = LEGACY_PROFILE_TO_INTENT[profile]
  if (!intent) throw new Error("profile_not_supported: " + profile)
  return intent
}

/**
 * Static resource mapping（§十四;保守值,适配当前宿主 32GB/WSL2 安全范围,不虚构性能意义）。
 * 单位:Docker 契约——Memory=bytes,NanoCpus=10^9 per CPU(实测 inspect 返回一致)。
 */
export const RESOURCE_CLASSES: Record<ComputeResourceClass, { memoryBytes: number; nanoCpus: number }> = {
  light: { memoryBytes: 512 * 1024 * 1024, nanoCpus: 500_000_000 },
  standard: { memoryBytes: 1024 * 1024 * 1024, nanoCpus: 1_000_000_000 },
  high: { memoryBytes: 2048 * 1024 * 1024, nanoCpus: 2_000_000_000 },
}

export const COMPUTE_ENFORCEMENT_POLICY_VERSION = "rakazo-compute-enforcement-v1"
export const DEV_ENVIRONMENT_PLAN_VERSION = "rakazo-dev-environment-v1"

/** Environment registry(§六十八:production code,非 test fixture)。imageDigest 为构建时解析的 immutable id(证据见工单文档)。 */
export const RAKAZO_ENVIRONMENTS: Record<
  ComputeEnvironmentClass,
  { imageRef: string; imageDigest: string; contractVersion: string; requiredCapabilities: readonly string[] }
> = {
  general: {
    imageRef: "rakazo/computer:local",
    imageDigest: "sha256:878ddd9ebaf020779ee88cae27d80402dbfd70944edd7e5485a40b03ea4a880d",
    contractVersion: "general-v1",
    requiredCapabilities: ["browser_interaction", "shell_execution", "file_read", "file_write"],
  },
  development: {
    imageRef: "rakazo/computer:dev-v1",
    imageDigest: "sha256:9a2a043fdf540a9d24440692326b8a3cda785a94d983421a6ae7279b70b411e1",
    contractVersion: "development-v1",
    requiredCapabilities: ["git", "node", "npm", "shell_execution", "file_read", "file_write"],
  },
}

/** Enforcement plan:abstract intent → substrate 参数(只含真实可实施字段,版本化)。 */
export type RakazoComputeEnforcementPlan = {
  environmentClass: ComputeEnvironmentClass
  resourceClass: ComputeResourceClass
  docker: { memoryBytes: number; nanoCpus: number }
  /** DCOS-RAKAZO-DEV-ENVIRONMENT-1:environment image identity(immutable digest 绑定)。 */
  imageRef: string
  imageDigest: string
  policyVersion: string
}

export function buildEnforcementPlan(
  intent: ComputeIntent,
  policyVersion: string = COMPUTE_ENFORCEMENT_POLICY_VERSION,
): RakazoComputeEnforcementPlan {
  const res = RESOURCE_CLASSES[intent.resourceClass]
  const env = RAKAZO_ENVIRONMENTS[intent.environmentClass]
  return {
    environmentClass: intent.environmentClass,
    resourceClass: intent.resourceClass,
    docker: { memoryBytes: res.memoryBytes, nanoCpus: res.nanoCpus },
    imageRef: env.imageRef,
    imageDigest: env.imageDigest,
    policyVersion,
  }
}

export function enforcementPlanDigest(plan: RakazoComputeEnforcementPlan): string {
  const canonical = [
    plan.environmentClass,
    plan.resourceClass,
    String(plan.docker.memoryBytes),
    String(plan.docker.nanoCpus),
    plan.policyVersion,
  ].join("|")
  return createHash("sha256").update(canonical).digest("hex")
}

/** Applied evidence:allowlisted substrate 字段(§二十四-二十六;不持久 raw inspect/env/secrets)。 */
export type AppliedComputeEvidence = {
  executionId: string
  dispatchId?: string
  containerIdDigest: string
  requested: { memoryBytes: number; nanoCpus: number }
  applied: { memoryBytes: number; nanoCpus: number }
  environmentClass?: ComputeEnvironmentClass
  imageDigest?: string
  verifiedAt: string
  verifier: "dcos"
}

export function containerIdDigest(containerId: string): string {
  return createHash("sha256").update(containerId).digest("hex").slice(0, 16)
}

/** Integrity:requested(enforcement plan) == applied(inspect readback)(§二十七-二十九;environment image §二十五)。 */
export function verifyRequestedVsApplied(input: {
  plan: RakazoComputeEnforcementPlan
  applied?: {
    memoryBytes?: number
    nanoCpus?: number
    imageDigest?: string | null
  } | null
}): { ok: true; applied: { memoryBytes: number; nanoCpus: number; imageDigest: string } } | { ok: false; reason: string } {
  if (!input.applied || input.applied.memoryBytes === undefined || input.applied.nanoCpus === undefined) {
    return { ok: false, reason: "compute_enforcement_conflict: 缺少 applied evidence(Docker readback),不允许视为 enforced。" }
  }
  if (input.applied.memoryBytes !== input.plan.docker.memoryBytes) {
    return {
      ok: false,
      reason:
        "compute_enforcement_conflict: requested.memory=" + input.plan.docker.memoryBytes +
        " ≠ applied.memory=" + input.applied.memoryBytes + ";fail closed。",
    }
  }
  if (input.applied.nanoCpus !== input.plan.docker.nanoCpus) {
    return {
      ok: false,
      reason:
        "compute_enforcement_conflict: requested.cpu=" + input.plan.docker.nanoCpus +
        " ≠ applied.cpu=" + input.applied.nanoCpus + ";fail closed。",
    }
  }
  // DCOS-RAKAZO-DEV-ENVIRONMENT-1:environment image identity 强一致(mismatch → environment_enforcement_conflict)
  if (input.plan.imageDigest && (!input.applied.imageDigest || input.applied.imageDigest !== input.plan.imageDigest)) {
    return {
      ok: false,
      reason:
        "environment_enforcement_conflict: expected imageDigest=" + input.plan.imageDigest +
        " ≠ applied imageDigest=" + (input.applied.imageDigest ?? "missing") + ";fail closed。",
    }
  }
  return {
    ok: true,
    applied: {
      memoryBytes: input.applied.memoryBytes,
      nanoCpus: input.applied.nanoCpus,
      imageDigest: input.applied.imageDigest ?? "",
    },
  }
}
