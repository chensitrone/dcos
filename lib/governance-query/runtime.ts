import "server-only"

import { join, resolve } from "node:path"

import { EvidenceGraphStore } from "@/lib/evidence-graph"
import { GovernanceQueryEngine } from "./engine"

export function resolveGovernanceEvidenceGraphRoot(projectRoot = process.env.DCOS_PROJECT_ROOT ?? "."): string {
  if (process.env.DCOS_EVIDENCE_GRAPH_ROOT) return resolve(process.env.DCOS_EVIDENCE_GRAPH_ROOT)
  return join(resolve(projectRoot), "data", "evidence_graph")
}

export function createProductionGovernanceQueryEngine(projectRoot = process.env.DCOS_PROJECT_ROOT ?? "."): GovernanceQueryEngine {
  return new GovernanceQueryEngine(new EvidenceGraphStore(resolveGovernanceEvidenceGraphRoot(projectRoot)))
}