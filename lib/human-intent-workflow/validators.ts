import { computeCanonicalProposalDigestV1 } from "./canonical"
import { assertHumanIntentWorkflowClassificationCoverageV1 } from "./classification"
import type {
  HumanDecisionRequirementV1,
  HumanIntentContextSnapshotV1,
  HumanIntentDraftV1,
  WorkflowDependencyV1,
  WorkflowProposalV1,
  WorkflowStepV1,
} from "./types"

const PROPOSAL_KEYS = [
  "schemaVersion",
  "proposalId",
  "proposalVersion",
  "intentRef",
  "supersedesProposalRef",
  "createdAt",
  "summary",
  "expectedHumanOutcome",
  "steps",
  "dependencies",
  "assumptions",
  "unresolvedQuestions",
  "targetRefs",
  "observedContextRef",
  "observedTargetStateRefs",
  "observedAt",
  "requiredHumanDecisions",
  "unreleasedCapabilities",
  "blockedReasons",
  "proposalDigest",
  "authorityEffect",
  "taskMutationAuthority",
  "executionAuthority",
  "finalTruthAuthority",
] as const

const STEP_KEYS = [
  "stepId",
  "ordinal",
  "title",
  "purpose",
  "stepClass",
  "expectedOutput",
  "targetRefs",
  "sideEffectClass",
  "environmentClass",
  "credentialClass",
  "reversibilityClass",
  "existingDcosOwner",
  "requiredExistingAuthorityRefs",
  "requiredHumanDecision",
  "requiredReview",
  "requiredCurrentnessChecks",
  "blockedReason",
  "unreleasedCapability",
  "addedBy",
] as const

const INTENT_KEYS = [
  "schemaVersion",
  "intentId",
  "sourceRef",
  "sourceKind",
  "sourceActorRef",
  "capturedAt",
  "humanGoal",
  "requestedOutcome",
  "requestedGovernanceVerb",
  "explicitActions",
  "explicitConstraints",
  "explicitExclusions",
  "referencedProjectRefs",
  "referencedTaskRefs",
  "referencedTicketRefs",
  "referencedProposalRefs",
  "derivedAssumptions",
  "ambiguities",
  "inferredDependencies",
  "prohibitedOrUnreleasedNeeds",
  "effectExpectation",
  "environmentExpectation",
  "credentialExpectation",
  "destructiveExpectation",
  "observedContextRef",
  "observedAt",
  "authorityEffect",
  "finalTruthAuthority",
] as const

const CONTEXT_KEYS = [
  "schemaVersion",
  "snapshotRef",
  "observedAt",
  "targetRefs",
  "targetStateRefs",
  "authorityRefs",
  "reviewRefs",
  "evidenceRefs",
  "facts",
] as const

const STEP_CLASSES = new Set([
  "information",
  "read_only_observation",
  "prepare_artifact",
  "propose_governed_work",
  "submit_governed_work",
  "request_existing_execution",
  "wait_for_review",
  "wait_for_reconciliation",
  "human_decision",
])

const SIDE_EFFECT_CLASSES = new Set([
  "none",
  "local_read",
  "local_write",
  "repository_write",
  "board_or_control_plane_write",
  "credential_bearing",
  "network_read",
  "network_write",
  "provider_action",
  "production_write",
  "scheduler_mutation",
  "destructive_or_irreversible",
  "unknown",
])

const ENVIRONMENT_CLASSES = new Set(["local", "test", "staging", "production", "unknown"])
const CREDENTIAL_CLASSES = new Set(["none", "required", "unknown"])
const REVERSIBILITY_CLASSES = new Set([
  "reversible",
  "partially_reversible",
  "irreversible",
  "unknown",
])
const SOURCE_KINDS = new Set(["chat", "command", "task_surface", "review_surface", "other"])
const GOVERNANCE_VERBS = new Set([
  "inspect",
  "propose",
  "submit",
  "continue",
  "approve",
  "release",
  "execute",
  "finalize",
  "cancel",
  "unknown",
])
const EFFECT_EXPECTATIONS = new Set([
  "information_only",
  "read_only",
  "governed_mutation_requested",
  "unknown",
])
const ENVIRONMENT_EXPECTATIONS = new Set([
  "local",
  "test",
  "staging",
  "production",
  "unspecified",
])
const CREDENTIAL_EXPECTATIONS = new Set(["none", "may_be_required", "explicitly_requested"])

const RAW_SECRET_PATTERN =
  /(?:\bsk-[A-Za-z0-9_-]{12,}\b|\bghp_[A-Za-z0-9]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\bAKIA[A-Z0-9]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_-]?key|token|password|secret|credential)\s*[:=]\s*\S+)/i
const BARE_DIGEST_PATTERN = /^(?:sha256:)?[0-9a-f]{64}$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
}

function assertExactKeys(record: Record<string, unknown>, keys: readonly string[], label: string): void {
  const actual = Object.keys(record).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} contains unknown, missing, or unclassified fields`)
  }
}

function assertText(value: unknown, label: string, allowEmpty = false): asserts value is string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`)
  if (!allowEmpty && value.length === 0) throw new Error(`${label} must not be empty`)
  if (value !== value.normalize("NFC").replace(/\r\n?/g, "\n")) {
    throw new Error(`${label} must already be NFC/LF normalized`)
  }
  if (RAW_SECRET_PATTERN.test(value)) throw new Error(`${label} contains secret-like material`)
}

function assertSafeRef(value: unknown, label: string, rejectBareDigest = false): asserts value is string {
  assertText(value, label)
  if (value !== value.trim() || /\s/.test(value)) throw new Error(`${label} must be an opaque canonical ref`)
  if (rejectBareDigest && BARE_DIGEST_PATTERN.test(value)) {
    throw new Error(`${label} must not be a stable raw-text/secret-derived digest ref`)
  }
}

function assertTimestamp(value: unknown, label: string): asserts value is string {
  assertText(value, label)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new Error(`${label} must be an explicit ISO-8601 timestamp`)
  }
  if (Number.isNaN(Date.parse(value))) throw new Error(`${label} must be a valid timestamp`)
}

function assertInteger(value: unknown, label: string, min = 0): asserts value is number {
  if (!Number.isInteger(value) || (value as number) < min) {
    throw new Error(`${label} must be an integer >= ${min}`)
  }
}

function assertEnum(value: unknown, allowed: ReadonlySet<string>, label: string): asserts value is string {
  if (typeof value !== "string" || !allowed.has(value)) throw new Error(`${label} is not allowlisted`)
}

function assertStringArray(
  value: unknown,
  label: string,
  options: { unique?: boolean; refs?: boolean; rejectBareDigest?: boolean } = {},
): asserts value is string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  for (let index = 0; index < value.length; index += 1) {
    if (options.refs) assertSafeRef(value[index], `${label}[${index}]`, options.rejectBareDigest)
    else assertText(value[index], `${label}[${index}]`)
  }
  if (options.unique && new Set(value).size !== value.length) {
    throw new Error(`${label} must not contain duplicates`)
  }
}

function validateDecision(value: unknown, label: string): asserts value is HumanDecisionRequirementV1 {
  assertRecord(value, label)
  assertExactKeys(value, ["decisionKind", "actionScope", "targetRefs"], label)
  assertText(value.decisionKind, `${label}.decisionKind`)
  assertText(value.actionScope, `${label}.actionScope`)
  assertStringArray(value.targetRefs, `${label}.targetRefs`, { unique: true, refs: true })
}

function validateDependency(value: unknown, label: string): asserts value is WorkflowDependencyV1 {
  assertRecord(value, label)
  assertExactKeys(value, ["fromStepId", "toStepId", "dependencyKind", "dependencyOrder"], label)
  assertSafeRef(value.fromStepId, `${label}.fromStepId`)
  assertSafeRef(value.toStepId, `${label}.toStepId`)
  if (value.fromStepId === value.toStepId) throw new Error(`${label} cannot self-depend`)
  assertText(value.dependencyKind, `${label}.dependencyKind`)
  if (value.dependencyOrder !== null) assertInteger(value.dependencyOrder, `${label}.dependencyOrder`, 0)
}

function validateStep(value: unknown, index: number): asserts value is WorkflowStepV1 {
  const label = `WorkflowStepV1[${index}]`
  assertRecord(value, label)
  assertExactKeys(value, STEP_KEYS, label)
  assertSafeRef(value.stepId, `${label}.stepId`)
  assertInteger(value.ordinal, `${label}.ordinal`, 1)
  assertText(value.title, `${label}.title`, true)
  assertText(value.purpose, `${label}.purpose`)
  assertEnum(value.stepClass, STEP_CLASSES, `${label}.stepClass`)
  assertText(value.expectedOutput, `${label}.expectedOutput`)
  assertStringArray(value.targetRefs, `${label}.targetRefs`, { unique: true, refs: true })
  assertEnum(value.sideEffectClass, SIDE_EFFECT_CLASSES, `${label}.sideEffectClass`)
  assertEnum(value.environmentClass, ENVIRONMENT_CLASSES, `${label}.environmentClass`)
  assertEnum(value.credentialClass, CREDENTIAL_CLASSES, `${label}.credentialClass`)
  assertEnum(value.reversibilityClass, REVERSIBILITY_CLASSES, `${label}.reversibilityClass`)
  assertSafeRef(value.existingDcosOwner, `${label}.existingDcosOwner`)
  assertStringArray(value.requiredExistingAuthorityRefs, `${label}.requiredExistingAuthorityRefs`, {
    unique: true,
    refs: true,
  })
  if (value.requiredHumanDecision !== "none") {
    validateDecision(value.requiredHumanDecision, `${label}.requiredHumanDecision`)
  }
  if (value.requiredReview !== "none") assertSafeRef(value.requiredReview, `${label}.requiredReview`)
  assertStringArray(value.requiredCurrentnessChecks, `${label}.requiredCurrentnessChecks`, {
    unique: true,
    refs: true,
  })
  if (value.blockedReason !== null) assertText(value.blockedReason, `${label}.blockedReason`)
  if (value.unreleasedCapability !== null) {
    assertSafeRef(value.unreleasedCapability, `${label}.unreleasedCapability`)
  }
  if (value.addedBy !== "human_explicit" && value.addedBy !== "machine_derived") {
    throw new Error(`${label}.addedBy is not allowlisted`)
  }
}

function assertAcyclicDependencies(stepIds: readonly string[], dependencies: readonly WorkflowDependencyV1[]): void {
  const graph = new Map(stepIds.map((stepId) => [stepId, [] as string[]]))
  const seenEdges = new Set<string>()
  for (const dependency of dependencies) {
    if (!graph.has(dependency.fromStepId) || !graph.has(dependency.toStepId)) {
      throw new Error("WorkflowProposalV1.dependencies reference an unknown step")
    }
    const edgeKey = `${dependency.fromStepId}\u0000${dependency.toStepId}\u0000${dependency.dependencyKind}\u0000${dependency.dependencyOrder ?? ""}`
    if (seenEdges.has(edgeKey)) throw new Error("WorkflowProposalV1.dependencies contain duplicates")
    seenEdges.add(edgeKey)
    graph.get(dependency.fromStepId)?.push(dependency.toStepId)
  }

  const visiting = new Set<string>()
  const visited = new Set<string>()
  function visit(stepId: string): void {
    if (visiting.has(stepId)) throw new Error("WorkflowProposalV1.dependencies contain a cycle")
    if (visited.has(stepId)) return
    visiting.add(stepId)
    for (const target of graph.get(stepId) ?? []) visit(target)
    visiting.delete(stepId)
    visited.add(stepId)
  }
  for (const stepId of stepIds) visit(stepId)
}

export function validateHumanIntentDraftV1(value: unknown): HumanIntentDraftV1 {
  assertRecord(value, "HumanIntentDraftV1")
  assertExactKeys(value, INTENT_KEYS, "HumanIntentDraftV1")
  if (value.schemaVersion !== 1) throw new Error("HumanIntentDraftV1.schemaVersion must be 1")
  assertSafeRef(value.intentId, "HumanIntentDraftV1.intentId")
  assertSafeRef(value.sourceRef, "HumanIntentDraftV1.sourceRef", true)
  assertEnum(value.sourceKind, SOURCE_KINDS, "HumanIntentDraftV1.sourceKind")
  if (value.sourceActorRef !== null) assertSafeRef(value.sourceActorRef, "HumanIntentDraftV1.sourceActorRef")
  assertTimestamp(value.capturedAt, "HumanIntentDraftV1.capturedAt")
  assertText(value.humanGoal, "HumanIntentDraftV1.humanGoal")
  assertText(value.requestedOutcome, "HumanIntentDraftV1.requestedOutcome")
  assertEnum(value.requestedGovernanceVerb, GOVERNANCE_VERBS, "HumanIntentDraftV1.requestedGovernanceVerb")
  assertStringArray(value.explicitActions, "HumanIntentDraftV1.explicitActions")
  assertStringArray(value.explicitConstraints, "HumanIntentDraftV1.explicitConstraints")
  assertStringArray(value.explicitExclusions, "HumanIntentDraftV1.explicitExclusions")
  assertStringArray(value.referencedProjectRefs, "HumanIntentDraftV1.referencedProjectRefs", { unique: true, refs: true })
  assertStringArray(value.referencedTaskRefs, "HumanIntentDraftV1.referencedTaskRefs", { unique: true, refs: true })
  assertStringArray(value.referencedTicketRefs, "HumanIntentDraftV1.referencedTicketRefs", { unique: true, refs: true })
  assertStringArray(value.referencedProposalRefs, "HumanIntentDraftV1.referencedProposalRefs", { unique: true, refs: true })
  assertStringArray(value.derivedAssumptions, "HumanIntentDraftV1.derivedAssumptions")
  assertStringArray(value.ambiguities, "HumanIntentDraftV1.ambiguities")
  assertStringArray(value.inferredDependencies, "HumanIntentDraftV1.inferredDependencies")
  assertStringArray(value.prohibitedOrUnreleasedNeeds, "HumanIntentDraftV1.prohibitedOrUnreleasedNeeds")
  assertEnum(value.effectExpectation, EFFECT_EXPECTATIONS, "HumanIntentDraftV1.effectExpectation")
  assertEnum(value.environmentExpectation, ENVIRONMENT_EXPECTATIONS, "HumanIntentDraftV1.environmentExpectation")
  assertEnum(value.credentialExpectation, CREDENTIAL_EXPECTATIONS, "HumanIntentDraftV1.credentialExpectation")
  if (typeof value.destructiveExpectation !== "boolean" && value.destructiveExpectation !== "unknown") {
    throw new Error("HumanIntentDraftV1.destructiveExpectation is invalid")
  }
  assertSafeRef(value.observedContextRef, "HumanIntentDraftV1.observedContextRef")
  assertTimestamp(value.observedAt, "HumanIntentDraftV1.observedAt")
  if (value.authorityEffect !== "none" || value.finalTruthAuthority !== false) {
    throw new Error("HumanIntentDraftV1 cannot carry authority")
  }
  return value as unknown as HumanIntentDraftV1
}

export function validateHumanIntentContextSnapshotV1(value: unknown): HumanIntentContextSnapshotV1 {
  assertRecord(value, "HumanIntentContextSnapshotV1")
  assertExactKeys(value, CONTEXT_KEYS, "HumanIntentContextSnapshotV1")
  if (value.schemaVersion !== 1) throw new Error("HumanIntentContextSnapshotV1.schemaVersion must be 1")
  assertSafeRef(value.snapshotRef, "HumanIntentContextSnapshotV1.snapshotRef", true)
  assertTimestamp(value.observedAt, "HumanIntentContextSnapshotV1.observedAt")
  assertStringArray(value.targetRefs, "HumanIntentContextSnapshotV1.targetRefs", { unique: true, refs: true })
  assertStringArray(value.targetStateRefs, "HumanIntentContextSnapshotV1.targetStateRefs", { unique: true, refs: true })
  assertStringArray(value.authorityRefs, "HumanIntentContextSnapshotV1.authorityRefs", { unique: true, refs: true })
  assertStringArray(value.reviewRefs, "HumanIntentContextSnapshotV1.reviewRefs", { unique: true, refs: true })
  assertStringArray(value.evidenceRefs, "HumanIntentContextSnapshotV1.evidenceRefs", { unique: true, refs: true })
  if (!Array.isArray(value.facts)) throw new Error("HumanIntentContextSnapshotV1.facts must be an array")
  for (let index = 0; index < value.facts.length; index += 1) {
    const fact = value.facts[index]
    const label = `HumanIntentContextSnapshotV1.facts[${index}]`
    assertRecord(fact, label)
    assertExactKeys(fact, ["key", "value"], label)
    assertText(fact.key, `${label}.key`)
    if (
      fact.value !== null &&
      typeof fact.value !== "string" &&
      typeof fact.value !== "number" &&
      typeof fact.value !== "boolean"
    ) {
      throw new Error(`${label}.value is not a supported scalar`)
    }
    if (typeof fact.value === "string") assertText(fact.value, `${label}.value`, true)
  }
  return value as unknown as HumanIntentContextSnapshotV1
}

export function validateWorkflowProposalV1(value: unknown): WorkflowProposalV1 {
  assertHumanIntentWorkflowClassificationCoverageV1()
  assertRecord(value, "WorkflowProposalV1")
  assertExactKeys(value, PROPOSAL_KEYS, "WorkflowProposalV1")
  if (value.schemaVersion !== 1) throw new Error("WorkflowProposalV1.schemaVersion must be 1")
  assertSafeRef(value.proposalId, "WorkflowProposalV1.proposalId")
  assertInteger(value.proposalVersion, "WorkflowProposalV1.proposalVersion", 1)
  assertSafeRef(value.intentRef, "WorkflowProposalV1.intentRef", true)
  if (value.supersedesProposalRef !== null) {
    assertSafeRef(value.supersedesProposalRef, "WorkflowProposalV1.supersedesProposalRef")
  }
  assertTimestamp(value.createdAt, "WorkflowProposalV1.createdAt")
  assertText(value.summary, "WorkflowProposalV1.summary", true)
  assertText(value.expectedHumanOutcome, "WorkflowProposalV1.expectedHumanOutcome")

  if (!Array.isArray(value.steps) || value.steps.length === 0) {
    throw new Error("WorkflowProposalV1.steps must be a non-empty array")
  }
  value.steps.forEach((step, index) => validateStep(step, index))
  const stepIds = value.steps.map((step) => (step as WorkflowStepV1).stepId)
  if (new Set(stepIds).size !== stepIds.length) throw new Error("WorkflowProposalV1.steps contain duplicate stepId")
  const ordinals = value.steps.map((step) => (step as WorkflowStepV1).ordinal).sort((a, b) => a - b)
  if (ordinals.some((ordinal, index) => ordinal !== index + 1)) {
    throw new Error("WorkflowProposalV1.steps ordinals must be unique and contiguous from 1")
  }

  if (!Array.isArray(value.dependencies)) throw new Error("WorkflowProposalV1.dependencies must be an array")
  value.dependencies.forEach((dependency, index) => validateDependency(dependency, `WorkflowProposalV1.dependencies[${index}]`))
  assertAcyclicDependencies(stepIds, value.dependencies as unknown as WorkflowDependencyV1[])

  assertStringArray(value.assumptions, "WorkflowProposalV1.assumptions")
  assertStringArray(value.unresolvedQuestions, "WorkflowProposalV1.unresolvedQuestions")
  assertStringArray(value.targetRefs, "WorkflowProposalV1.targetRefs", { unique: true, refs: true })
  assertSafeRef(value.observedContextRef, "WorkflowProposalV1.observedContextRef")
  assertStringArray(value.observedTargetStateRefs, "WorkflowProposalV1.observedTargetStateRefs", {
    unique: true,
    refs: true,
  })
  assertTimestamp(value.observedAt, "WorkflowProposalV1.observedAt")
  if (!Array.isArray(value.requiredHumanDecisions)) {
    throw new Error("WorkflowProposalV1.requiredHumanDecisions must be an array")
  }
  value.requiredHumanDecisions.forEach((decision, index) =>
    validateDecision(decision, `WorkflowProposalV1.requiredHumanDecisions[${index}]`),
  )
  assertStringArray(value.unreleasedCapabilities, "WorkflowProposalV1.unreleasedCapabilities", {
    unique: true,
    refs: true,
  })
  assertStringArray(value.blockedReasons, "WorkflowProposalV1.blockedReasons", { unique: true })
  if (typeof value.proposalDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.proposalDigest)) {
    throw new Error("WorkflowProposalV1.proposalDigest must be lowercase SHA-256 hex")
  }
  if (
    value.authorityEffect !== "none" ||
    value.taskMutationAuthority !== false ||
    value.executionAuthority !== false ||
    value.finalTruthAuthority !== false
  ) {
    throw new Error("WorkflowProposalV1 cannot carry authority")
  }

  const proposal = value as unknown as WorkflowProposalV1
  const recomputed = computeCanonicalProposalDigestV1(proposal)
  if (proposal.proposalDigest !== recomputed) {
    throw new Error("WorkflowProposalV1.proposalDigest does not match canonical proposal semantics")
  }
  return proposal
}
