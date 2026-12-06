import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, describe, expect, it } from "vitest"
import {
  createEvidenceEdge,
  createEvidenceNode,
  createReconciliationTruthNode,
  EvidenceGraphStore,
  type EvidenceNode,
} from "@/lib/evidence-graph"

const roots: string[] = []
const at = "2026-08-23T14:00:00.000Z"

function digest(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex")
}

async function setup(): Promise<{ root: string; store: EvidenceGraphStore }> {
  const root = await mkdtemp(join(tmpdir(), "dcos-evidence-graph-"))
  roots.push(root)
  return { root, store: new EvidenceGraphStore(root) }
}

function node(
  executionId: string,
  kind: Parameters<typeof createEvidenceNode>[0]["kind"],
  authorityRef?: string,
  reconciliationVerdict?: Parameters<typeof createEvidenceNode>[0]["reconciliationVerdict"],
): EvidenceNode {
  return createEvidenceNode({
    executionId,
    kind,
    evidenceRef: digest(kind + ":ref"),
    evidenceDigest: digest(kind + ":digest"),
    ...(authorityRef ? { authorityRef } : {}),
    ...(reconciliationVerdict ? { reconciliationVerdict } : {}),
    recordedAt: at,
  })
}

async function appendCompleteGraph(store: EvidenceGraphStore, executionId: string): Promise<{
  runtime: EvidenceNode
  reconciliation: EvidenceNode
  truth: EvidenceNode
}> {
  const registry = node(executionId, "constitution_registry")
  const binding = node(executionId, "constitution_binding", "grant-1")
  const dispatch = node(executionId, "dispatch_constitution_binding")
  const started = node(executionId, "started_constitution_binding")
  const runtime = node(executionId, "runtime_evidence")
  const reconciliation = node(executionId, "reconciliation_evidence", undefined, "confirmed_succeeded")
  const truth = createReconciliationTruthNode({
    reconciliationNode: reconciliation,
    recordedAt: "2026-08-23T14:01:00.000Z",
  })
  for (const evidenceNode of [registry, binding, dispatch, started, runtime, reconciliation, truth]) {
    await store.appendNode(evidenceNode)
  }
  for (const edge of [
    createEvidenceEdge({ executionId, type: "binds", fromNodeId: registry.nodeId, toNodeId: binding.nodeId, recordedAt: at }),
    createEvidenceEdge({ executionId, type: "binds", fromNodeId: binding.nodeId, toNodeId: dispatch.nodeId, recordedAt: at }),
    createEvidenceEdge({ executionId, type: "binds", fromNodeId: dispatch.nodeId, toNodeId: started.nodeId, recordedAt: at }),
    createEvidenceEdge({ executionId, type: "produced-by", fromNodeId: runtime.nodeId, toNodeId: started.nodeId, recordedAt: at }),
    createEvidenceEdge({ executionId, type: "reconciles", fromNodeId: reconciliation.nodeId, toNodeId: runtime.nodeId, recordedAt: at }),
    createEvidenceEdge({ executionId, type: "produced-by", fromNodeId: truth.nodeId, toNodeId: reconciliation.nodeId, recordedAt: at }),
  ]) {
    await store.appendEdge(edge)
  }
  return { runtime, reconciliation, truth }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("DCOS-EVIDENCE-GRAPH-LINKING-1", () => {
  it("returns a complete path for the full execution evidence chain", async () => {
    const { store } = await setup()
    await appendCompleteGraph(store, "execution-complete")

    const graph = await store.query("execution-complete")

    expect(graph.status).toBe("COMPLETE")
    expect(graph.gaps).toEqual([])
    expect(graph.intent.status).toBe("LINKED")
    expect(graph.authority).toMatchObject({ status: "LINKED", authorityRefs: ["grant-1"] })
    expect(graph.constitution.status).toBe("LINKED")
    expect(graph.runtime.status).toBe("LINKED")
    expect(graph.execution.status).toBe("LINKED")
    expect(graph.reconciliation.status).toBe("LINKED")
    expect(graph.finalTruthAuthority).toBe(false)
  })

  it("returns GAP rather than PASS when Constitution binding is missing", async () => {
    const { store } = await setup()
    await store.appendNode(node("execution-gap", "constitution_registry"))

    const graph = await store.query("execution-gap")

    expect(graph.status).toBe("GAP")
    expect(graph.constitution.status).toBe("GAP")
    expect(graph.gaps).toContainEqual({
      code: "MISSING_CONSTITUTION_BINDING",
      detail: "ConstitutionBindingEvidence is not linked",
    })
  })

  it("rejects tampered append-only graph evidence on read", async () => {
    const { root, store } = await setup()
    const registry = node("execution-tamper", "constitution_registry")
    await store.appendNode(registry)
    await writeFile(
      join(root, "nodes", registry.nodeId + ".json"),
      JSON.stringify({ ...registry, evidenceDigest: digest("tampered") }, null, 2),
      "utf8",
    )

    await expect(store.query("execution-tamper")).rejects.toThrow(/digest mismatch \(tamper\)/)
  })

  it("does not allow a runtime receipt to upgrade itself into a truth node", async () => {
    const runtime = node("execution-runtime", "runtime_evidence")

    expect(runtime.finalTruthAuthority).toBe(false)
    expect(() => createReconciliationTruthNode({
      reconciliationNode: runtime,
      recordedAt: at,
    })).toThrow(/truth node source must be reconciliation evidence/)
  })

  it("creates a truth node only from confirmed reconciliation and keeps the graph explanatory", async () => {
    const { store } = await setup()
    const { reconciliation, truth } = await appendCompleteGraph(store, "execution-truth")
    const unresolved = node("execution-unresolved", "reconciliation_evidence", undefined, "unresolved")

    expect(truth.kind).toBe("reconciliation_truth")
    expect(truth.evidenceRef).toBe(reconciliation.nodeId)
    expect(truth.reconciliationVerdict).toBe("confirmed_succeeded")
    expect(truth.finalTruthAuthority).toBe(false)
    expect(() => createReconciliationTruthNode({
      reconciliationNode: unresolved,
      recordedAt: at,
    })).toThrow(/confirmed reconciliation verdict/)
    expect((await store.query("execution-truth")).status).toBe("COMPLETE")
  })
})
