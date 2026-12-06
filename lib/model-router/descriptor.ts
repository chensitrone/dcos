/**
 * Model Descriptors:DCOS 静态 config/registry(不是模型自报)。
 * 兼容性单一真相源 = ModelDescriptor.supportedRuntimeIds;
 * 若 RuntimeDescriptor 声明 supportedModelIds,必须与模型声明一致,否则 config_conflict fail closed。
 *
 * 真实 Harness 审计(dsh 0.1.0-rc.6):invocation 只构造 --profile headless [--patch] + task argv,
 * env allowlist 无模型选择变量、无 --model CLI 参数 → 当前真实契约不支持显式多模型。
 * 因此:deepseek-harness-default 为 runtime-default(真实绑定,provider 模型身份未独立验证);
 * 多模型竞争使用明确 MOCK descriptors。
 */
import type { ModelDescriptor } from "@/lib/model-router/types"
import type { RuntimeDescriptor } from "@/lib/execution-router/types"

/** 真实 Harness runtime-default 模型(真实 dsh 执行入口;model identity 未独立验证)。 */
export function createDeepseekDefaultModelDescriptor(options?: { enabled?: boolean }): ModelDescriptor {
  return {
    descriptorVersion: 1,
    id: "deepseek-harness-default",
    provider: "deepseek",
    model: "runtime-default",
    supportedRuntimeIds: ["deepseek-harness"],
    capabilities: ["general_reasoning", "structured_output"],
    contextClass: "medium",
    economics: { costClass: "low" },
    performance: { latencyClass: "balanced" },
    reliability: { class: "pilot" },
    security: { hiddenStatePortable: false },
    availability: { enabled: options?.enabled ?? true },
    origin: "runtime-default",
    priority: 10,
  }
}

/** MOCK:coder 模型(能力更强但更贵,可靠性 experimental)。 */
export function createMockDeepseekCoderDescriptor(options?: { enabled?: boolean }): ModelDescriptor {
  return {
    descriptorVersion: 1,
    id: "mock-deepseek-coder",
    provider: "deepseek-mock",
    model: "coder-v2",
    supportedRuntimeIds: ["deepseek-harness"],
    capabilities: ["code_reasoning", "structured_output", "long_context"],
    contextClass: "large",
    economics: { costClass: "high" },
    performance: { latencyClass: "balanced" },
    reliability: { class: "experimental" },
    security: { hiddenStatePortable: false },
    availability: { enabled: options?.enabled ?? true },
    origin: "mock",
    priority: 5,
  }
}

/** MOCK:fast 模型(低成本低延迟,能力弱)。 */
export function createMockDeepseekFastDescriptor(options?: { enabled?: boolean }): ModelDescriptor {
  return {
    descriptorVersion: 1,
    id: "mock-deepseek-fast",
    provider: "deepseek-mock",
    model: "fast-v1",
    supportedRuntimeIds: ["deepseek-harness"],
    capabilities: ["general_reasoning", "fast_response"],
    contextClass: "small",
    economics: { costClass: "low" },
    performance: { latencyClass: "fast" },
    reliability: { class: "experimental" },
    security: { hiddenStatePortable: false },
    availability: { enabled: options?.enabled ?? true },
    origin: "mock",
    priority: 3,
  }
}

/** MOCK:仅兼容 MockCodex Runtime(用于 runtime-incompatible 场景)。 */
export function createMockCodexGptDescriptor(options?: { enabled?: boolean }): ModelDescriptor {
  return {
    descriptorVersion: 1,
    id: "mock-codex-gpt",
    provider: "openai-mock",
    model: "gpt-mock-v1",
    supportedRuntimeIds: ["mock-codex"],
    capabilities: ["code_generation", "code_reasoning", "general_reasoning"],
    contextClass: "large",
    economics: { costClass: "high" },
    performance: { latencyClass: "balanced" },
    reliability: { class: "experimental" },
    security: { hiddenStatePortable: false },
    availability: { enabled: options?.enabled ?? true },
    origin: "mock",
    priority: 1,
  }
}

/**
 * Hermes Runtime 默认模型(runtime-default;真实调用经 `hermes -m <model>` 显式传递)。
 * provider=deepseek,model=deepseek-v4-flash(本机 hermes status 审计确认)。
 */
export function createHermesAgentDefaultModelDescriptor(options?: { enabled?: boolean }): ModelDescriptor {
  return {
    descriptorVersion: 1,
    id: "hermes-agent-default",
    provider: "deepseek",
    model: "deepseek-v4-flash",
    supportedRuntimeIds: ["hermes-agent"],
    capabilities: ["general_reasoning", "tool_reasoning", "structured_output"],
    contextClass: "medium",
    economics: { costClass: "medium" },
    performance: { latencyClass: "balanced" },
    reliability: { class: "pilot" },
    security: { hiddenStatePortable: false },
    availability: { enabled: options?.enabled ?? true },
    origin: "runtime-default",
    priority: 4,
  }
}

/**
 * Hermes / OpenRouter 真实模型(PROVIDER-DIVERSITY-1):provider=openrouter,model=openai/gpt-4o-mini。
 * 真实调用契约(本机实测):hermes -z <task> --provider openrouter -m openai/gpt-4o-mini --cli --no-restore-cwd。
 * 与 DeepSeek 属不同 provider failure domain。
 */
export function createHermesOpenRouterModelDescriptor(options?: { enabled?: boolean }): ModelDescriptor {
  return {
    descriptorVersion: 1,
    id: "hermes-openrouter-gpt4o-mini",
    provider: "openrouter",
    model: "openai/gpt-4o-mini",
    supportedRuntimeIds: ["hermes-agent"],
    capabilities: ["general_reasoning", "structured_output", "tool_reasoning"],
    contextClass: "medium",
    economics: { costClass: "medium" },
    performance: { latencyClass: "balanced" },
    reliability: { class: "pilot" },
    security: { hiddenStatePortable: false },
    availability: { enabled: options?.enabled ?? true },
    origin: "real",
    priority: 6,
  }
}

export function createHarnessModelSet(options?: { defaultEnabled?: boolean; coderEnabled?: boolean; fastEnabled?: boolean; codexEnabled?: boolean }): ModelDescriptor[] {
  return [
    createDeepseekDefaultModelDescriptor({ enabled: options?.defaultEnabled ?? true }),
    createMockDeepseekCoderDescriptor({ enabled: options?.coderEnabled ?? true }),
    createMockDeepseekFastDescriptor({ enabled: options?.fastEnabled ?? true }),
    createMockCodexGptDescriptor({ enabled: options?.codexEnabled ?? true }),
  ]
}

/**
 * 兼容性一致性检查(§48):runtime 声明 supportedModelIds 时必须与 model.supportedRuntimeIds 一致。
 * 不一致 → config_conflict(绝不猜)。返回 conflict:false 表示一致。
 */
export function checkModelRuntimeConsistency(
  runtime: RuntimeDescriptor,
  model: ModelDescriptor,
): { conflict: false } | { conflict: true; detail: string } {
  if (runtime.supportedModelIds === undefined) return { conflict: false }
  if (!runtime.supportedModelIds.includes(model.id)) {
    return { conflict: true, detail: "runtime 声明不支持该模型(配置冲突)" }
  }
  return { conflict: false }
}
