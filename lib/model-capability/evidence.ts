/**
 * Capability evidence durable store（DCOS-MODEL-CAPABILITY-EVIDENCE-1）。
 * 独立于 model-router(避免把运行时能力污染 model metadata);digest 防篡改;identity 严格绑定。
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import {
  CAPABILITY_EVIDENCE_POLICY_VERSION,
  capabilityEvidenceDigest,
  aggregateAssertion,
  type CapabilityEvidenceAssertion,
  type CapabilityEvidenceRecord,
  type CapabilityLayer,
  type CapabilityConfidence,
  type CapabilityEvidenceSource,
} from "./types"

export type SaveCapabilityEvidenceInput = {
  providerId: string
  modelId: string
  runtimeId: string
  capability: string
  layer: CapabilityLayer
  source: CapabilityEvidenceSource
  confidence: CapabilityConfidence
  probeId?: string
  /** observed probe result(进 digest;不允许声明 verified 而 probe 实际 FAIL)。 */
  probePassed?: boolean
  /** probe evidence content digest(content-addressed;来自 ProbeResult.outcomeDigest)。 */
  probeOutcomeDigest?: string
  note?: string
}

export class CapabilityEvidenceStore {
  constructor(private readonly root: string) {}

  private file(providerId: string, modelId: string, runtimeId: string): string {
    const safe = [providerId, modelId, runtimeId].map((s) => s.replace(/[^a-zA-Z0-9_.-]/g, ""))
    return join(this.root, `${safe.join("__")}.json`)
  }

  private readAllFor(providerId: string, modelId: string, runtimeId: string): CapabilityEvidenceRecord[] {
    try {
      const parsed = JSON.parse(readFileSync(this.file(providerId, modelId, runtimeId), "utf8")) as CapabilityEvidenceRecord[]
      if (!Array.isArray(parsed)) return []
      return parsed
    } catch {
      return []
    }
  }

  list(): CapabilityEvidenceRecord[] {
    const records: CapabilityEvidenceRecord[] = []
    try {
      for (const f of readdirSync(this.root)) {
        if (!f.endsWith(".json")) continue
        try {
          const parsed = JSON.parse(readFileSync(join(this.root, f), "utf8")) as CapabilityEvidenceRecord[]
          if (Array.isArray(parsed)) records.push(...parsed)
        } catch {
          /* skip corrupt */
        }
      }
    } catch {
      /* empty */
    }
    return records
  }

  /** 保存/更新一条 evidence(确定性:id 由 identity+capability+layer 派生,幂等覆盖)。 */
  save(input: SaveCapabilityEvidenceInput): CapabilityEvidenceRecord {
    mkdirSync(this.root, { recursive: true })
    const providerId = input.providerId
    const modelId = input.modelId
    const runtimeId = input.runtimeId
    const now = new Date().toISOString()
    const record: CapabilityEvidenceRecord = {
      version: 1,
      id: capabilityEvidenceDigest({
        providerId,
        modelId,
        runtimeId,
        capability: input.capability,
        layer: input.layer,
        source: input.source,
        confidence: input.confidence,
        probeId: input.probeId,
        probePassed: input.probePassed,
        probeOutcomeDigest: input.probeOutcomeDigest,
        verifiedAt: now,
      }).slice(0, 24),
      providerId,
      modelId,
      runtimeId,
      capability: input.capability,
      layer: input.layer,
      source: input.source,
      confidence: input.confidence,
      probeId: input.probeId,
      probePassed: input.probePassed,
      probeOutcomeDigest: input.probeOutcomeDigest,
      verifiedAt: now,
      evidenceDigest: capabilityEvidenceDigest({
        providerId,
        modelId,
        runtimeId,
        capability: input.capability,
        layer: input.layer,
        source: input.source,
        confidence: input.confidence,
        probeId: input.probeId,
        probePassed: input.probePassed,
        probeOutcomeDigest: input.probeOutcomeDigest,
        verifiedAt: now,
      }),
      note: input.note,
      policyVersion: CAPABILITY_EVIDENCE_POLICY_VERSION,
    }
    // 按 identity+capability+layer 幂等覆盖(同 key 新记录替换旧记录)
    const all = this.readAllFor(providerId, modelId, runtimeId).filter((r) => !(r.capability === input.capability && r.layer === input.layer))
    all.push(record)
    writeFileSync(this.file(providerId, modelId, runtimeId) + ".tmp", JSON.stringify(all, null, 2), "utf8")
    renameSync(this.file(providerId, modelId, runtimeId) + ".tmp", this.file(providerId, modelId, runtimeId))
    return record
  }

  /** digest 完整性校验:记录 digest 与重算一致(含 probe outcome 绑定)。 */
  verifyIntegrity(record: CapabilityEvidenceRecord): boolean {
    try {
      const recomputed = capabilityEvidenceDigest({
        providerId: record.providerId,
        modelId: record.modelId,
        runtimeId: record.runtimeId,
        capability: record.capability,
        layer: record.layer,
        source: record.source,
        confidence: record.confidence,
        probeId: record.probeId,
        probePassed: record.probePassed,
        probeOutcomeDigest: record.probeOutcomeDigest,
        verifiedAt: record.verifiedAt,
      })
      return recomputed === record.evidenceDigest
    } catch {
      return false
    }
  }

  /**
   * 受治理断言:给定 required capabilities 的 evidence 状态。
   * unknown → fail closed(不乐观假设 true);unsupported → 硬拒。
   */
  assert(input: {
    providerId: string
    modelId: string
    runtimeId: string
    requiredCapabilities: string[]
    /** 可选:allowProvisional(默认 true:provisional 有声明可进入 sufficient set)。 */
    allowProvisional?: boolean
  }): CapabilityEvidenceAssertion {
    const records = this.readAllFor(input.providerId, input.modelId, input.runtimeId)
    const byCapability: CapabilityEvidenceAssertion["byCapability"] = {}
    for (const cap of input.requiredCapabilities) {
      const candidates = records
        .filter((r) => r.capability === cap)
        .filter((r) => this.verifyIntegrity(r))
        .sort((a, b) => (a.verifiedAt ?? "").localeCompare(b.verifiedAt ?? ""))
      const latest = candidates[candidates.length - 1]
      byCapability[cap] = latest
        ? { confidence: latest.confidence, layer: latest.layer, source: latest.source, record: latest }
        : { confidence: "unknown" }
    }
    const aggregate = aggregateAssertion(byCapability)
    return { byCapability, aggregate }
  }
}
