/**
 * DCOS-AGENT-DISPATCH-1:Agent selection + Durable AgentAssignment。
 * append-only assignment history；assignment ≠ execution permission。
 */
import { createHash } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  AgentDispatchState,
  AgentDriftState,
  AgentEligibilityResult,
  AgentScoreResult,
  AgentSelectionInput,
  AgentSelectionResult,
  AgentSnapshot,
  DurableAgentAssignment,
  TaskRequirement,
} from "./types"
import { evaluateAgentEligibility, scoreAgentCandidate } from "./eligibility"

function requirementDigest(req: TaskRequirement): string {
  return createHash("sha256")
    .update(JSON.stringify(req))
    .digest("hex")
}

function candidateDigest(agent: AgentSnapshot): string {
  return createHash("sha256")
    .update(JSON.stringify(agent))
    .digest("hex")
}

function bindingDigest(assignment: Pick<DurableAgentAssignment, "selectedAgentId" | "selectedRuntimeId" | "selectedModelId" | "selectedProviderId" | "taskId" | "executionId" | "attemptNumber">): string {
  return createHash("sha256")
    .update([assignment.selectedAgentId, assignment.selectedRuntimeId, assignment.selectedModelId, assignment.selectedProviderId, assignment.taskId, assignment.executionId, String(assignment.attemptNumber)].join("|"))
    .digest("hex")
}

export function selectAgents(input: AgentSelectionInput): AgentSelectionResult {
  const policy = input.policy ?? {}
  const allowSuspect = policy.allowSuspect ?? false
  const allowStale = policy.allowStale ?? false
  const maxSelected = policy.maxSelected ?? 1

  const sufficientSet: AgentSnapshot[] = []
  const rejected: AgentSelectionResult["rejected"] = []

  for (const agent of input.candidates) {
    const drift = input.driftStateByAgent[agent.officialId]
    const eligibility = evaluateAgentEligibility({
      agent,
      requirement: input.requirement,
      driftState: drift,
      allowSuspect,
      allowStale,
    })

    if (!eligibility.eligible) {
      rejected.push({ agent, reason: eligibility.reason ?? "ineligible" })
      continue
    }

    if (eligibility.sufficiency === "sufficient") {
      sufficientSet.push(agent)
    }
  }

  if (sufficientSet.length === 0) {
    return {
      outcome: input.candidates.length === 0 ? "no_eligible_agent" : "no_sufficient_agent",
      sufficientSet: [],
      rejected,
      attribution: {
        requirementDigest: requirementDigest(input.requirement),
        candidateDigests: input.candidates.map(candidateDigest),
        policyVersion: "agent-dispatch-v1",
      },
    }
  }

  const scored = sufficientSet.map((agent) => ({
    agent,
    scoreResult: scoreAgentCandidate({
      agent,
      requirement: input.requirement,
      eligibility: evaluateAgentEligibility({
        agent,
        requirement: input.requirement,
        driftState: input.driftStateByAgent[agent.officialId],
        allowSuspect,
        allowStale,
      }),
      costWeight: policy.costWeight,
      reliabilityWeight: policy.reliabilityWeight,
    }),
  }))

  scored.sort((a, b) => {
    if (b.scoreResult.score !== a.scoreResult.score) return b.scoreResult.score - a.scoreResult.score
    return a.scoreResult.tieBreakKey.localeCompare(b.scoreResult.tieBreakKey)
  })

  const selected = scored.slice(0, maxSelected).map((s) => {
    s.scoreResult.rank = scored.findIndex((x) => x.agent.officialId === s.agent.officialId) + 1
    return s.agent
  })

  return {
    outcome: "selected",
    selected: selected[0],
    sufficientSet: selected,
    rejected,
    attribution: {
      requirementDigest: requirementDigest(input.requirement),
      candidateDigests: input.candidates.map(candidateDigest),
      policyVersion: "agent-dispatch-v1",
    },
  }
}

/** 从 selection 创建 durable assignment(不写入 store)。 */
export function createAssignment(input: {
  executionId: string
  taskId: string
  attemptNumber: number
  ticketId?: string
  selection: AgentSelectionResult
}): DurableAgentAssignment {
  const agent = input.selection.selected!
  const reasons = input.selection.rejected.map((r) => `${r.agent.officialId}:${r.reason}`)
  return {
    version: 1,
    assignmentId: createHash("sha256")
      .update([input.executionId, agent.officialId, input.taskId, String(input.attemptNumber)].join("|"))
      .digest("hex"),
    executionId: input.executionId,
    taskId: input.taskId,
    attemptNumber: input.attemptNumber,
    ticketId: input.ticketId,
    selectedAgentId: agent.officialId,
    selectedRuntimeId: agent.officialId.toLowerCase().replace(/\s+/g, "-"),
    selectedModelId: agent.modelId,
    selectedProviderId: agent.providerId,
    sufficiency: "sufficient",
    eligibilityReasons: reasons,
    driftState: undefined,
    score: 0,
    rank: 1,
    bindingDigest: "",
    state: "assigned",
    assignedAt: new Date().toISOString(),
    policyVersion: "agent-dispatch-v1",
  }
}

export function sealAssignment(assignment: DurableAgentAssignment): DurableAgentAssignment {
  return { ...assignment, bindingDigest: bindingDigest(assignment), state: "assigned" as AgentDispatchState }
}

/** Durable AgentAssignment store(append-only / fail-closed)。 */
export class AgentAssignmentStore {
  constructor(private root: string) {}

  private path(assignmentId: string): string {
    return join(this.root, "assignments", `${assignmentId}.json`)
  }

  init() {
    mkdirSync(join(this.root, "assignments"), { recursive: true })
    mkdirSync(join(this.root, "history"), { recursive: true })
  }

  append(assignment: DurableAgentAssignment): void {
    this.init()
    const path = this.path(assignment.assignmentId)
    const fd = openSync(path, "wx")
    try {
      writeSync(fd, JSON.stringify(assignment, null, 2))
    } finally {
      closeSync(fd)
    }
  }

  load(assignmentId: string): DurableAgentAssignment | undefined {
    const path = this.path(assignmentId)
    try {
      return JSON.parse(readFileSync(path, "utf-8")) as DurableAgentAssignment
    } catch {
      return undefined
    }
  }

  latestForExecution(executionId: string): DurableAgentAssignment | undefined {
    this.init()
    const dir = join(this.root, "assignments")
    let latest: DurableAgentAssignment | undefined
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue
      try {
        const rec = JSON.parse(readFileSync(join(dir, file), "utf-8")) as DurableAgentAssignment
        if (rec.executionId === executionId && (!latest || rec.attemptNumber >= latest.attemptNumber)) {
          latest = rec
        }
      } catch {
        // corrupt → skip
      }
    }
    return latest
  }

  listAll(): DurableAgentAssignment[] {
    this.init()
    const dir = join(this.root, "assignments")
    const out: DurableAgentAssignment[] = []
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue
      try {
        out.push(JSON.parse(readFileSync(join(dir, file), "utf-8")) as DurableAgentAssignment)
      } catch {
        // skip corrupt
      }
    }
    return out.sort((a, b) => a.assignmentId.localeCompare(b.assignmentId))
  }
}
