/**
 * Drift durable store（DCOS-MODEL-EVIDENCE-DRIFT-1）。
 * Evidence history immutable;drift decision append-only。
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { driftEventDigest, EVIDENCE_DRIFT_POLICY_VERSION, type DriftDecision } from "./policy"

export type DriftEventRecord = {
  version: 1
  evidenceDigest: string
  state: DriftDecision["state"]
  reasons: string[]
  checkedAt: string
  eventDigest: string
  policyVersion: string
}

export class DriftEventStore {
  constructor(private readonly root: string) {}

  private file(evidenceDigest: string): string {
    const safe = evidenceDigest.replace(/[^a-zA-Z0-9_.-]/g, "")
    return join(this.root, `${safe}.json`)
  }

  list(): DriftEventRecord[] {
    const records: DriftEventRecord[] = []
    try {
      for (const f of readdirSync(this.root)) {
        if (!f.endsWith(".json")) continue
        try {
          records.push(JSON.parse(readFileSync(join(this.root, f), "utf8")) as DriftEventRecord)
        } catch {
          /* skip corrupt */
        }
      }
    } catch {
      /* empty */
    }
    return records
  }

  /** append-only:同 evidence 追加新事件(不修改历史事件)。 */
  append(decision: DriftDecision, evidenceDigest: string): DriftEventRecord {
    mkdirSync(this.root, { recursive: true })
    const record: DriftEventRecord = {
      version: 1,
      evidenceDigest,
      state: decision.state,
      reasons: decision.reasons,
      checkedAt: decision.checkedAt,
      eventDigest: driftEventDigest({ evidenceDigest, state: decision.state, reasons: decision.reasons, checkedAt: decision.checkedAt }),
      policyVersion: EVIDENCE_DRIFT_POLICY_VERSION,
    }
    const file = this.file(evidenceDigest)
    const existing = this.loadAll(evidenceDigest)
    existing.push(record)
    writeFileSync(file + ".tmp", JSON.stringify(existing, null, 2), "utf8")
    renameSync(file + ".tmp", file)
    return record
  }

  loadAll(evidenceDigest: string): DriftEventRecord[] {
    try {
      const parsed = JSON.parse(readFileSync(this.file(evidenceDigest), "utf8")) as DriftEventRecord[]
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  /** 最新状态(restart 恢复用;无记录 → null)。 */
  latest(evidenceDigest: string): DriftEventRecord | null {
    const all = this.loadAll(evidenceDigest)
    return all[all.length - 1] ?? null
  }
}
