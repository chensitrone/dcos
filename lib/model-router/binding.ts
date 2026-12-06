/**
 * ExecutionModelBinding:持久化 execution → model 绑定(one execution → one selected model)。
 * binding exists → use binding,不重新 route(§97);建立后不可原地改 Model(§57);
 * 幂等 duplicate / conflict fail closed / restart 保持(§96)。
 * 只存控制面字段(§94),不存 prompt / reasoning / hidden state / provider continuation。
 */
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { MODEL_BINDING_STORE_VERSION, type ExecutionModelBinding, type ModelBindingResult, type ModelSelectionPlan } from "@/lib/model-router/types"

export class ModelBindingError extends Error {
  constructor(message: string, readonly code = "model-binding-error") {
    super(message)
    this.name = "ModelBindingError"
  }
}

const ALLOWED_BINDING_KEYS = [
  "version", "executionId", "runtimePlanId", "modelPlanId", "runtimeId", "modelId",
  "provider", "modelDescriptorVersion", "requirementsDigest", "policyVersion", "createdAt", "providerFailureDomainId",
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("model binding store schema 校验失败: " + label, "store-corrupt")
}

function requireString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

function requireOptionalString(record: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

export function validateBindingStrict(value: unknown): ExecutionModelBinding {
  if (!isPlainObject(value)) fail("binding 必须是对象")
  const record = value
  for (const key of Object.keys(record)) {
    if (!(ALLOWED_BINDING_KEYS as readonly string[]).includes(key)) fail("binding 含未授权字段: " + key)
  }
  if (record.version !== MODEL_BINDING_STORE_VERSION) fail("binding version 未知: " + String(record.version))
  requireString(record, "executionId", "binding")
  requireString(record, "runtimePlanId", "binding")
  requireString(record, "modelPlanId", "binding")
  requireString(record, "runtimeId", "binding")
  requireString(record, "modelId", "binding")
  requireString(record, "provider", "binding")
  if (record.modelDescriptorVersion !== 1) fail("binding.modelDescriptorVersion 未知")
  requireString(record, "requirementsDigest", "binding")
  requireString(record, "policyVersion", "binding")
  requireString(record, "createdAt", "binding")
  requireOptionalString(record, "providerFailureDomainId", "binding")
  return record as unknown as ExecutionModelBinding
}

export class ModelBindingStore {
  constructor(private readonly root: string) {}

  private pathFor(executionId: string): string {
    const p = join(this.root, "bindings", executionId + ".json")
    if (!p.startsWith(this.root)) throw new DurableStoreError("非法路径", "store-io")
    return p
  }

  async loadBinding(executionId: string): Promise<ExecutionModelBinding | null> {
    const value = await readJsonFile<unknown>(this.pathFor(executionId))
    if (value === null) return null
    return validateBindingStrict(value)
  }

  async saveBinding(binding: ExecutionModelBinding): Promise<void> {
    await atomicWriteJson(this.pathFor(binding.executionId), binding)
  }
}

/**
 * 绑定执行(幂等):已绑定相同 modelPlanId+modelId → already_bound;
 * 已绑定不同模型 → model_binding_conflict(绝不覆盖)。
 * plan 必须属于该 execution(§18 model_plan_execution_mismatch)。
 */
export async function bindExecutionModel(input: {
  store: ModelBindingStore
  plan: ModelSelectionPlan
  runtimePlanId: string
  provider: string
  /** 可选:调用方声明的目标 execution(§18 plan 不可跨 execution 重放)。 */
  expectedExecutionId?: string
  now?: () => Date
}): Promise<ModelBindingResult> {
  if (input.plan.selectedModelId === undefined) {
    throw new ModelBindingError("binding 要求 plan 已 selected", "model-binding-error")
  }
  if (input.expectedExecutionId !== undefined && input.expectedExecutionId !== input.plan.executionId) {
    return { kind: "model_plan_execution_mismatch", detail: "plan.executionId=" + input.plan.executionId + " ≠ 目标 " + input.expectedExecutionId }
  }
  const executionId = input.plan.executionId
  const existing = await input.store.loadBinding(executionId)
  const candidate: ExecutionModelBinding = {
    version: 1,
    executionId,
    runtimePlanId: input.runtimePlanId,
    modelPlanId: input.plan.modelPlanId,
    runtimeId: input.plan.runtimeId,
    modelId: input.plan.selectedModelId,
    provider: input.provider,
    providerFailureDomainId: input.provider,
    modelDescriptorVersion: 1,
    requirementsDigest: input.plan.requirementsDigest,
    policyVersion: input.plan.policyVersion,
    createdAt: (input.now ?? (() => new Date()))().toISOString(),
  }
  if (existing) {
    if (existing.modelPlanId === candidate.modelPlanId && existing.modelId === candidate.modelId) {
      return { kind: "already_bound", binding: existing }
    }
    return {
      kind: "model_binding_conflict",
      existing,
      attempted: { modelPlanId: candidate.modelPlanId, modelId: candidate.modelId },
    }
  }
  await input.store.saveBinding(candidate)
  return { kind: "bound", binding: candidate }
}
