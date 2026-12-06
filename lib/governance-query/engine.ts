import type { EvidenceGraphQuery, EvidenceGraphStore, EvidenceNode } from "@/lib/evidence-graph"
import type {
  EvidencePath,
  GovernanceAnswer,
  GovernanceQuery,
  GovernanceQuestionType,
  TrustExplanation,
} from "./types"

type GraphReader = Pick<EvidenceGraphStore, "query">

function pathFor(graph: EvidenceGraphQuery, nodes: EvidenceNode[], edgeIds?: Set<string>): EvidencePath {
  const nodeIds = new Set(nodes.map((node) => node.nodeId))
  const edges = graph.edges.filter((edge) => (
    edgeIds ? edgeIds.has(edge.edgeId) : nodeIds.has(edge.fromNodeId) && nodeIds.has(edge.toNodeId)
  ))
  return {
    nodes: nodes
      .map(({ nodeId, kind, evidenceRef }) => ({ nodeId, kind, evidenceRef }))
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
    edges: edges
      .map(({ edgeId, type, fromNodeId, toNodeId }) => ({ edgeId, type, fromNodeId, toNodeId }))
      .sort((a, b) => a.edgeId.localeCompare(b.edgeId)),
    evidenceRefs: [...new Set(nodes.map((node) => node.evidenceRef))].sort(),
  }
}

function trust(
  basis: TrustExplanation["basis"],
  statement: string,
  limits: string[],
): TrustExplanation {
  return { basis, statement, limits, finalTruthAuthority: false }
}

function answer(input: {
  query: GovernanceQuery
  status: GovernanceAnswer["status"]
  answerCode: string
  summary: string
  evidencePath: EvidencePath
  trust: TrustExplanation
  gaps?: GovernanceAnswer["gaps"]
}): GovernanceAnswer {
  return {
    executionId: input.query.executionId,
    question: input.query.question,
    status: input.status,
    answerCode: input.answerCode,
    summary: input.summary,
    evidencePath: input.evidencePath,
    trust: input.trust,
    gaps: input.gaps ?? [],
    finalTruthAuthority: false,
  }
}

function emptyPath(): EvidencePath {
  return { nodes: [], edges: [], evidenceRefs: [] }
}

function node(graph: EvidenceGraphQuery, kind: EvidenceNode["kind"]): EvidenceNode | undefined {
  return graph.nodes.find((candidate) => candidate.kind === kind)
}

function edgesBetween(graph: EvidenceGraphQuery, chain: EvidenceNode[]): Set<string> {
  const ids = new Set<string>()
  for (let index = 0; index < chain.length - 1; index += 1) {
    const from = chain[index]
    const to = chain[index + 1]
    const edge = graph.edges.find((candidate) => (
      candidate.type === "binds" && candidate.fromNodeId === from.nodeId && candidate.toNodeId === to.nodeId
    ))
    if (edge) ids.add(edge.edgeId)
  }
  return ids
}

function whyAllowed(query: GovernanceQuery, graph: EvidenceGraphQuery): GovernanceAnswer {
  const registry = node(graph, "constitution_registry")
  const binding = node(graph, "constitution_binding")
  const dispatch = node(graph, "dispatch_constitution_binding")
  const started = node(graph, "started_constitution_binding")
  const existing = [registry, binding, dispatch, started].filter((item): item is EvidenceNode => Boolean(item))
  const edgeIds = existing.length === 4 ? edgesBetween(graph, existing) : new Set<string>()
  const gaps = []
  if (!registry) gaps.push({ code: "MISSING_CONSTITUTION_REGISTRY", detail: "Registry evidence is missing" })
  if (!binding) gaps.push({ code: "MISSING_CONSTITUTION_BINDING", detail: "Constitution binding evidence is missing" })
  if (binding && !binding.authorityRef) gaps.push({ code: "MISSING_AUTHORITY_LINK", detail: "Constitution binding has no authority reference" })
  if (!dispatch) gaps.push({ code: "MISSING_DISPATCH_CONSTITUTION_BINDING", detail: "Dispatch Constitution binding is missing" })
  if (!started) gaps.push({ code: "MISSING_STARTED_CONSTITUTION_BINDING", detail: "Started Constitution binding is missing" })
  if (existing.length === 4 && edgeIds.size !== 3) gaps.push({ code: "BROKEN_ALLOWANCE_PATH", detail: "Constitution allowance lineage is not connected" })
  if (gaps.length > 0) {
    return answer({
      query,
      status: "GAP",
      answerCode: "ALLOWANCE_LINEAGE_INCOMPLETE",
      summary: "The available evidence cannot explain the full governance allowance lineage.",
      evidencePath: pathFor(graph, existing, edgeIds),
      trust: trust("insufficient", "Allowance cannot be explained from an incomplete Constitution path.", ["No authorization decision is inferred from missing evidence."]),
      gaps,
    })
  }
  return answer({
    query,
    status: "EXPLAINED",
    answerCode: "ALLOWANCE_LINEAGE_LINKED",
    summary: "The execution is linked from the governed Registry through Constitution, dispatch and started bindings.",
    evidencePath: pathFor(graph, existing, edgeIds),
    trust: trust("authority-lineage", "This path explains which governance and authority binding the execution used.", ["It does not prove a capability was exercised correctly.", "It does not prove runtime outcome or final truth."]),
  })
}

function withinAuthority(query: GovernanceQuery, graph: EvidenceGraphQuery): GovernanceAnswer {
  const binding = node(graph, "constitution_binding")
  const nodes = binding ? [binding] : []
  const gaps = binding
    ? [{ code: "MISSING_CAPABILITY_VERIFICATION", detail: "Evidence Graph has authority binding but no capability verification node" }]
    : [{ code: "MISSING_CONSTITUTION_BINDING", detail: "Constitution binding evidence is missing" }]
  return answer({
    query,
    status: "GAP",
    answerCode: "AUTHORITY_SCOPE_UNPROVEN",
    summary: query.capability
      ? "The graph cannot verify capability " + query.capability + " from authority binding alone."
      : "The graph links authority but does not contain capability verification evidence.",
    evidencePath: pathFor(graph, nodes),
    trust: trust("capability-verification", "Verification may prove a capability only when dedicated capability evidence is linked.", ["Authority binding alone is not capability verification.", "No execution truth is inferred."]),
    gaps,
  })
}

function whichRuntime(query: GovernanceQuery, graph: EvidenceGraphQuery): GovernanceAnswer {
  const runtimeNodes = graph.nodes.filter((candidate) => candidate.kind === "runtime_evidence")
  const runtimeRefs = [...new Set(runtimeNodes.flatMap((candidate) => candidate.runtimeRef ? [candidate.runtimeRef] : []))].sort()
  if (runtimeRefs.length === 0) {
    return answer({
      query,
      status: "GAP",
      answerCode: "RUNTIME_IDENTITY_MISSING",
      summary: "Runtime evidence is absent or does not identify the runtime.",
      evidencePath: pathFor(graph, runtimeNodes),
      trust: trust("insufficient", "No runtime identity can be explained without a runtime reference.", ["No runtime is guessed from adapter names or caller input."]),
      gaps: [{ code: "MISSING_RUNTIME_IDENTITY", detail: "No runtimeRef is linked" }],
    })
  }
  return answer({
    query,
    status: "EXPLAINED",
    answerCode: "RUNTIME_IDENTITY_OBSERVED",
    summary: "Observed runtime evidence identifies: " + runtimeRefs.join(", ") + ".",
    evidencePath: pathFor(graph, runtimeNodes),
    trust: trust("runtime-observation", "Runtime identity is reported by observed runtime evidence.", ["Observation does not verify capability.", "Observation is not execution truth."]),
  })
}

function runtimeVerified(query: GovernanceQuery, graph: EvidenceGraphQuery): GovernanceAnswer {
  const runtimeNodes = graph.nodes.filter((candidate) => candidate.kind === "runtime_evidence")
  const verificationNodes = graph.nodes.filter((candidate) => candidate.kind === "verification")
  const validatesEdges = graph.edges.filter((edge) => {
    if (edge.type !== "validates") return false
    const verification = verificationNodes.find((candidate) => candidate.nodeId === edge.fromNodeId)
    const runtime = runtimeNodes.find((candidate) => candidate.nodeId === edge.toNodeId)
    return Boolean(verification && runtime && verification.runtimeId === runtime.runtimeRef)
  })
  const linkedVerificationIds = new Set(validatesEdges.map((edge) => edge.fromNodeId))
  const linked = verificationNodes.filter((candidate) => linkedVerificationIds.has(candidate.nodeId))
  const pathNodes = [...runtimeNodes, ...verificationNodes]
  const pathEdges = new Set(validatesEdges.map((edge) => edge.edgeId))
  const verified = linked.filter((candidate) => candidate.verificationStatus === "VERIFIED")
  if (verified.length > 0 && linked.every((candidate) => candidate.verificationStatus === "VERIFIED")) {
    return answer({
      query,
      status: "SUPPORTED",
      answerCode: "RUNTIME_VERIFICATION_SUPPORTED",
      summary: "Independent verification evidence supports the observed runtime capability.",
      evidencePath: pathFor(graph, pathNodes, pathEdges),
      trust: trust("capability-verification", "A digest-validated verification attestation is linked to the observed runtime.", ["Verification supports capability only.", "Verification does not authorize execution or prove execution truth."]),
    })
  }
  if (linked.some((candidate) => candidate.verificationStatus === "FAILED")) {
    return answer({
      query,
      status: "GAP",
      answerCode: "RUNTIME_VERIFICATION_FAILED",
      summary: "Linked verification evidence records a failed runtime verification.",
      evidencePath: pathFor(graph, pathNodes, pathEdges),
      trust: trust("capability-verification", "The failed attestation is retained as capability evidence.", ["Failed verification cannot support capability.", "It does not determine execution truth."]),
      gaps: [{ code: "RUNTIME_VERIFICATION_FAILED", detail: "Verification status is FAILED" }],
    })
  }
  if (verificationNodes.length > 0) {
    return answer({
      query,
      status: "GAP",
      answerCode: "VERIFICATION_RUNTIME_LINK_MISSING",
      summary: "Verification evidence exists but is not linked to the observed runtime.",
      evidencePath: pathFor(graph, pathNodes, pathEdges),
      trust: trust("insufficient", "Unlinked verification cannot support a runtime capability.", ["A validates edge with matching runtime identity is required."]),
      gaps: [{ code: "MISSING_VERIFICATION_RUNTIME_EDGE", detail: "No valid verification --validates--> runtime path is linked" }],
    })
  }
  return answer({
    query,
    status: "GAP",
    answerCode: runtimeNodes.length > 0 ? "RUNTIME_OBSERVATION_ONLY" : "RUNTIME_EVIDENCE_MISSING",
    summary: runtimeNodes.length > 0
      ? "Runtime receipts are observations and do not verify runtime capability or execution truth."
      : "No runtime evidence is linked.",
    evidencePath: pathFor(graph, runtimeNodes),
    trust: runtimeNodes.length > 0
      ? trust("runtime-observation", "The linked receipts have observed trust only.", ["Observed runtime receipt is not verified capability.", "Observed runtime receipt is not truth."])
      : trust("insufficient", "Runtime verification cannot be explained without evidence.", ["Missing evidence is not verification failure or success."]),
    gaps: [{
      code: runtimeNodes.length > 0 ? "MISSING_CAPABILITY_VERIFICATION" : "MISSING_RUNTIME_EVIDENCE",
      detail: runtimeNodes.length > 0 ? "Only observed runtime receipts are linked" : "RuntimeEvidence is missing",
    }],
  })
}

function truthSupport(query: GovernanceQuery, graph: EvidenceGraphQuery): GovernanceAnswer {
  const reconciliation = node(graph, "reconciliation_evidence")
  const truthNode = node(graph, "reconciliation_truth")
  const runtimeNodes = graph.nodes.filter((candidate) => candidate.kind === "runtime_evidence")
  const nodes = [...runtimeNodes, ...(reconciliation ? [reconciliation] : []), ...(truthNode ? [truthNode] : [])]
  const truthEdge = reconciliation && truthNode
    ? graph.edges.find((edge) => edge.type === "produced-by" && edge.fromNodeId === truthNode.nodeId && edge.toNodeId === reconciliation.nodeId)
    : undefined
  if (!reconciliation || !truthNode || !truthEdge || !truthNode.reconciliationVerdict?.startsWith("confirmed_")) {
    return answer({
      query,
      status: "GAP",
      answerCode: "RECONCILIATION_TRUTH_MISSING",
      summary: "Observed runtime evidence is not backed by a confirmed reconciliation truth path.",
      evidencePath: pathFor(graph, nodes, truthEdge ? new Set([truthEdge.edgeId]) : new Set()),
      trust: trust(runtimeNodes.length > 0 ? "runtime-observation" : "insufficient", "Final truth requires confirmed reconciliation evidence.", ["Runtime self-report cannot become truth.", "Unresolved reconciliation cannot become truth."]),
      gaps: [{ code: "MISSING_RECONCILIATION_TRUTH", detail: "Confirmed reconciliation truth node/path is missing" }],
    })
  }
  return answer({
    query,
    status: "EXPLAINED",
    answerCode: "RECONCILIATION_TRUTH_LINKED",
    summary: "Truth support is linked to reconciliation verdict " + truthNode.reconciliationVerdict + ".",
    evidencePath: pathFor(graph, nodes, new Set([truthEdge.edgeId])),
    trust: trust("reconciliation-confirmed", "The truth reference is produced only by confirmed reconciliation.", ["The Query engine does not issue or alter the verdict.", "Runtime observations remain supporting evidence only."]),
  })
}

function whyFallback(query: GovernanceQuery, graph: EvidenceGraphQuery): GovernanceAnswer {
  const fallbackEdges = graph.edges.filter((edge) => edge.type === "branches-from")
  const nodeIds = new Set(fallbackEdges.flatMap((edge) => [edge.fromNodeId, edge.toNodeId]))
  const nodes = graph.nodes.filter((candidate) => nodeIds.has(candidate.nodeId))
  if (fallbackEdges.length === 0) {
    const runtimeNodes = graph.nodes.filter((candidate) => candidate.kind === "runtime_evidence")
    return answer({
      query,
      status: "GAP",
      answerCode: "FALLBACK_LINEAGE_MISSING",
      summary: "No branches-from evidence explains a fallback.",
      evidencePath: pathFor(graph, runtimeNodes),
      trust: trust("insufficient", "Fallback cannot be inferred from multiple runtime observations alone.", ["A branches-from edge is required."]),
      gaps: [{ code: "MISSING_FALLBACK_BRANCH_EVIDENCE", detail: "No branches-from edge is linked" }],
    })
  }
  return answer({
    query,
    status: "EXPLAINED",
    answerCode: "FALLBACK_BRANCH_LINKED",
    summary: "The graph contains an explicit branches-from fallback lineage.",
    evidencePath: pathFor(graph, nodes, new Set(fallbackEdges.map((edge) => edge.edgeId))),
    trust: trust("fallback-lineage", "Fallback is explained by an explicit graph branch.", ["The branch explains lineage, not whether fallback policy was correct."]),
  })
}

function whyRejected(query: GovernanceQuery, graph: EvidenceGraphQuery): GovernanceAnswer {
  return answer({
    query,
    status: "GAP",
    answerCode: "REJECTION_EVIDENCE_MISSING",
    summary: "The current Evidence Graph has no rejection evidence node, so a rejection reason cannot be inferred.",
    evidencePath: pathFor(graph, graph.nodes),
    trust: trust("insufficient", "Absence or GAP is not itself proof of rejection.", ["A dedicated rejection evidence reference is required."]),
    gaps: [{ code: "MISSING_REJECTION_EVIDENCE", detail: "No rejection evidence type is linked" }],
  })
}

export class GovernanceQueryEngine {
  constructor(private readonly graph: GraphReader) {}

  async query(input: GovernanceQuery): Promise<GovernanceAnswer> {
    if (!input.executionId) {
      return answer({
        query: input,
        status: "GAP",
        answerCode: "INVALID_EXECUTION_ID",
        summary: "executionId is required.",
        evidencePath: emptyPath(),
        trust: trust("insufficient", "No evidence can be queried without an executionId.", ["No decision is inferred."]),
        gaps: [{ code: "INVALID_EXECUTION_ID", detail: "executionId must be a non-empty string" }],
      })
    }
    let graph: EvidenceGraphQuery
    try {
      graph = await this.graph.query(input.executionId)
    } catch (error) {
      return answer({
        query: input,
        status: "GAP",
        answerCode: "GRAPH_EVIDENCE_REJECTED",
        summary: "Evidence Graph integrity validation failed.",
        evidencePath: emptyPath(),
        trust: trust("insufficient", "Tampered or corrupt graph evidence cannot support an explanation.", ["Rejected graph content is not exposed as trusted evidence."]),
        gaps: [{ code: "GRAPH_EVIDENCE_REJECTED", detail: error instanceof Error ? error.message : String(error) }],
      })
    }

    const handlers: Record<GovernanceQuestionType, (query: GovernanceQuery, graph: EvidenceGraphQuery) => GovernanceAnswer> = {
      why_allowed: whyAllowed,
      within_authority: withinAuthority,
      which_runtime: whichRuntime,
      runtime_verified: runtimeVerified,
      truth_support: truthSupport,
      why_fallback: whyFallback,
      why_rejected: whyRejected,
    }
    return handlers[input.question](input, graph)
  }
}
