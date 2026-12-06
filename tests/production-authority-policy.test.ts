import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createExternalActionAdmissionService } from "@/lib/external-bridge/action-admission-runtime"
import type { TrustedExternalActionPolicy } from "@/lib/external-bridge/action-admission-types"
import {
  createProductionExternalActionAuthorityArtifact,
  productionExternalActionAuthorityEvidenceRef,
  productionExternalActionDecisionScope,
  productionExternalActionPolicyEvidenceRef,
} from "@/lib/external-bridge/production-authority"
import {
  createProductionExternalActionPolicyResolver,
  ProductionExternalActionAuthorityArtifactStore,
} from "@/lib/external-bridge/production-authority-runtime"
import { OperationalDecisionLedgerStore } from "@/lib/decision-ledger/store"

const NOW = new Date("2026-08-25T02:00:00.000Z")
const roots = new Set<string>()

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.clear()
})

function expectedDecisionId(idempotencyKey: string): string {
  return `odl-${createHash("sha256").update(idempotencyKey, "utf8").digest("hex").slice(0, 24)}`
}

function policy(overrides: Partial<TrustedExternalActionPolicy> = {}): TrustedExternalActionPolicy {
  return {
    version: 1,
    policyRef: "policy:p5:fanbox:TASK-1",
    state: "approved",
    approvedBy: "human",
    source: "trusted_policy_resolver",
    ticketId: "P5-PRODUCTION-AUTHORITY-POLICY-1",
    actorId: "fanbox-feedback-api",
    bridgeId: "fanbox-feedback-api",
    effect: "local_json_mutation",
    resourceRef: "data/tasks.json#TASK-1",
    approvedAt: "2026-08-25T01:30:00.000Z",
    expiresAt: "2026-08-25T03:30:00.000Z",
    provenanceRefs: ["P5-PRODUCTION-AUTHORITY-POLICY-1", "human-policy:test"],
    ...overrides,
  }
}

async function approvedFixture(overrides: Partial<TrustedExternalActionPolicy> = {}) {
  const root = mkdtempSync(join(tmpdir(), "dcos-p5-production-authority-"))
  roots.add(root)
  const ledger = new OperationalDecisionLedgerStore(join(root, "decision-ledger"))
  const artifactStore = new ProductionExternalActionAuthorityArtifactStore(join(root, "authority"))
  mkdirSync(artifactStore.getRoot(), { recursive: true })
  const selectedPolicy = policy(overrides)
  const idempotencyKey = `approve-${selectedPolicy.policyRef.replace(/[^A-Za-z0-9._:@/-]/g, "-")}`
  const approvalDecisionId = expectedDecisionId(idempotencyKey)
  const artifact = createProductionExternalActionAuthorityArtifact({
    authorityRef: `authority:${selectedPolicy.policyRef}`,
    approvalDecisionId,
    policy: selectedPolicy,
    provenanceRefs: ["P5-PRODUCTION-AUTHORITY-POLICY-1", "authority-artifact:test"],
  })
  const evidenceRefs = [
    productionExternalActionPolicyEvidenceRef(artifact.policyDigest),
    productionExternalActionAuthorityEvidenceRef(artifact.authorityDigest),
    "P5-PRODUCTION-AUTHORITY-POLICY-1",
  ]
  const approval = await ledger.append({
    decisionType: "operational_policy",
    actorRole: "human",
    actorId: "human-governor",
    ticketId: selectedPolicy.ticketId,
    evidenceRefs,
    decision: "APPROVED",
    scope: productionExternalActionDecisionScope(selectedPolicy.policyRef),
    effectiveAt: selectedPolicy.approvedAt,
    idempotencyKey,
  })
  expect(approval.record.decisionId).toBe(approvalDecisionId)
  writeFileSync(artifactStore.artifactPath(selectedPolicy.policyRef), JSON.stringify(artifact, null, 2), "utf8")
  return {
    root,
    ledger,
    artifactStore,
    artifact,
    evidenceRefs,
    approval: approval.record,
    resolver: createProductionExternalActionPolicyResolver({ artifactStore, decisionStore: ledger }),
  }
}

function admissionRequest(selectedPolicy: TrustedExternalActionPolicy) {
  return {
    requestId: "req-p5-1",
    ticketId: selectedPolicy.ticketId,
    actorId: selectedPolicy.actorId,
    bridgeId: selectedPolicy.bridgeId,
    effect: selectedPolicy.effect,
    resourceRef: selectedPolicy.resourceRef,
    approvedPolicyRef: selectedPolicy.policyRef,
  }
}

describe("P5 production external-action authority", () => {
  it("resolves an exact Human-approved digest-bound artifact and grants no broader authority", async () => {
    const fixture = await approvedFixture()
    const resolved = await fixture.resolver.resolvePolicy(fixture.artifact.policy.policyRef)
    expect(resolved).toEqual(fixture.artifact.policy)

    const decision = await createExternalActionAdmissionService({
      policyResolver: fixture.resolver,
      now: () => NOW,
    }).admit(admissionRequest(fixture.artifact.policy))

    expect(decision.allowed).toBe(true)
    if (decision.allowed) {
      expect(decision.policyDigest).toBe(fixture.artifact.policyDigest)
      expect(decision.authority).toEqual({
        canPerformRequestedEffect: true,
        canCreateExecution: false,
        canChangeBoardStatus: false,
        canFinalize: false,
        canInvokeProvider: false,
        canRunReviewer: false,
        canMutateScheduler: false,
        finalTruthAuthority: false,
      })
    }
    expect(fixture.artifact.authority.canActivateCanary).toBe(false)
  })

  it("returns no policy when no authority artifact exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "dcos-p5-production-authority-empty-"))
    roots.add(root)
    const resolver = createProductionExternalActionPolicyResolver({
      artifactStore: new ProductionExternalActionAuthorityArtifactStore(join(root, "missing-authority")),
      decisionStore: new OperationalDecisionLedgerStore(join(root, "decision-ledger")),
    })
    await expect(resolver.resolvePolicy("policy:p5:missing")).resolves.toBeNull()
  })

  it("fails closed on artifact tampering and authority escalation", async () => {
    const fixture = await approvedFixture()
    const path = fixture.artifactStore.artifactPath(fixture.artifact.policy.policyRef)
    const tampered = JSON.parse(readFileSync(path, "utf8")) as {
      policy: { resourceRef: string }
    }
    tampered.policy.resourceRef = "data/tasks.json#OTHER"
    writeFileSync(path, JSON.stringify(tampered, null, 2), "utf8")
    await expect(fixture.resolver.resolvePolicy(fixture.artifact.policy.policyRef)).rejects.toThrow(/digest-mismatch/)

    writeFileSync(path, JSON.stringify(fixture.artifact, null, 2), "utf8")
    const escalated = JSON.parse(readFileSync(path, "utf8")) as {
      authority: { canActivateCanary: boolean }
    }
    escalated.authority.canActivateCanary = true
    writeFileSync(path, JSON.stringify(escalated, null, 2), "utf8")
    await expect(fixture.resolver.resolvePolicy(fixture.artifact.policy.policyRef)).rejects.toThrow(/authority-escalation/)
  })

  it("fails closed when the approval ledger binding does not match the artifact", async () => {
    const root = mkdtempSync(join(tmpdir(), "dcos-p5-production-authority-mismatch-"))
    roots.add(root)
    const ledger = new OperationalDecisionLedgerStore(join(root, "decision-ledger"))
    const artifactStore = new ProductionExternalActionAuthorityArtifactStore(join(root, "authority"))
    mkdirSync(artifactStore.getRoot(), { recursive: true })
    const selectedPolicy = policy({ policyRef: "policy:p5:mismatch" })
    const key = "approval-mismatch"
    const artifact = createProductionExternalActionAuthorityArtifact({
      authorityRef: "authority:p5:mismatch",
      approvalDecisionId: expectedDecisionId(key),
      policy: selectedPolicy,
      provenanceRefs: ["P5-PRODUCTION-AUTHORITY-POLICY-1"],
    })
    await ledger.append({
      decisionType: "operational_policy",
      actorRole: "reviewer",
      actorId: "reviewer-only",
      ticketId: selectedPolicy.ticketId,
      evidenceRefs: [
        productionExternalActionPolicyEvidenceRef(artifact.policyDigest),
        productionExternalActionAuthorityEvidenceRef(artifact.authorityDigest),
      ],
      decision: "APPROVED",
      scope: productionExternalActionDecisionScope(selectedPolicy.policyRef),
      effectiveAt: selectedPolicy.approvedAt,
      idempotencyKey: key,
    })
    writeFileSync(artifactStore.artifactPath(selectedPolicy.policyRef), JSON.stringify(artifact, null, 2), "utf8")
    const resolver = createProductionExternalActionPolicyResolver({ artifactStore, decisionStore: ledger })
    await expect(resolver.resolvePolicy(selectedPolicy.policyRef)).rejects.toThrow(/approval-mismatch/)
  })

  it("turns a later exact Human revocation into a revoked policy and admission denial", async () => {
    const fixture = await approvedFixture({ policyRef: "policy:p5:revoke" })
    await fixture.ledger.append({
      decisionType: "operational_policy",
      actorRole: "human",
      actorId: "human-governor",
      ticketId: fixture.artifact.policy.ticketId,
      evidenceRefs: fixture.evidenceRefs,
      decision: "REVOKED",
      scope: productionExternalActionDecisionScope(fixture.artifact.policy.policyRef),
      effectiveAt: "2026-08-25T02:10:00.000Z",
      supersedes: fixture.approval.decisionId,
      idempotencyKey: "revoke-policy-p5",
    })
    const resolved = await fixture.resolver.resolvePolicy(fixture.artifact.policy.policyRef)
    expect(resolved?.state).toBe("revoked")
    const decision = await createExternalActionAdmissionService({ policyResolver: fixture.resolver, now: () => NOW })
      .admit(admissionRequest(fixture.artifact.policy))
    expect(decision).toMatchObject({ allowed: false, code: "POLICY_NOT_APPROVED" })
  })

  it("fails closed on a newer same-scope Human decision until the artifact is explicitly rebound", async () => {
    const fixture = await approvedFixture({ policyRef: "policy:p5:stale" })
    await fixture.ledger.append({
      decisionType: "operational_policy",
      actorRole: "human",
      actorId: "human-governor",
      ticketId: fixture.artifact.policy.ticketId,
      evidenceRefs: fixture.evidenceRefs,
      decision: "APPROVED",
      scope: productionExternalActionDecisionScope(fixture.artifact.policy.policyRef),
      effectiveAt: "2026-08-25T02:10:00.000Z",
      supersedes: fixture.approval.decisionId,
      idempotencyKey: "reapprove-policy-p5",
    })
    await expect(fixture.resolver.resolvePolicy(fixture.artifact.policy.policyRef)).rejects.toThrow(/stale-or-superseded/)
  })

  it("keeps expiry enforced by the existing admission layer", async () => {
    const fixture = await approvedFixture({
      policyRef: "policy:p5:expired",
      approvedAt: "2026-08-25T00:30:00.000Z",
      expiresAt: "2026-08-25T01:59:59.000Z",
    })
    const decision = await createExternalActionAdmissionService({ policyResolver: fixture.resolver, now: () => NOW })
      .admit(admissionRequest(fixture.artifact.policy))
    expect(decision).toMatchObject({ allowed: false, code: "POLICY_EXPIRED" })
  })
})
