import { promises as fs } from "node:fs"
import { join } from "node:path"
import { canonicalStringify } from "@/lib/authority/canonical"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import {
  type EvidenceEdge,
  type EvidenceGraphFacet,
  type EvidenceGraphGap,
  type EvidenceGraphQuery,
  type EvidenceNode,
  validateEvidenceEdge,
  validateEvidenceNode,
} from "./types"

function safeJoin(root: string, ...parts: string[]): string {
  const path = join(root, ...parts)
  if (!path.startsWith(root)) throw new DurableStoreError("evidence graph path escaped root", "store-io")
  return path
}

function immutableConflict(label: string): never {
  throw new DurableStoreError("evidence graph append-only conflict: " + label, "store-corrupt")
}

function facet(nodes: EvidenceNode[]): EvidenceGraphFacet {
  return {
    status: nodes.length > 0 ? "LINKED" : "GAP",
    nodeIds: nodes.map((node) => node.nodeId).sort(),
    evidenceRefs: nodes.map((node) => node.evidenceRef).sort(),
  }
}

function hasEdge(edges: EvidenceEdge[], type: EvidenceEdge["type"], from: EvidenceNode | undefined, to: EvidenceNode | undefined): boolean {
  if (!from || !to) return false
  return edges.some((edge) => edge.type === type && edge.fromNodeId === from.nodeId && edge.toNodeId === to.nodeId)
}

function semanticEdgeAllowed(edge: EvidenceEdge, from: EvidenceNode, to: EvidenceNode): boolean {
  if (edge.type === "branches-from" || edge.type === "supersedes") return true
  if (edge.type === "binds") {
    return (
      (from.kind === "constitution_registry" && to.kind === "constitution_binding")
      || (from.kind === "constitution_binding" && to.kind === "dispatch_constitution_binding")
      || (from.kind === "dispatch_constitution_binding" && to.kind === "started_constitution_binding")
    )
  }
  if (edge.type === "produced-by") {
    return (
      (from.kind === "runtime_evidence" && to.kind === "started_constitution_binding")
      || (from.kind === "reconciliation_truth" && to.kind === "reconciliation_evidence")
    )
  }
  if (edge.type === "validates") {
    return from.kind === "verification" && to.kind === "runtime_evidence" && from.runtimeId === to.runtimeRef
  }
  return edge.type === "reconciles" && from.kind === "reconciliation_evidence" && to.kind === "runtime_evidence"
}

export class EvidenceGraphStore {
  constructor(private readonly root: string) {}

  private nodePath(nodeId: string): string {
    return safeJoin(this.root, "nodes", nodeId + ".json")
  }

  private edgePath(edgeId: string): string {
    return safeJoin(this.root, "edges", edgeId + ".json")
  }

  async appendNode(node: EvidenceNode): Promise<EvidenceNode> {
    const validated = validateEvidenceNode(node)
    const existing = await this.loadNode(validated.nodeId)
    if (existing) {
      if (canonicalStringify(existing) !== canonicalStringify(validated)) immutableConflict("node " + validated.nodeId)
      return existing
    }
    await atomicWriteJson(this.nodePath(validated.nodeId), validated)
    return validated
  }

  async appendEdge(edge: EvidenceEdge): Promise<EvidenceEdge> {
    const validated = validateEvidenceEdge(edge)
    const [from, to] = await Promise.all([this.loadNode(validated.fromNodeId), this.loadNode(validated.toNodeId)])
    if (!from || !to) throw new DurableStoreError("evidence graph edge endpoint missing", "store-corrupt")
    if (from.executionId !== validated.executionId || to.executionId !== validated.executionId) {
      throw new DurableStoreError("evidence graph edge crosses execution boundary", "store-corrupt")
    }
    if (!semanticEdgeAllowed(validated, from, to)) {
      throw new DurableStoreError("evidence graph edge violates semantic boundary", "store-corrupt")
    }
    const existing = await this.loadEdge(validated.edgeId)
    if (existing) {
      if (canonicalStringify(existing) !== canonicalStringify(validated)) immutableConflict("edge " + validated.edgeId)
      return existing
    }
    await atomicWriteJson(this.edgePath(validated.edgeId), validated)
    return validated
  }

  async loadNode(nodeId: string): Promise<EvidenceNode | null> {
    const value = await readJsonFile<unknown>(this.nodePath(nodeId))
    return value === null ? null : validateEvidenceNode(value)
  }

  async loadEdge(edgeId: string): Promise<EvidenceEdge | null> {
    const value = await readJsonFile<unknown>(this.edgePath(edgeId))
    return value === null ? null : validateEvidenceEdge(value)
  }

  private async listDirectory<T>(directory: "nodes" | "edges", validate: (value: unknown) => T): Promise<T[]> {
    const path = safeJoin(this.root, directory)
    let names: string[]
    try {
      names = await fs.readdir(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("evidence graph directory read failed", "store-io")
    }
    const records: T[] = []
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue
      const value = await readJsonFile<unknown>(safeJoin(path, name))
      if (value !== null) records.push(validate(value))
    }
    return records
  }

  async query(executionId: string): Promise<EvidenceGraphQuery> {
    if (!executionId) throw new DurableStoreError("executionId must be a non-empty string", "store-corrupt")
    const [allNodes, allEdges] = await Promise.all([
      this.listDirectory("nodes", validateEvidenceNode),
      this.listDirectory("edges", validateEvidenceEdge),
    ])
    const nodes = allNodes.filter((node) => node.executionId === executionId).sort((a, b) => a.nodeId.localeCompare(b.nodeId))
    const nodeIds = new Set(nodes.map((node) => node.nodeId))
    const edges = allEdges
      .filter((edge) => edge.executionId === executionId && nodeIds.has(edge.fromNodeId) && nodeIds.has(edge.toNodeId))
      .sort((a, b) => a.edgeId.localeCompare(b.edgeId))

    const byKind = (kind: EvidenceNode["kind"]): EvidenceNode[] => nodes.filter((node) => node.kind === kind)
    const registry = byKind("constitution_registry")[0]
    const binding = byKind("constitution_binding")[0]
    const dispatchBinding = byKind("dispatch_constitution_binding")[0]
    const startedBinding = byKind("started_constitution_binding")[0]
    const runtimeEvidence = byKind("runtime_evidence")[0]
    const reconciliationEvidence = byKind("reconciliation_evidence")[0]
    const reconciliationTruth = byKind("reconciliation_truth")[0]

    const gaps: EvidenceGraphGap[] = []
    const requireNode = (node: EvidenceNode | undefined, code: string, detail: string): void => {
      if (!node) gaps.push({ code, detail })
    }
    requireNode(registry, "MISSING_CONSTITUTION_REGISTRY", "ConstitutionRegistryEvidence is not linked")
    requireNode(binding, "MISSING_CONSTITUTION_BINDING", "ConstitutionBindingEvidence is not linked")
    requireNode(dispatchBinding, "MISSING_DISPATCH_CONSTITUTION_BINDING", "DispatchConstitutionBindingEvidence is not linked")
    requireNode(startedBinding, "MISSING_STARTED_CONSTITUTION_BINDING", "StartedConstitutionBindingEvidence is not linked")
    requireNode(runtimeEvidence, "MISSING_RUNTIME_EVIDENCE", "RuntimeEvidence is not linked")
    requireNode(reconciliationEvidence, "MISSING_RECONCILIATION_EVIDENCE", "ReconciliationEvidence is not linked")
    requireNode(reconciliationTruth, "MISSING_RECONCILIATION_TRUTH", "No truth node was derived from confirmed reconciliation")
    if (binding && !binding.authorityRef) gaps.push({ code: "MISSING_AUTHORITY_LINK", detail: "Constitution binding does not reference authority" })

    const requireEdge = (present: boolean, code: string, detail: string): void => {
      if (!present) gaps.push({ code, detail })
    }
    requireEdge(hasEdge(edges, "binds", registry, binding), "MISSING_REGISTRY_BINDING_EDGE", "Registry does not bind Constitution binding")
    requireEdge(hasEdge(edges, "binds", binding, dispatchBinding), "MISSING_DISPATCH_BINDING_EDGE", "Constitution binding does not bind dispatch")
    requireEdge(hasEdge(edges, "binds", dispatchBinding, startedBinding), "MISSING_STARTED_BINDING_EDGE", "Dispatch binding does not bind started execution")
    requireEdge(hasEdge(edges, "produced-by", runtimeEvidence, startedBinding), "MISSING_RUNTIME_PROVENANCE_EDGE", "Runtime evidence is not produced by started execution")
    requireEdge(hasEdge(edges, "reconciles", reconciliationEvidence, runtimeEvidence), "MISSING_RECONCILIATION_EDGE", "Reconciliation does not reconcile runtime evidence")
    requireEdge(hasEdge(edges, "produced-by", reconciliationTruth, reconciliationEvidence), "MISSING_TRUTH_PROVENANCE_EDGE", "Truth node is not produced by reconciliation")

    const constitutionNodes = [registry, binding, dispatchBinding, startedBinding].filter((node): node is EvidenceNode => Boolean(node))
    const executionNodes = [dispatchBinding, startedBinding].filter((node): node is EvidenceNode => Boolean(node))
    const reconciliationNodes = [reconciliationEvidence, reconciliationTruth].filter((node): node is EvidenceNode => Boolean(node))
    const authorityRefs = binding?.authorityRef ? [binding.authorityRef] : []

    return {
      executionId,
      status: gaps.length === 0 ? "COMPLETE" : "GAP",
      intent: facet(nodes.length > 0 ? nodes : []),
      authority: { ...facet(authorityRefs.length > 0 && binding ? [binding] : []), authorityRefs },
      constitution: facet(constitutionNodes.length === 4 ? constitutionNodes : []),
      runtime: facet(runtimeEvidence ? [runtimeEvidence] : []),
      execution: facet(executionNodes.length === 2 ? executionNodes : []),
      reconciliation: facet(reconciliationNodes.length === 2 ? reconciliationNodes : []),
      gaps,
      nodes,
      edges,
      finalTruthAuthority: false,
    }
  }
}
