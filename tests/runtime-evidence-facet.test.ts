import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  createRuntimeEvidenceFacet,
  harnessResultToFacet,
  RuntimeEvidenceFacetStore,
  runtimeEvidenceFacetStorePath,
} from "@/lib/runtime-evidence"

const roots: string[] = []
const OBSERVED_AT = "2026-08-23T10:00:00.000Z"

function harnessFacetInput() {
  return {
    executionId: "exec-runtime-facet-1",
    dispatchId: "dispatch-runtime-facet-1",
    runtimeId: "deepseek-harness",
    runtimeVersion: "0.1.0-rc.6",
    providerId: "deepseek",
    sessionRef: "harness-session-1",
    lifecycleState: "completed" as const,
    observedAt: OBSERVED_AT,
    outputRef: "a".repeat(64),
    sourceEvidenceRef: "harness-native-evidence-1",
    adapterExtension: {
      harness: {
        sessionRef: "harness-session-1",
        exitCode: 0,
      },
    },
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("DCOS-EVIDENCE-RUNTIME-FACET-1", () => {
  it("creates deterministic observed-only facet evidence", () => {
    const a = createRuntimeEvidenceFacet(harnessFacetInput())
    const b = createRuntimeEvidenceFacet(harnessFacetInput())

    expect(a.facetId).toBe(b.facetId)
    expect(a.digest).toBe(b.digest)
    expect(a.trustLevel).toBe("observed")
    expect(a.finalTruthAuthority).toBe(false)
  })

  it("rejects adapter extension fields that attempt truth or authority semantics", () => {
    expect(() => createRuntimeEvidenceFacet({
      ...harnessFacetInput(),
      adapterExtension: {
        harness: {
          verifiedOutcome: "succeeded",
        },
      },
    })).toThrow(/forbidden truth\/verified\/final\/authority semantics/)
  })

  it("persists append-only evidence idempotently", async () => {
    const root = await mkdtemp(join(tmpdir(), "dcos-runtime-facet-"))
    roots.push(root)
    const store = new RuntimeEvidenceFacetStore(root)
    const facet = createRuntimeEvidenceFacet(harnessFacetInput())

    await store.append(facet)
    await store.append(facet)

    expect(await store.list(facet.executionId)).toEqual([facet])
  })

  it("fails closed when durable facet content is tampered", async () => {
    const root = await mkdtemp(join(tmpdir(), "dcos-runtime-facet-"))
    roots.push(root)
    const store = new RuntimeEvidenceFacetStore(root)
    const facet = createRuntimeEvidenceFacet(harnessFacetInput())
    await store.append(facet)

    const file = runtimeEvidenceFacetStorePath(root, facet.executionId)
    const raw = JSON.parse(await readFile(file, "utf8")) as Array<Record<string, unknown>>
    raw[0].runtimeId = "tampered-runtime"
    await writeFile(file, JSON.stringify(raw, null, 2), "utf8")

    await expect(store.list(facet.executionId)).rejects.toMatchObject({ code: "store-corrupt" })
  })

  it("maps native harness process/session observation without granting truth authority", () => {
    const facet = harnessResultToFacet({
      dispatchId: "dispatch-harness-native-1",
      providerId: "deepseek",
      result: {
        executionId: "exec-harness-native-1",
        status: "succeeded",
        finishedAt: OBSERVED_AT,
        rawReference: "dsh-process://exec-harness-native-1",
        sessionBinding: {
          dcosExecutionId: "exec-harness-native-1",
          approvedRoot: "C:\\Temp\\approved",
          executionRoot: "C:\\Temp\\approved\\exec",
          sessionRoot: "C:\\Temp\\approved\\exec\\sessions",
          patchPath: "C:\\Temp\\approved\\exec\\session.patch.json",
          workspace: "C:\\Temp\\workspace",
          dshVersion: "0.1.0-rc.6",
          createdAt: OBSERVED_AT,
        },
        session: {
          executionId: "exec-harness-native-1",
          status: "supported",
          format: {
            kind: "supported",
            container: "zstd-jsonl",
            compression: "zstd",
            dshVersion: "0.1.0-rc.6",
            sessionVersion: 0,
          },
          artifactCount: 1,
          artifactPaths: ["C:\\Temp\\approved\\exec\\sessions\\session.jsonl.zstd"],
          sessionId: "session-native-1",
          events: [],
          evidence: [],
          unknownEventCount: 0,
          ignoredKnownEventCount: 0,
          warnings: [],
        },
      },
    })

    expect(facet.runtimeVersion).toBe("0.1.0-rc.6")
    expect(facet.sessionRef).toBe("session-native-1")
    expect(facet.sourceEvidenceRef).toBe("dsh-process://exec-harness-native-1")
    expect(facet.trustLevel).toBe("observed")
    expect(facet.finalTruthAuthority).toBe(false)
  })
})
