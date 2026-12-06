import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  createEvidenceEdge,
  createEvidenceNode,
  createReconciliationTruthNode,
  EvidenceGraphStore,
  type EvidenceNode,
} from "@/lib/evidence-graph"
import { GovernanceQueryEngine } from "@/lib/governance-query"

const roots: string[] = []
const EXECUTION_ID = "execution-governance-query-1"
const AT = "2026-08-23T07:00:00.000Z"

function digest(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex")
}

function evidenceNode(
  kind: Parameters<typeof createEvidenceNode>[0]["kind"],
  options: { authorityRef?: string; runtimeRef?: string; reconciliationVerdict?: "confirmed_succeeded" | "unresolved" } = {},
): EvidenceNode {
  return createEvidenceNode({
    executionId: EXECUTION_ID,
    kind,
    evidenceRef: digest(kind + ":" + (options.runtimeRef ?? "source")),
    evidenceDigest: digest(kind + ":digest:" + (options.runtimeRef ?? "source")),
    ...options,
    recordedAt: AT,
  })
}

async function setup(options: { fallback?: boolean; unresolved?: boolean; verificationStatus?: "VERIFIED" | "FAILED" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "dcos-governance-query-"))
  roots.push(root)
  const graph = new EvidenceGraphStore(root)
  const registry = evidenceNode("constitution_registry")
  const binding = evidenceNode("constitution_binding", { authorityRef: "grant-1" })
  const dispatch = evidenceNode("dispatch_constitution_binding")
  const started = evidenceNode("started_constitution_binding")
  const runtime = evidenceNode("runtime_evidence", { runtimeRef: "vol-primary" })
  const reconciliation = evidenceNode("reconciliation_evidence", {
    reconciliationVerdict: options.unresolved ? "unresolved" : "confirmed_succeeded",
  })
  const truth = options.unresolved ? undefined : createReconciliationTruthNode({
    reconciliationNode: reconciliation,
    recordedAt: "2026-08-23T07:01:00.000Z",
  })
  const fallback = options.fallback ? evidenceNode("runtime_evidence", { runtimeRef: "vol-fallback" }) : undefined
  const verification = options.verificationStatus ? createEvidenceNode({
    executionId: EXECUTION_ID,
    kind: "verification",
    evidenceRef: digest("runtime-verification:" + options.verificationStatus),
    evidenceDigest: digest("runtime-verification-source:" + options.verificationStatus),
    runtimeId: "vol-primary",
    runtimeVersion: "0.1.0",
    probeDigest: digest("probe"),
    policyDigest: digest("policy"),
    verifierId: "dcos-runtime-verifier-1",
    attestation: "capability probe contract satisfied",
    verificationStatus: options.verificationStatus,
    recordedAt: AT,
  }) : undefined
  const nodes = [registry, binding, dispatch, started, runtime, reconciliation, ...(truth ? [truth] : []), ...(fallback ? [fallback] : []), ...(verification ? [verification] : [])]
  for (const node of nodes) await graph.appendNode(node)

  const edges = [
    createEvidenceEdge({ executionId: EXECUTION_ID, type: "binds", fromNodeId: registry.nodeId, toNodeId: binding.nodeId, recordedAt: AT }),
    createEvidenceEdge({ executionId: EXECUTION_ID, type: "binds", fromNodeId: binding.nodeId, toNodeId: dispatch.nodeId, recordedAt: AT }),
    createEvidenceEdge({ executionId: EXECUTION_ID, type: "binds", fromNodeId: dispatch.nodeId, toNodeId: started.nodeId, recordedAt: AT }),
    createEvidenceEdge({ executionId: EXECUTION_ID, type: "produced-by", fromNodeId: runtime.nodeId, toNodeId: started.nodeId, recordedAt: AT }),
    createEvidenceEdge({ executionId: EXECUTION_ID, type: "reconciles", fromNodeId: reconciliation.nodeId, toNodeId: runtime.nodeId, recordedAt: AT }),
    ...(truth ? [createEvidenceEdge({ executionId: EXECUTION_ID, type: "produced-by" as const, fromNodeId: truth.nodeId, toNodeId: reconciliation.nodeId, recordedAt: AT })] : []),
    ...(fallback ? [
      createEvidenceEdge({ executionId: EXECUTION_ID, type: "produced-by" as const, fromNodeId: fallback.nodeId, toNodeId: started.nodeId, recordedAt: AT }),
      createEvidenceEdge({ executionId: EXECUTION_ID, type: "reconciles" as const, fromNodeId: reconciliation.nodeId, toNodeId: fallback.nodeId, recordedAt: AT }),
      createEvidenceEdge({ executionId: EXECUTION_ID, type: "branches-from" as const, fromNodeId: fallback.nodeId, toNodeId: runtime.nodeId, recordedAt: AT }),
    ] : []),
    ...(verification ? [createEvidenceEdge({
      executionId: EXECUTION_ID,
      type: "validates" as const,
      fromNodeId: verification.nodeId,
      toNodeId: runtime.nodeId,
      recordedAt: AT,
    })] : []),
  ]
  for (const edge of edges) await graph.appendEdge(edge)
  return { root, graph, engine: new GovernanceQueryEngine(graph), registry, binding, runtime, reconciliation, truth, fallback, verification }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("DCOS-GOVERNANCE-QUERY-IMPLEMENTATION-1", () => {
  it("explains why_allowed from the complete Constitution path without writing Graph", async () => {
    const fixture = await setup()
    const registryPath = join(fixture.root, "nodes", fixture.registry.nodeId + ".json")
    const before = await readFile(registryPath, "utf8")

    const answer = await fixture.engine.query({ executionId: EXECUTION_ID, question: "why_allowed" })

    expect(answer).toMatchObject({
      status: "EXPLAINED",
      answerCode: "ALLOWANCE_LINEAGE_LINKED",
      finalTruthAuthority: false,
      trust: { basis: "authority-lineage", finalTruthAuthority: false },
      gaps: [],
    })
    expect(answer.evidencePath.nodes.map((node) => node.kind)).toEqual(expect.arrayContaining([
      "dispatch_constitution_binding",
      "constitution_binding",
      "started_constitution_binding",
      "constitution_registry",
    ]))
    expect(answer.evidencePath.nodes).toHaveLength(4)
    expect(answer.evidencePath.evidenceRefs).toHaveLength(4)
    expect(await readFile(registryPath, "utf8")).toBe(before)
  })

  it("returns GAP with available references when Constitution binding is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "dcos-governance-query-gap-"))
    roots.push(root)
    const graph = new EvidenceGraphStore(root)
    const registry = evidenceNode("constitution_registry")
    await graph.appendNode(registry)

    const answer = await new GovernanceQueryEngine(graph).query({ executionId: EXECUTION_ID, question: "why_allowed" })

    expect(answer.status).toBe("GAP")
    expect(answer.gaps).toContainEqual(expect.objectContaining({ code: "MISSING_CONSTITUTION_BINDING" }))
    expect(answer.evidencePath.evidenceRefs).toEqual([registry.evidenceRef])
  })

  it("keeps a runtime receipt as observation and never uses it as truth or verification", async () => {
    const fixture = await setup()

    const answer = await fixture.engine.query({ executionId: EXECUTION_ID, question: "runtime_verified" })

    expect(answer).toMatchObject({
      status: "GAP",
      answerCode: "RUNTIME_OBSERVATION_ONLY",
      trust: { basis: "runtime-observation", finalTruthAuthority: false },
      gaps: [{ code: "MISSING_CAPABILITY_VERIFICATION" }],
    })
    expect(answer.evidencePath.nodes).toMatchObject([{ kind: "runtime_evidence" }])
    expect(answer.evidencePath.nodes.some((node) => node.kind === "reconciliation_truth")).toBe(false)
    expect(answer.evidencePath.evidenceRefs).toEqual([fixture.runtime.evidenceRef])
  })

  it("returns SUPPORTED only for a digest-validated VERIFIED node linked to runtime", async () => {
    const fixture = await setup({ verificationStatus: "VERIFIED" })

    const answer = await fixture.engine.query({ executionId: EXECUTION_ID, question: "runtime_verified" })

    expect(answer).toMatchObject({
      status: "SUPPORTED",
      answerCode: "RUNTIME_VERIFICATION_SUPPORTED",
      trust: { basis: "capability-verification", finalTruthAuthority: false },
      gaps: [],
    })
    expect(answer.evidencePath.nodes.map((node) => node.kind)).toEqual(["runtime_evidence", "verification"])
    expect(answer.evidencePath.edges).toMatchObject([{ type: "validates" }])
    expect(answer.evidencePath.nodes.some((node) => node.kind === "reconciliation_truth")).toBe(false)
  })

  it("retains FAILED verification as evidence without supporting capability", async () => {
    const fixture = await setup({ verificationStatus: "FAILED" })

    const answer = await fixture.engine.query({ executionId: EXECUTION_ID, question: "runtime_verified" })

    expect(answer).toMatchObject({
      status: "GAP",
      answerCode: "RUNTIME_VERIFICATION_FAILED",
      trust: { basis: "capability-verification", finalTruthAuthority: false },
      gaps: [{ code: "RUNTIME_VERIFICATION_FAILED" }],
    })
    expect(answer.evidencePath.evidenceRefs).toContain(fixture.verification?.evidenceRef)
  })

  it("supports runtime identity while keeping authority scope and rejection reason as explicit GAPs", async () => {
    const fixture = await setup()

    const runtime = await fixture.engine.query({ executionId: EXECUTION_ID, question: "which_runtime" })
    const authority = await fixture.engine.query({ executionId: EXECUTION_ID, question: "within_authority", capability: "filesystem.read" })
    const rejected = await fixture.engine.query({ executionId: EXECUTION_ID, question: "why_rejected" })

    expect(runtime).toMatchObject({ status: "EXPLAINED", answerCode: "RUNTIME_IDENTITY_OBSERVED" })
    expect(runtime.summary).toContain("vol-primary")
    expect(authority).toMatchObject({
      status: "GAP",
      answerCode: "AUTHORITY_SCOPE_UNPROVEN",
      gaps: [{ code: "MISSING_CAPABILITY_VERIFICATION" }],
    })
    expect(authority.evidencePath.evidenceRefs).toEqual([fixture.binding.evidenceRef])
    expect(rejected).toMatchObject({
      status: "GAP",
      answerCode: "REJECTION_EVIDENCE_MISSING",
      gaps: [{ code: "MISSING_REJECTION_EVIDENCE" }],
    })
    expect(rejected.evidencePath.evidenceRefs.length).toBeGreaterThan(0)
  })

  it("explains truth support only through confirmed reconciliation", async () => {
    const fixture = await setup()

    const answer = await fixture.engine.query({ executionId: EXECUTION_ID, question: "truth_support" })

    expect(answer).toMatchObject({
      status: "EXPLAINED",
      answerCode: "RECONCILIATION_TRUTH_LINKED",
      trust: { basis: "reconciliation-confirmed", finalTruthAuthority: false },
      gaps: [],
    })
    expect(answer.evidencePath.nodes.map((node) => node.kind)).toEqual(expect.arrayContaining([
      "runtime_evidence", "reconciliation_evidence", "reconciliation_truth",
    ]))
    expect(answer.evidencePath.evidenceRefs).toHaveLength(3)

    const unresolved = await setup({ unresolved: true })
    const gap = await unresolved.engine.query({ executionId: EXECUTION_ID, question: "truth_support" })
    expect(gap).toMatchObject({ status: "GAP", answerCode: "RECONCILIATION_TRUTH_MISSING" })
  })

  it("explains fallback only from an explicit branches-from edge", async () => {
    const fixture = await setup({ fallback: true })

    const answer = await fixture.engine.query({ executionId: EXECUTION_ID, question: "why_fallback" })

    expect(answer).toMatchObject({
      status: "EXPLAINED",
      answerCode: "FALLBACK_BRANCH_LINKED",
      trust: { basis: "fallback-lineage", finalTruthAuthority: false },
    })
    expect(answer.evidencePath.edges).toMatchObject([{ type: "branches-from" }])
    expect(answer.evidencePath.evidenceRefs).toHaveLength(2)
  })

  it("rejects a tampered graph and does not expose it as trusted evidence", async () => {
    const fixture = await setup()
    await writeFile(
      join(fixture.root, "nodes", fixture.registry.nodeId + ".json"),
      JSON.stringify({ ...fixture.registry, evidenceDigest: digest("tampered") }, null, 2),
      "utf8",
    )

    const answer = await fixture.engine.query({ executionId: EXECUTION_ID, question: "why_allowed" })

    expect(answer).toMatchObject({
      status: "GAP",
      answerCode: "GRAPH_EVIDENCE_REJECTED",
      trust: { basis: "insufficient" },
      gaps: [{ code: "GRAPH_EVIDENCE_REJECTED" }],
    })
    expect(answer.evidencePath.evidenceRefs).toEqual([])
  })
})
