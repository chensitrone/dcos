/**
 * Execution cost evidence durable store（DCOS-RUNTIME-COST-EVIDENCE-1）。
 * atomic write + allowlist;corrupt → 不 crash(Router 继续,cost unknown)。
 * 与 health store 不同:cost 失败是 soft degradation,不是 fail-closed 硬闸门。
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ExecutionCostEvidence, RUNTIME_COST_POLICY_VERSION } from "./cost"

export class ExecutionCostStore {
  constructor(private readonly root: string) {}

  private file(executionId: string): string {
    const safe = executionId.replace(/[^a-zA-Z0-9_.-]/g, "")
    return join(this.root, `cost-${safe}.json`)
  }

  save(evidence: ExecutionCostEvidence): void {
    mkdirSync(this.root, { recursive: true })
    const tmp = this.file(evidence.executionId) + ".tmp"
    writeFileSync(tmp, JSON.stringify(evidence, null, 2), "utf8")
    renameSync(tmp, this.file(evidence.executionId))
  }

  /** corrupt/missing → null(Router 视为 cost unknown,继续执行)。 */
  load(executionId: string): ExecutionCostEvidence | null {
    try {
      const raw = readFileSync(this.file(executionId), "utf8")
      const parsed = JSON.parse(raw) as Partial<ExecutionCostEvidence>
      if (!parsed.executionId || !parsed.runtimeId || !parsed.costPolicyVersion) return null
      return parsed as ExecutionCostEvidence
    } catch {
      return null
    }
  }

  list(): ExecutionCostEvidence[] {
    try {
      const names = readdirSafe(this.root)
      const out: ExecutionCostEvidence[] = []
      for (const name of names) {
        if (!name.startsWith("cost-") || !name.endsWith(".json")) continue
        const evidence = this.load(name.slice(5, -5))
        if (evidence) out.push(evidence)
      }
      return out
    } catch {
      return []
    }
  }
}

function readdirSafe(root: string): string[] {
  try {
    return readdirSync(root)
  } catch {
    return []
  }
}

export { RUNTIME_COST_POLICY_VERSION }
