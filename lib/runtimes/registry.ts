/**
 * Production Runtime Assembly（DCOS-RAKAZO-ORCHESTRATOR-INTEGRATION-1 §84-§89）。
 *
 * 把 REAL Runtime 组装成 Router 的正式候选集合：
 *   deepseek-harness / hermes-agent / rakazo
 *
 * 原则：
 * - 缺配置(如 RAKAZO_PASSWORD 未设)不得导致 DCOS boot crash → 该 runtime 不加入集合,
 *   由 Router 表达为 candidate unavailable / no_route。
 * - descriptor 是 DCOS registry/config 状态,不是 runtime 自报;availability.enabled 静态声明。
 * - Router 只看 descriptor/requirements/policy,绝不接触 credential(Router 不读任何 _PASSWORD/_KEY env)。
 * - 不动态健康探测(execution-time 失败是 execution-time 的事)。
 */
import type { ExecutionRequirements, ExecutionRuntime, RuntimeDescriptor } from "@/lib/execution-router/types"
import { DeepSeekHarnessRuntime } from "./harness-runtime"
import { HermesRuntime } from "./hermes-runtime"
import { RakazoRuntime, RAKAZO_RUNTIME_ID } from "./rakazo-runtime"
import { EdgeRuntime, EDGE_RUNTIME_ID } from "./edge-runtime"

export type ProductionRuntimeEntry = {
  descriptor: RuntimeDescriptor
  runtime: ExecutionRuntime
}

/** 组装 production Runtime 候选集。enabled 可由 env 显式关闭(默认启用)。 */
export function buildProductionRuntimes(env: NodeJS.ProcessEnv = process.env): ProductionRuntimeEntry[] {
  const entries: ProductionRuntimeEntry[] = []

  // deepseek-harness:需要 dsh 环境(凭据在 execution-time 解析,这里只按开关)
  if (env.HARNESS_ENABLED !== "false") {
    try {
      const harness = new DeepSeekHarnessRuntime({
        projectRoot: env.DCOS_PROJECT_ROOT ?? ".",
        timeoutMs: env.HARNESS_TIMEOUT_MS ? Number(env.HARNESS_TIMEOUT_MS) : 180_000,
      })
      entries.push({ descriptor: harness.descriptor(), runtime: harness })
    } catch {
      // descriptor 构造失败 → 不加入(不 crash boot)
    }
  }

  // hermes-agent:需要 hermes 二进制(execution-time 解析)
  if (env.HERMES_ENABLED !== "false") {
    try {
      const hermes = new HermesRuntime({
        projectRoot: env.DCOS_PROJECT_ROOT ?? ".",
        hermesBin: env.HERMES_BIN,
        model: env.HERMES_MODEL,
        provider: env.HERMES_PROVIDER,
        timeoutMs: env.HERMES_TIMEOUT_MS ? Number(env.HERMES_TIMEOUT_MS) : 300_000,
      })
      entries.push({ descriptor: hermes.descriptor(), runtime: hermes })
    } catch {
      // 同上
    }
  }

  // rakazo:缺 RAKAZO_PASSWORD 等配置 → 不加入(Router 表达 no_route/不可用)
  if (env.RAKAZO_ENABLED !== "false") {
    try {
      const rakazo = new RakazoRuntime({
        baseUrl: env.RAKAZO_BASE_URL,
        email: env.RAKAZO_EMAIL,
        password: env.RAKAZO_PASSWORD,
        botId: env.RAKAZO_BOT_ID,
        botName: env.RAKAZO_BOT_NAME,
        timeoutMs: env.RAKAZO_TIMEOUT_MS ? Number(env.RAKAZO_TIMEOUT_MS) : undefined,
      })
      if (!rakazo.configured()) {
        // 未配置 → 不进候选集(boot 不 crash;任务要求 browser 时表达 no_route)
      } else {
        entries.push({ descriptor: rakazo.descriptor(), runtime: rakazo })
      }
    } catch {
      // 同上
    }
  }

  // edge provider: registration only, disabled by default
  if (env.EDGE_ENABLED !== "false") {
    try {
      const edge = new EdgeRuntime()
      entries.push({ descriptor: edge.descriptor(), runtime: edge })
    } catch {
      // descriptor 构造失败 → 不加入(不 crash boot)
    }
  }

  return entries
}

/** 按 runtimeId 解析实例;找不到返回 undefined。 */
export function resolveRuntime(
  entries: ProductionRuntimeEntry[],
  runtimeId: string,
): ExecutionRuntime | undefined {
  return entries.find((e) => e.descriptor.id === runtimeId)?.runtime
}

/** Router 候选描述(只暴露 descriptor,不暴露实例/凭据)。 */
export function runtimeDescriptors(entries: ProductionRuntimeEntry[]): RuntimeDescriptor[] {
  return entries.map((e) => e.descriptor)
}

/** 默认要求(caller 未提供时):最低限度 file_read 保守默认,绝不自动选重型 Runtime。 */
export function defaultRequirements(taskId: string): ExecutionRequirements {
  return {
    taskId,
    requiredCapabilities: ["file_read"],
    costPreference: "minimize",
  }
}

export { RAKAZO_RUNTIME_ID }
