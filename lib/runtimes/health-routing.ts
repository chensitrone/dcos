/**
 * Runtime health/reliability → routing 输入的生产接入(DCOS-RUNTIME-HEALTH-RELIABILITY-1)。
 * 流程:load fresh evidence → 有则用;无/stale → probe once → classify → persist → 用。
 * probe 失败 → unknown(fail closed)。single-flight 由调用方按需(每路由一次 probe,TTL 内复用)。
 * 不创建 Task/Execution;不读/持久 credential。
 */
import { RuntimeHealthStore } from "./health-store"
import { classifyHealth, isHealthFresh, DEFAULT_HEALTH_OPTIONS, type RuntimeHealthEvidence } from "./health"
import { probeRuntime, type RuntimeProbeResult } from "./health-probes"
import type { RuntimeHealthStatus } from "./health"
import { deriveReliabilitySnapshots, type RuntimeReliabilitySnapshot } from "./reliability"
import { deriveCostSnapshots, type RuntimeCostSnapshot } from "./cost"
import { ExecutionCostStore } from "./cost-store"

export type RuntimeHealthInput = { status: RuntimeHealthStatus; fresh: boolean }

export type RuntimeHealthRoutingInput = {
  healthByRuntime: Record<string, RuntimeHealthInput>
  reliabilityByRuntime: Record<string, RuntimeReliabilitySnapshot>
  costByRuntime: Record<string, RuntimeCostSnapshot>
}

export async function resolveRuntimeHealthRouting(input: {
  runtimeIds: string[]
  storeRoot: string
  executionRoot?: string
  costRoot?: string
  ttlMs?: number
  probeTimeoutMs?: number
  now?: () => Date
}): Promise<RuntimeHealthRoutingInput> {
  const options = {
    ttlMs: input.ttlMs ?? DEFAULT_HEALTH_OPTIONS.ttlMs,
    probeTimeoutMs: input.probeTimeoutMs ?? DEFAULT_HEALTH_OPTIONS.probeTimeoutMs,
    now: input.now,
  }
  const store = new RuntimeHealthStore(input.storeRoot, options, input.now)
  const healthByRuntime: Record<string, RuntimeHealthInput> = {}

  for (const runtimeId of input.runtimeIds) {
    const fresh = store.loadFresh(runtimeId)
    if (fresh && isHealthFresh(fresh, (input.now ?? (() => new Date()))())) {
      healthByRuntime[runtimeId] = { status: fresh.status, fresh: true }
      continue
    }
    // 无 fresh 证据 → probe once(stale/unknown 都不视为 healthy)
    let observation: RuntimeProbeResult
    try {
      observation = await probeRuntime(runtimeId, { timeoutMs: options.probeTimeoutMs })
    } catch {
      observation = { runtimeId, probeSucceeded: false, reasonCode: "probe_timeout" }
    }
    const evidence = classifyHealth({
      runtimeId,
      probeSucceeded: observation.probeSucceeded,
      reasonCode: observation.reasonCode,
      observedAt: (input.now ?? (() => new Date()))(),
      options,
      version: observation.version,
    })
    try {
      store.save(evidence)
    } catch {
      /* 持久失败不阻断 routing(内存 evidence 仍可用) */
    }
    healthByRuntime[runtimeId] = { status: evidence.status, fresh: true }
  }

  let reliabilityByRuntime: Record<string, RuntimeReliabilitySnapshot> = {}
  if (input.executionRoot) {
    reliabilityByRuntime = deriveReliabilitySnapshots({
      resultsRoot: input.executionRoot + "/results",
      recordsRoot: input.executionRoot + "/records",
      runtimeIds: input.runtimeIds,
      now: input.now,
    })
  }

  // DCOS-RUNTIME-COST-EVIDENCE-1:derived cost snapshot(soft;corrupt/缺失 → unknown 不 crash)
  let costByRuntime: Record<string, RuntimeCostSnapshot> = {}
  if (input.costRoot) {
    try {
      const costStore = new ExecutionCostStore(input.costRoot)
      costByRuntime = deriveCostSnapshots({ evidences: costStore.list(), runtimeIds: input.runtimeIds, now: input.now })
    } catch {
      /* cost 层 soft 退化 */
    }
  }
  return { healthByRuntime, reliabilityByRuntime, costByRuntime }
}
