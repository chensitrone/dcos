import { validateHumanIntentContextSnapshotV1 } from "./validators"
import type { HumanIntentContextSnapshotV1 } from "./types"

function sortedUnique(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort())
}

export function normalizeHumanIntentContextSnapshotV1(
  input: unknown,
): Readonly<HumanIntentContextSnapshotV1> {
  const snapshot = validateHumanIntentContextSnapshotV1(input)
  const normalized: HumanIntentContextSnapshotV1 = {
    schemaVersion: 1,
    snapshotRef: snapshot.snapshotRef,
    observedAt: snapshot.observedAt,
    targetRefs: sortedUnique(snapshot.targetRefs),
    targetStateRefs: sortedUnique(snapshot.targetStateRefs),
    authorityRefs: sortedUnique(snapshot.authorityRefs),
    reviewRefs: sortedUnique(snapshot.reviewRefs),
    evidenceRefs: sortedUnique(snapshot.evidenceRefs),
    facts: Object.freeze(
      snapshot.facts.map((fact) =>
        Object.freeze({
          key: fact.key,
          value: fact.value,
        }),
      ),
    ),
  }
  return Object.freeze(normalized)
}
