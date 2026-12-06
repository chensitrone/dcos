/**
 * Health evidence durable store（DCOS-RUNTIME-HEALTH-RELIABILITY-1）。
 * atomic write + strict allowlist + corrupt/missing fail closed(unknown,非 healthy)。
 * 独立于 court_board;restart 后 load + TTL 检查。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { RuntimeHealthEvidence, unknownEvidence, type RuntimeHealthProbeOptions } from "./health"

export class RuntimeHealthStore {
  constructor(
    private readonly root: string,
    private readonly options: RuntimeHealthProbeOptions,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private file(runtimeId: string): string {
    const safe = runtimeId.replace(/[^a-zA-Z0-9_.-]/g, "")
    return join(this.root, `runtime-health-${safe}.json`)
  }

  save(evidence: RuntimeHealthEvidence): void {
    mkdirSync(this.root, { recursive: true })
    const tmp = this.file(evidence.runtimeId) + ".tmp"
    writeFileSync(tmp, JSON.stringify(evidence, null, 2), "utf8")
    renameSync(tmp, this.file(evidence.runtimeId))
  }

  /** load + TTL:stale 视为无 fresh 证据(调用方需重新 probe)。corrupt → unknown(fail closed)。 */
  load(runtimeId: string): RuntimeHealthEvidence | null {
    try {
      const raw = readFileSync(this.file(runtimeId), "utf8")
      const parsed = JSON.parse(raw) as Partial<RuntimeHealthEvidence>
      if (
        !parsed.runtimeId ||
        !parsed.status ||
        !parsed.observedAt ||
        !parsed.validUntil ||
        !parsed.evidenceVersion ||
        !parsed.reasonCode
      ) {
        return unknownEvidence(runtimeId, this.now(), this.options)
      }
      const evidence = parsed as RuntimeHealthEvidence
      // stale → 不返回 fresh healthy(调用方视为需重新 probe)
      return evidence
    } catch {
      return unknownEvidence(runtimeId, this.now(), this.options)
    }
  }

  /** 当前可用于 routing 的 evidence:仅 fresh 且非 corrupt。 */
  loadFresh(runtimeId: string): RuntimeHealthEvidence | null {
    const evidence = this.load(runtimeId)
    if (!evidence) return null
    if (evidence.status === "unknown") return null
    if (new Date(evidence.validUntil).getTime() <= this.now().getTime()) return null
    return evidence
  }
}
