import { describe, expect, it } from "vitest"

import { validateHumanIntentContextSnapshotV1 } from "@/lib/human-intent-workflow"
import { normalizeHumanIntentContextSnapshotV1 } from "@/lib/human-intent-workflow/context"

function snapshot() {
  return {
    schemaVersion: 1 as const,
    snapshotRef: "snapshot:ctx-1",
    observedAt: "2026-08-31T06:00:00.000Z",
    targetRefs: ["target:b", "target:a"],
    targetStateRefs: ["state:target-a"],
    authorityRefs: ["authority:read-only"],
    reviewRefs: ["review:r-1"],
    evidenceRefs: ["evidence:e-1"],
    facts: [
      { key: "branch", value: "master" },
      { key: "clean", value: true },
    ],
  }
}

describe("human intent caller-supplied context snapshot", () => {
  it("validates and freezes a normalized caller-supplied snapshot", () => {
    const normalized = normalizeHumanIntentContextSnapshotV1(snapshot())
    expect(normalized.targetRefs).toEqual(["target:a", "target:b"])
    expect(Object.isFrozen(normalized)).toBe(true)
    expect(Object.isFrozen(normalized.targetRefs)).toBe(true)
    expect(Object.isFrozen(normalized.facts)).toBe(true)
    expect(Object.isFrozen(normalized.facts[0])).toBe(true)
  })

  it("rejects unknown snapshot fields", () => {
    expect(() => validateHumanIntentContextSnapshotV1({ ...snapshot(), storePath: "data/tasks.json" })).toThrow(
      /unknown, missing, or unclassified/,
    )
  })

  it("rejects secret-like material inside snapshot facts", () => {
    const candidate = {
      ...snapshot(),
      facts: [{ key: "note", value: "token=super-secret-value" }],
    }
    expect(() => validateHumanIntentContextSnapshotV1(candidate)).toThrow(/secret-like material/)
  })

  it("rejects a snapshot ref that is only a stable digest fingerprint", () => {
    expect(() =>
      validateHumanIntentContextSnapshotV1({ ...snapshot(), snapshotRef: `sha256:${"a".repeat(64)}` }),
    ).toThrow(/secret-derived digest ref/)
  })
})
