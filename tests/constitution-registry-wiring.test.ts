import { readFileSync } from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { POST } from "@/app/api/executions/route"
import { ConstitutionBindingEvidenceStore } from "@/lib/constitution/binding-evidence"
import { ConstitutionViolationEvidenceStore } from "@/lib/constitution/evidence"
import { bindConstitutionToExecution } from "@/lib/constitution/execution-binding"
import { ConstitutionRegistryEvidenceStore } from "@/lib/constitution/registry-evidence"
import { ConstitutionRegistryStore } from "@/lib/constitution/registry"
import {
  resolveActiveConstitution,
  type ActiveConstitutionResolution,
} from "@/lib/constitution/registry-resolution"

const NOW = () => new Date("2026-08-23T04:00:00.000Z")
const PROFILE = ["CI-01", "CI-08", "CI-17"]
const roots: string[] = []
const ORIGINAL_API_KEY = process.env.DCOS_API_KEY
const ORIGINAL_PROJECT_ROOT = process.env.DCOS_PROJECT_ROOT

async function makeStores() {
  const root = await mkdtemp(join(tmpdir(), "constitution-registry-wiring-"))
  roots.push(root)
  const registryEvidence = new ConstitutionRegistryEvidenceStore(join(root, "data", "constitution_registry_evidence"))
  const registry = new ConstitutionRegistryStore(join(root, "data", "constitution_registry"), registryEvidence)
  const bindings = new ConstitutionBindingEvidenceStore(join(root, "data", "constitution_bindings"))
  return { root, registry, registryEvidence, bindings }
}

async function bindResolved(
  resolution: ActiveConstitutionResolution,
  executionId: string,
  store: ConstitutionBindingEvidenceStore,
) {
  return bindConstitutionToExecution({
    executionId,
    grantId: "grant-1",
    actor: "dcos-control-plane:execution-creation",
    constitutionVersion: resolution.constitutionVersion,
    constitutionDigest: resolution.constitutionDigest,
    invariantProfile: resolution.invariantProfile,
    registryEvidenceRef: resolution.registryEvidenceRef,
    store,
    now: NOW(),
  })
}

function executionRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://localhost/api/executions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-dcos-api-key": "test-key" },
    body: JSON.stringify({ taskId: "DCOS-T-1", instruction: "read only", grantId: "grant-1", ...body }),
  })
}

afterEach(async () => {
  process.env.DCOS_API_KEY = ORIGINAL_API_KEY
  if (ORIGINAL_PROJECT_ROOT === undefined) delete process.env.DCOS_PROJECT_ROOT
  else process.env.DCOS_PROJECT_ROOT = ORIGINAL_PROJECT_ROOT
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("DCOS-CONSTITUTION-REGISTRY-WIRING-1", () => {
  it("Test 1: v1 ACTIVE -> new execution binding uses v1 and its Registry evidence", async () => {
    const { registry, registryEvidence, bindings } = await makeStores()
    const registered = await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
    expect(registered.ok).toBe(true)
    const before = await registry.list()

    const resolved = await resolveActiveConstitution(registry)
    const bound = await bindResolved(resolved, "execution-A", bindings)

    expect(bound.ok).toBe(true)
    if (!bound.ok || !registered.ok) return
    expect(bound.binding).toMatchObject({
      constitutionVersion: "v1",
      constitutionDigest: registered.record.digest,
      invariantProfile: PROFILE,
      registryEvidenceRef: registered.evidence?.evidenceId,
    })
    expect((await registryEvidence.load(resolved.registryEvidenceRef))?.finalTruthAuthority).toBe(false)
    expect(await registry.list()).toEqual(before)
  })

  it("Test 2: v1 SUPERSEDED + v2 ACTIVE -> new execution binding uses v2", async () => {
    const { registry, bindings } = await makeStores()
    await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
    const upgraded = await registry.supersede({
      supersededVersion: "v1",
      successorVersion: "v2",
      invariantProfile: [...PROFILE, "CI-02"],
      actor: "system",
      now: new Date("2026-08-23T05:00:00.000Z"),
    })
    expect(upgraded.ok).toBe(true)

    const resolved = await resolveActiveConstitution(registry)
    const bound = await bindResolved(resolved, "execution-B", bindings)

    expect(bound.ok).toBe(true)
    if (!bound.ok) return
    expect(bound.binding.constitutionVersion).toBe("v2")
    expect(bound.binding.invariantProfile).toEqual([...PROFILE, "CI-02"])
    expect(bound.binding.registryEvidenceRef).toBe(resolved.registryEvidenceRef)
  })

  it("Test 3: caller spoof v1 while v2 ACTIVE -> route DENY CONSTITUTION_BINDING_CONFLICT", async () => {
    const { root, registry } = await makeStores()
    await registry.register({ version: "v2", invariantProfile: PROFILE, actor: "system", now: NOW() })
    process.env.DCOS_API_KEY = "test-key"
    process.env.DCOS_PROJECT_ROOT = root

    const response = await POST(executionRequest({ constitutionVersion: "v1" }))
    const payload = await response.json() as { code?: string }

    expect(response.status).toBe(403)
    expect(payload.code).toBe("CONSTITUTION_BINDING_CONFLICT")
    const violationFiles = await readdir(join(root, "data", "constitution_violations", "constitution-violations"))
    expect(violationFiles).toHaveLength(1)
    const evidenceId = violationFiles[0].replace(/\.json$/, "")
    const violation = await new ConstitutionViolationEvidenceStore(join(root, "data", "constitution_violations")).load(evidenceId)
    expect(violation).toMatchObject({ invariantId: "CI-17", finalTruthAuthority: false })
    expect(violation?.reason).toContain("CONSTITUTION_BINDING_CONFLICT")
    expect(await readdir(join(root, "data", "constitution_bindings", "constitution-bindings")).catch(() => [])).toEqual([])
    expect(await readdir(join(root, "data", "agent_assignments")).catch(() => [])).toEqual([])
    expect(await readdir(join(root, "data", "provider_operations")).catch(() => [])).toEqual([])
    expect(await readdir(join(root, "data", "execution_dispatch")).catch(() => [])).toEqual([])
  })

  it("CI-17 rejects a caller invariantProfile that differs from the ACTIVE Registry", async () => {
    const { root, registry } = await makeStores()
    await registry.register({ version: "v2", invariantProfile: PROFILE, actor: "system", now: NOW() })
    process.env.DCOS_API_KEY = "test-key"
    process.env.DCOS_PROJECT_ROOT = root

    const response = await POST(executionRequest({ constitutionVersion: "v2", invariantProfile: ["CI-01"] }))
    const payload = await response.json() as { code?: string }

    expect(response.status).toBe(403)
    expect(payload.code).toBe("CONSTITUTION_BINDING_CONFLICT")
    expect(await readdir(join(root, "data", "provider_operations")).catch(() => [])).toEqual([])
    expect(await readdir(join(root, "data", "execution_dispatch")).catch(() => [])).toEqual([])
  })

  it("Test 4: no ACTIVE Constitution -> route DENY NO_ACTIVE_CONSTITUTION", async () => {
    const { root, registry } = await makeStores()
    await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
    await registry.revoke({ version: "v1", actor: "system", now: new Date("2026-08-23T05:00:00.000Z") })
    process.env.DCOS_API_KEY = "test-key"
    process.env.DCOS_PROJECT_ROOT = root

    await expect(resolveActiveConstitution(registry)).rejects.toMatchObject({
      code: "NO_ACTIVE_CONSTITUTION",
    })
    const response = await POST(executionRequest({}))
    const payload = await response.json() as { code?: string }

    expect(response.status).toBe(403)
    expect(payload.code).toBe("NO_ACTIVE_CONSTITUTION")
    const violationFiles = await readdir(join(root, "data", "constitution_violations", "constitution-violations"))
    expect(violationFiles).toHaveLength(1)
    const violation = await new ConstitutionViolationEvidenceStore(join(root, "data", "constitution_violations"))
      .load(violationFiles[0].replace(/\.json$/, ""))
    expect(violation).toMatchObject({ invariantId: "CI-17", finalTruthAuthority: false })
    expect(violation?.reason).toContain("NO_ACTIVE_CONSTITUTION")
    expect(await readdir(join(root, "data", "constitution_bindings", "constitution-bindings")).catch(() => [])).toEqual([])
    expect(await readdir(join(root, "data", "agent_assignments")).catch(() => [])).toEqual([])
    expect(await readdir(join(root, "data", "provider_operations")).catch(() => [])).toEqual([])
    expect(await readdir(join(root, "data", "execution_dispatch")).catch(() => [])).toEqual([])
  })

  it("Test 5: execution-A stays bound to v1 after Registry upgrades to v2", async () => {
    const { registry, registryEvidence, bindings } = await makeStores()
    await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
    const v1 = await resolveActiveConstitution(registry)
    const executionA = await bindResolved(v1, "execution-A", bindings)
    expect(executionA.ok).toBe(true)
    if (!executionA.ok) return

    await registry.supersede({
      supersededVersion: "v1",
      successorVersion: "v2",
      invariantProfile: [...PROFILE, "CI-02"],
      actor: "system",
      now: new Date("2026-08-23T05:00:00.000Z"),
    })
    const v2 = await resolveActiveConstitution(registry)
    const executionB = await bindResolved(v2, "execution-B", bindings)
    expect(executionB.ok).toBe(true)

    const historical = await bindings.load(executionA.evidence.evidenceId)
    expect(historical).toMatchObject({
      executionId: "execution-A",
      constitutionVersion: "v1",
      constitutionDigest: v1.constitutionDigest,
      registryEvidenceRef: v1.registryEvidenceRef,
    })
    expect((await registryEvidence.load(v1.registryEvidenceRef))?.constitutionVersion).toBe("v1")
    if (executionB.ok) expect(executionB.binding.constitutionVersion).toBe("v2")
  })

  it("source order is Registry resolve -> Constitution bind -> execution-owned records", () => {
    const source = readFileSync(join(process.cwd(), "app", "api", "executions", "route.ts"), "utf8")
    const resolveAt = source.indexOf("activeConstitution = await resolveActiveConstitution")
    const bindAt = source.indexOf("const constitutionBinding = await bindConstitutionToExecution")
    const assignmentAt = source.indexOf("const agentAssignment = sealAssignment")
    expect(resolveAt).toBeGreaterThanOrEqual(0)
    expect(bindAt).toBeGreaterThan(resolveAt)
    expect(assignmentAt).toBeGreaterThan(bindAt)
  })
})
