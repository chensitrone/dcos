import { createHash } from "node:crypto"
import { canonicalStringify } from "@/lib/authority/canonical"
import type {
  ConstitutionBindingEvidenceStore,
  DispatchConstitutionBindingEvidenceStore,
} from "@/lib/constitution/binding-evidence"
import type { ConstitutionRegistryEvidenceStore } from "@/lib/constitution/registry-evidence"
import type { StartedConstitutionBindingEvidenceStore } from "@/lib/constitution/started-binding"
import { validateReconciliationRecordStrict, type ReconciliationStore } from "@/lib/execution-reconciliation/store"
import type { StoredReconciliationRecord } from "@/lib/execution-reconciliation/types"
import type { VolRuntimeEvidence } from "@/lib/runtime-adapter/vol/types"
import type { RuntimeVerificationEvidence, RuntimeVerificationEvidenceStore } from "@/lib/runtime-verification"
import {
  normalizeRuntimeEvidenceRecord,
  type RuntimeEvidenceFacet,
} from "@/lib/runtime-evidence"
import { EvidenceGraphStore } from "./store"
import {
  createEvidenceEdge,
  createEvidenceNode,
  createReconciliationTruthNode,
  type EvidenceEdge,
  type EvidenceGraphGap,
  type EvidenceGraphQuery,
  type EvidenceNode,
} from "./types"

export type EvidenceGraphProjectionDependencies = {
  constitutionBindings: Pick<ConstitutionBindingEvidenceStore, "listByExecutionId">
  registryEvidence: Pick<ConstitutionRegistryEvidenceStore, "load">
  dispatchBindings: Pick<DispatchConstitutionBindingEvidenceStore, "listByExecutionId">
  startedBindings: Pick<StartedConstitutionBindingEvidenceStore, "listByExecutionId">
  runtimeEvidence: {
    list(executionId: string): Promise<RuntimeEvidenceFacet[] | VolRuntimeEvidence[]>
  }
  verificationEvidence: Pick<RuntimeVerificationEvidenceStore, "listByRuntimeId">
  reconciliation: Pick<ReconciliationStore, "listRecords">
  graph: Pick<EvidenceGraphStore, "appendNode" | "appendEdge" | "query">
}

export type EvidenceGraphProjectionResult =
  | { status: "COMPLETE"; graph: EvidenceGraphQuery }
  | { status: "GAP"; gaps: EvidenceGraphGap[]; graph?: EvidenceGraphQuery }

type EvidenceGraphProjectionGap = Extract<EvidenceGraphProjectionResult, { status: "GAP" }>

function sourceDigest(value: unknown): string {
  return createHash("sha256").update(canonicalStringify(value), "utf8").digest("hex")
}

function gap(code: string, detail: string): EvidenceGraphProjectionGap {
  return { status: "GAP", gaps: [{ code, detail }] }
}

function exactlyOne<T>(values: T[], label: string): T | EvidenceGraphProjectionGap {
  if (values.length === 0) return gap("MISSING_" + label, label + " is not available")
  if (values.length > 1) return gap("AMBIGUOUS_" + label, label + " is not unique for execution")
  return values[0]
}

function isGap(value: unknown): value is EvidenceGraphProjectionGap {
  return typeof value === "object" && value !== null && (value as { status?: unknown }).status === "GAP"
}

function validateRuntimeEvidence(evidence: RuntimeEvidenceFacet, executionId: string): EvidenceGraphProjectionGap | null {
  if (evidence.executionId !== executionId) return gap("RUNTIME_SCOPE_CONFLICT", "runtime evidence executionId does not match projection scope")
  if (evidence.trustLevel !== "observed" || evidence.finalTruthAuthority !== false) {
    return gap("RUNTIME_TRUST_BOUNDARY_CONFLICT", "runtime evidence attempted to exceed observed-only authority")
  }
  return null
}

function reconciliationTimestamp(record: StoredReconciliationRecord): string {
  return record.resolvedAt ?? record.openedAt
}

export class EvidenceGraphProjector {
  constructor(private readonly dependencies: EvidenceGraphProjectionDependencies) {}

  async project(executionId: string): Promise<EvidenceGraphProjectionResult> {
    if (!executionId) return gap("INVALID_EXECUTION_ID", "executionId must be a non-empty string")

    try {
      const [bindings, dispatchBindings, startedBindings, rawRuntimeEvidence, allReconciliations] = await Promise.all([
        this.dependencies.constitutionBindings.listByExecutionId(executionId),
        this.dependencies.dispatchBindings.listByExecutionId(executionId),
        this.dependencies.startedBindings.listByExecutionId(executionId),
        this.dependencies.runtimeEvidence.list(executionId),
        this.dependencies.reconciliation.listRecords(),
      ])
      const binding = exactlyOne(bindings, "CONSTITUTION_BINDING")
      if (isGap(binding)) return binding
      if (!binding.registryEvidenceRef) return gap("MISSING_CONSTITUTION_REGISTRY_REF", "Constitution binding has no Registry evidence reference")
      if (!binding.grantId) return gap("MISSING_AUTHORITY_REF", "Constitution binding has no grantId authority reference")

      const registry = await this.dependencies.registryEvidence.load(binding.registryEvidenceRef)
      if (!registry) return gap("MISSING_CONSTITUTION_REGISTRY", "Referenced Constitution Registry evidence is not available")
      const dispatch = exactlyOne(dispatchBindings, "DISPATCH_CONSTITUTION_BINDING")
      if (isGap(dispatch)) return dispatch
      const started = exactlyOne(startedBindings, "STARTED_CONSTITUTION_BINDING")
      if (isGap(started)) return started
      if (rawRuntimeEvidence.length === 0) return gap("MISSING_RUNTIME_EVIDENCE", "RuntimeEvidence is not available")
      const reconciliationRecords = allReconciliations
        .map((record) => validateReconciliationRecordStrict(record))
        .filter((record) => record.executionId === executionId)
      const reconciliation = exactlyOne(reconciliationRecords, "RECONCILIATION_EVIDENCE")
      if (isGap(reconciliation)) return reconciliation

      let runtimeEvidence: RuntimeEvidenceFacet[]
      try {
        runtimeEvidence = rawRuntimeEvidence.map((evidence) => normalizeRuntimeEvidenceRecord(
          evidence as RuntimeEvidenceFacet | VolRuntimeEvidence,
          { providerId: reconciliation.providerId },
        ))
      } catch (error) {
        return gap("SOURCE_EVIDENCE_REJECTED", "Runtime evidence failed Facet normalization/validation: " + String((error as Error).message))
      }

      if (
        registry.evidenceId !== binding.registryEvidenceRef
        || registry.constitutionVersion !== binding.constitutionVersion
        || registry.digest !== binding.constitutionDigest
        || registry.transition.to !== "ACTIVE"
      ) {
        return gap("CONSTITUTION_REGISTRY_CONFLICT", "Registry evidence does not match Constitution binding")
      }
      if (
        dispatch.executionId !== executionId
        || dispatch.constitutionBindingRef !== binding.evidenceId
        || dispatch.constitutionDigest !== binding.constitutionDigest
      ) {
        return gap("DISPATCH_BINDING_CONFLICT", "Dispatch Constitution binding does not match execution binding")
      }
      if (
        started.executionId !== executionId
        || started.dispatchId !== dispatch.dispatchId
        || started.constitutionBindingRef !== binding.evidenceId
        || started.constitutionDigest !== binding.constitutionDigest
      ) {
        return gap("STARTED_BINDING_CONFLICT", "Started Constitution binding does not match dispatch binding")
      }
      for (const evidence of runtimeEvidence) {
        const invalid = validateRuntimeEvidence(evidence, executionId)
        if (invalid) return invalid
        if (evidence.dispatchId !== started.dispatchId) {
          return gap("RUNTIME_DISPATCH_CONFLICT", "RuntimeEvidence does not match started dispatch")
        }
        if (evidence.runtimeId !== reconciliation.runtimeId) {
          return gap("RUNTIME_IDENTITY_CONFLICT", "RuntimeEvidence runtimeId does not match reconciliation")
        }
        if (evidence.providerId !== reconciliation.providerId) {
          return gap("RUNTIME_PROVIDER_CONFLICT", "RuntimeEvidence providerId does not match reconciliation")
        }
      }
      const verificationByRuntime = new Map<string, RuntimeVerificationEvidence>()
      for (const runtimeId of [...new Set(runtimeEvidence.map((evidence) => evidence.runtimeId))].sort()) {
        const matches = await this.dependencies.verificationEvidence.listByRuntimeId(runtimeId)
        if (matches.length > 1) return gap("AMBIGUOUS_RUNTIME_VERIFICATION", "Runtime verification is not unique for " + runtimeId)
        if (matches[0]) verificationByRuntime.set(runtimeId, matches[0])
      }
      if (reconciliation.dispatchId !== started.dispatchId) {
        return gap("RECONCILIATION_DISPATCH_CONFLICT", "ReconciliationEvidence does not match started dispatch")
      }

      const registryNode = createEvidenceNode({
        executionId,
        kind: "constitution_registry",
        evidenceRef: registry.evidenceId,
        evidenceDigest: sourceDigest(registry),
        recordedAt: registry.at,
      })
      const bindingNode = createEvidenceNode({
        executionId,
        kind: "constitution_binding",
        evidenceRef: binding.evidenceId,
        evidenceDigest: sourceDigest(binding),
        authorityRef: binding.grantId,
        recordedAt: binding.boundAt,
      })
      const dispatchNode = createEvidenceNode({
        executionId,
        kind: "dispatch_constitution_binding",
        evidenceRef: dispatch.evidenceId,
        evidenceDigest: sourceDigest(dispatch),
        recordedAt: dispatch.boundAt,
      })
      const startedNode = createEvidenceNode({
        executionId,
        kind: "started_constitution_binding",
        evidenceRef: started.evidenceId,
        evidenceDigest: sourceDigest(started),
        recordedAt: started.boundAt,
      })
      const runtimeNodes = runtimeEvidence.map((evidence) => createEvidenceNode({
        executionId,
        kind: "runtime_evidence",
        evidenceRef: evidence.facetId,
        evidenceDigest: evidence.digest,
        runtimeRef: evidence.runtimeId,
        recordedAt: evidence.observedAt,
      }))
      const verificationNodes = [...verificationByRuntime.values()].map((evidence) => createEvidenceNode({
        executionId,
        kind: "verification",
        evidenceRef: evidence.verificationId,
        evidenceDigest: sourceDigest(evidence),
        runtimeId: evidence.runtimeId,
        runtimeVersion: evidence.runtimeVersion,
        probeDigest: evidence.probeDigest,
        policyDigest: evidence.policyDigest,
        verifierId: evidence.verifierId,
        attestation: evidence.attestation,
        verificationStatus: evidence.verificationStatus,
        recordedAt: evidence.verifiedAt,
      }))
      const reconciliationAt = reconciliationTimestamp(reconciliation)
      const reconciliationNode = createEvidenceNode({
        executionId,
        kind: "reconciliation_evidence",
        evidenceRef: reconciliation.reconciliationId,
        evidenceDigest: sourceDigest(reconciliation),
        ...(reconciliation.verdict !== undefined ? { reconciliationVerdict: reconciliation.verdict } : {}),
        recordedAt: reconciliationAt,
      })

      const confirmed = reconciliation.verdict === "confirmed_not_run"
        || reconciliation.verdict === "confirmed_succeeded"
        || reconciliation.verdict === "confirmed_failed"
      if (confirmed && (reconciliation.state !== "resolved" || !reconciliation.resolvedAt)) {
        return gap("RECONCILIATION_TRUTH_CONFLICT", "confirmed reconciliation must be resolved with resolvedAt")
      }
      const truthNode = confirmed
        ? createReconciliationTruthNode({ reconciliationNode, recordedAt: reconciliation.resolvedAt as string })
        : undefined

      const nodes: EvidenceNode[] = [registryNode, bindingNode, dispatchNode, startedNode, ...runtimeNodes, ...verificationNodes, reconciliationNode]
      if (truthNode) nodes.push(truthNode)
      const edges: EvidenceEdge[] = [
        createEvidenceEdge({ executionId, type: "binds", fromNodeId: registryNode.nodeId, toNodeId: bindingNode.nodeId, recordedAt: binding.boundAt }),
        createEvidenceEdge({ executionId, type: "binds", fromNodeId: bindingNode.nodeId, toNodeId: dispatchNode.nodeId, recordedAt: dispatch.boundAt }),
        createEvidenceEdge({ executionId, type: "binds", fromNodeId: dispatchNode.nodeId, toNodeId: startedNode.nodeId, recordedAt: started.boundAt }),
        ...runtimeNodes.map((runtimeNode, index) => createEvidenceEdge({
          executionId,
          type: "produced-by" as const,
          fromNodeId: runtimeNode.nodeId,
          toNodeId: startedNode.nodeId,
          recordedAt: runtimeEvidence[index].observedAt,
        })),
        ...runtimeNodes.map((runtimeNode) => createEvidenceEdge({
          executionId,
          type: "reconciles" as const,
          fromNodeId: reconciliationNode.nodeId,
          toNodeId: runtimeNode.nodeId,
          recordedAt: reconciliationAt,
        })),
        ...verificationNodes.flatMap((verificationNode) => runtimeNodes
          .filter((runtimeNode) => runtimeNode.runtimeRef === verificationNode.runtimeId)
          .map((runtimeNode) => createEvidenceEdge({
            executionId,
            type: "validates" as const,
            fromNodeId: verificationNode.nodeId,
            toNodeId: runtimeNode.nodeId,
            recordedAt: verificationNode.recordedAt,
          }))),
      ]
      if (truthNode) {
        edges.push(createEvidenceEdge({
          executionId,
          type: "produced-by",
          fromNodeId: truthNode.nodeId,
          toNodeId: reconciliationNode.nodeId,
          recordedAt: reconciliation.resolvedAt as string,
        }))
      }

      for (const node of nodes) await this.dependencies.graph.appendNode(node)
      for (const edge of edges) await this.dependencies.graph.appendEdge(edge)
      const graph = await this.dependencies.graph.query(executionId)
      return graph.status === "COMPLETE" ? { status: "COMPLETE", graph } : { status: "GAP", gaps: graph.gaps, graph }
    } catch (error) {
      return gap("SOURCE_EVIDENCE_REJECTED", error instanceof Error ? error.message : String(error))
    }
  }
}
