import "server-only"

import { OperationalDecisionLedgerStore } from "@/lib/decision-ledger/store"
import type { OperationalDecisionLedgerProjection } from "@/lib/decision-ledger/types"

let store: OperationalDecisionLedgerStore | null = null

export function getOperationalDecisionLedgerStore(): OperationalDecisionLedgerStore {
  if (!store) store = new OperationalDecisionLedgerStore()
  return store
}

export async function getOperationalDecisionLedgerProjection(
  current: OperationalDecisionLedgerStore = getOperationalDecisionLedgerStore(),
  now = new Date(),
): Promise<OperationalDecisionLedgerProjection> {
  const records = await current.list()
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    legacyCompatibility: {
      source: "data/decision_log.json",
      authority: "legacy_memory_only",
      migrated: false,
    },
    authority: {
      mode: "operational_decision_only",
      appendOnly: true,
      evidenceBound: true,
      finalTruthAuthority: false,
      canCreateExecution: false,
      canChangeBoardStatus: false,
      canRunReviewer: false,
      canFinalize: false,
      canMutateScheduler: false,
    },
    metrics: {
      total: records.length,
      latestSeq: records.at(-1)?.seq ?? 0,
      evidenceBound: records.filter((record) => record.evidenceRefs.length > 0).length,
      superseding: records.filter((record) => Boolean(record.supersedes)).length,
    },
    records: [...records].reverse(),
  }
}
