import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { createFanBoxPostHandler } from "@/app/api/fanbox/post-handler"
import {
  createExternalActionAdmissionService,
  denyAllExternalActionPolicyResolver,
} from "@/lib/external-bridge/action-admission-runtime"
import type {
  ExternalActionAdmissionDecision,
  ExternalActionAdmissionService,
  ExternalActionPolicyResolver,
  TrustedExternalActionPolicy,
} from "@/lib/external-bridge/action-admission-types"

const NOW = new Date("2026-08-24T09:30:00.000Z")
const roots = new Set<string>()

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.clear()
})

function policy(overrides: Partial<TrustedExternalActionPolicy> = {}): TrustedExternalActionPolicy {
  return {
    version: 1,
    policyRef: "policy:p4:fanbox:1",
    state: "approved",
    approvedBy: "human",
    source: "trusted_policy_resolver",
    ticketId: "P4-ACTION-1",
    actorId: "fanbox-feedback-api",
    bridgeId: "fanbox-feedback-api",
    effect: "local_json_mutation",
    resourceRef: "data/tasks.json#TASK-1",
    approvedAt: "2026-08-24T09:00:00.000Z",
    expiresAt: "2026-08-24T10:00:00.000Z",
    provenanceRefs: ["P4-EXTERNAL-ACTION-ADMISSION-1", "human-approval:test"],
    ...overrides,
  }
}

function resolver(value: TrustedExternalActionPolicy | null): ExternalActionPolicyResolver {
  return { resolvePolicy: vi.fn(async () => value) }
}

function fanboxRequest(extraHeaders: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/fanbox", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-dcos-api-key": "test-key",
      ...extraHeaders,
    },
    body: JSON.stringify({ taskId: "TASK-1", executionLog: ["ok"] }),
  })
}

describe("P4 external action admission", () => {
  it("fails closed when no trusted policy exists even if the bridge technical gate is enabled", async () => {
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const service = createExternalActionAdmissionService({ policyResolver: denyAllExternalActionPolicyResolver, now: () => NOW })
    const decision = await service.admit({
      requestId: "req-1",
      ticketId: "P4-ACTION-1",
      actorId: "fanbox-feedback-api",
      bridgeId: "fanbox-feedback-api",
      effect: "local_json_mutation",
      resourceRef: "data/tasks.json#TASK-1",
      approvedPolicyRef: "policy:p4:fanbox:1",
    })
    expect(decision).toMatchObject({ allowed: false, code: "POLICY_NOT_FOUND" })
  })

  it("allows only an exact, unexpired Human-approved policy resolved by the trusted resolver", async () => {
    const service = createExternalActionAdmissionService({
      policyResolver: resolver(policy()),
      now: () => NOW,
    })
    const decision = await service.admit({
      requestId: "req-1",
      ticketId: "P4-ACTION-1",
      actorId: "fanbox-feedback-api",
      bridgeId: "fanbox-feedback-api",
      effect: "local_json_mutation",
      resourceRef: "data/tasks.json#TASK-1",
      approvedPolicyRef: "policy:p4:fanbox:1",
    })
    expect(decision.allowed).toBe(true)
    if (decision.allowed) {
      expect(decision.admissionRef).toMatch(/^P4-EAA-[a-f0-9]{64}$/)
      expect(decision.policyDigest).toMatch(/^[a-f0-9]{64}$/)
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
  })

  it("admits an exact SAU external-publish policy without granting broader DCOS authority", async () => {
    const sauPolicy = policy({
      policyRef: "policy:p4:sau:1",
      actorId: "dcos-operator",
      bridgeId: "sau-publish",
      effect: "external_publish",
      resourceRef: "publish://xiaohongshu/account/PUB-FINGERPRINT",
    })
    const decision = await createExternalActionAdmissionService({
      policyResolver: resolver(sauPolicy),
      now: () => NOW,
    }).admit({
      requestId: "req-sau-1",
      ticketId: "P4-ACTION-1",
      actorId: "dcos-operator",
      bridgeId: "sau-publish",
      effect: "external_publish",
      resourceRef: "publish://xiaohongshu/account/PUB-FINGERPRINT",
      approvedPolicyRef: "policy:p4:sau:1",
    })
    expect(decision.allowed).toBe(true)
    if (decision.allowed) {
      expect(decision.authority.canPerformRequestedEffect).toBe(true)
      expect(decision.authority.canCreateExecution).toBe(false)
      expect(decision.authority.canFinalize).toBe(false)
      expect(decision.authority.canInvokeProvider).toBe(false)
      expect(decision.authority.finalTruthAuthority).toBe(false)
    }
  })
  it("denies ticket/actor/resource binding drift", async () => {
    for (const candidate of [
      policy({ ticketId: "OTHER" }),
      policy({ actorId: "other-actor" }),
      policy({ resourceRef: "data/tasks.json#OTHER" }),
    ]) {
      const decision = await createExternalActionAdmissionService({
        policyResolver: resolver(candidate),
        now: () => NOW,
      }).admit({
        requestId: "req-1",
        ticketId: "P4-ACTION-1",
        actorId: "fanbox-feedback-api",
        bridgeId: "fanbox-feedback-api",
        effect: "local_json_mutation",
        resourceRef: "data/tasks.json#TASK-1",
        approvedPolicyRef: "policy:p4:fanbox:1",
      })
      expect(decision).toMatchObject({ allowed: false, code: "POLICY_BINDING_MISMATCH" })
    }
  })

  it("denies revoked and expired policies", async () => {
    const revoked = await createExternalActionAdmissionService({
      policyResolver: resolver(policy({ state: "revoked" })),
      now: () => NOW,
    }).admit({
      requestId: "req-1", ticketId: "P4-ACTION-1", actorId: "fanbox-feedback-api",
      bridgeId: "fanbox-feedback-api", effect: "local_json_mutation",
      resourceRef: "data/tasks.json#TASK-1", approvedPolicyRef: "policy:p4:fanbox:1",
    })
    expect(revoked).toMatchObject({ allowed: false, code: "POLICY_NOT_APPROVED" })

    const expired = await createExternalActionAdmissionService({
      policyResolver: resolver(policy({ expiresAt: "2026-08-24T09:29:59.000Z" })),
      now: () => NOW,
    }).admit({
      requestId: "req-2", ticketId: "P4-ACTION-1", actorId: "fanbox-feedback-api",
      bridgeId: "fanbox-feedback-api", effect: "local_json_mutation",
      resourceRef: "data/tasks.json#TASK-1", approvedPolicyRef: "policy:p4:fanbox:1",
    })
    expect(expired).toMatchObject({ allowed: false, code: "POLICY_EXPIRED" })
  })

  it("fails closed when trusted policy resolution throws", async () => {
    const service = createExternalActionAdmissionService({
      policyResolver: { resolvePolicy: vi.fn(async () => { throw new Error("offline") }) },
      now: () => NOW,
    })
    const decision = await service.admit({
      requestId: "req-1", ticketId: "P4-ACTION-1", actorId: "fanbox-feedback-api",
      bridgeId: "fanbox-feedback-api", effect: "local_json_mutation",
      resourceRef: "data/tasks.json#TASK-1", approvedPolicyRef: "policy:p4:fanbox:1",
    })
    expect(decision).toMatchObject({ allowed: false, code: "POLICY_RESOLUTION_FAILED" })
  })

  it("rejects non-side-effect Dashi contract before policy authority is considered", async () => {
    const service = createExternalActionAdmissionService({ policyResolver: resolver(policy()), now: () => NOW })
    const decision = await service.admit({
      requestId: "req-dashi", ticketId: "P4-ACTION-1", actorId: "fanbox-feedback-api",
      bridgeId: "dashi-status", effect: "local_json_mutation",
      resourceRef: "dashi://task/TASK-1", approvedPolicyRef: "policy:p4:fanbox:1",
    })
    expect(decision).toMatchObject({ allowed: false, code: "BRIDGE_NOT_SIDE_EFFECT_CAPABLE" })
  })
})

describe("FanBox JSON-write admission integration", () => {
  function makeTasksFile() {
    const root = mkdtempSync(join(tmpdir(), "dcos-p4-fanbox-admission-"))
    roots.add(root)
    const file = join(root, "tasks.json")
    writeFileSync(file, JSON.stringify([{ id: "TASK-1", executionLog: [] }], null, 2), "utf8")
    return file
  }

  it("keeps dry-run behavior without invoking admission when the technical write gate is off", async () => {
    vi.stubEnv("DCOS_API_KEY", "test-key")
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "false")
    const admission: ExternalActionAdmissionService = { admit: vi.fn() }
    const file = makeTasksFile()
    const before = readFileSync(file, "utf8")
    const response = await createFanBoxPostHandler({ admission, tasksPath: file })(fanboxRequest())
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ dryRun: true })
    expect(admission.admit).not.toHaveBeenCalled()
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  it("does not write when env gate is on but P4 admission denies", async () => {
    vi.stubEnv("DCOS_API_KEY", "test-key")
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const admission: ExternalActionAdmissionService = {
      admit: vi.fn(async (): Promise<ExternalActionAdmissionDecision> => ({ allowed: false, code: "POLICY_NOT_FOUND", detail: "no policy" })),
    }
    const file = makeTasksFile()
    const before = readFileSync(file, "utf8")
    const response = await createFanBoxPostHandler({ admission, tasksPath: file })(fanboxRequest({
      "x-dcos-p4-ticket-id": "P4-ACTION-1",
      "x-dcos-p4-policy-ref": "policy:p4:fanbox:1",
    }))
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ code: "external-action-admission-denied", reason: "POLICY_NOT_FOUND" })
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  it("writes only after an explicit allowed admission and returns its provenance ref", async () => {
    vi.stubEnv("DCOS_API_KEY", "test-key")
    vi.stubEnv("DCOS_ALLOW_JSON_WRITE", "true")
    const admissionRef = `P4-EAA-${"a".repeat(64)}`
    const admission: ExternalActionAdmissionService = {
      admit: vi.fn(async (): Promise<ExternalActionAdmissionDecision> => ({
        allowed: true,
        admissionRef,
        policyDigest: "b".repeat(64),
        policyRef: "policy:p4:fanbox:1",
        ticketId: "P4-ACTION-1",
        actorId: "fanbox-feedback-api",
        bridgeId: "fanbox-feedback-api",
        effect: "local_json_mutation",
        resourceRef: "data/tasks.json#TASK-1",
        authority: {
          canPerformRequestedEffect: true,
          canCreateExecution: false,
          canChangeBoardStatus: false,
          canFinalize: false,
          canInvokeProvider: false,
          canRunReviewer: false,
          canMutateScheduler: false,
          finalTruthAuthority: false,
        },
      })),
    }
    const file = makeTasksFile()
    const response = await createFanBoxPostHandler({ admission, tasksPath: file })(fanboxRequest({
      "x-dcos-p4-ticket-id": "P4-ACTION-1",
      "x-dcos-p4-policy-ref": "policy:p4:fanbox:1",
      "x-dcos-idempotency-key": "fanbox-request-1",
    }))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ success: true, externalActionAdmissionRef: admissionRef })
    expect(JSON.parse(readFileSync(file, "utf8"))[0].executionLog).toEqual(["ok"])
    expect(admission.admit).toHaveBeenCalledWith(expect.objectContaining({
      requestId: "fanbox-request-1",
      ticketId: "P4-ACTION-1",
      actorId: "fanbox-feedback-api",
      bridgeId: "fanbox-feedback-api",
      effect: "local_json_mutation",
      resourceRef: "data/tasks.json#TASK-1",
      approvedPolicyRef: "policy:p4:fanbox:1",
    }))
  })
})
