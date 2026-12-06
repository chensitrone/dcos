/**
 * DCOS-CONSTITUTION-REGISTRY-1
 * Constitution Registry: register / duplicate conflict / digest tamper /
 * supersede / binding admission rule / old-execution lineage survival.
 */
import { mkdtemp, readdir, rm, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { ConstitutionRegistryEvidenceStore } from "@/lib/constitution/registry-evidence"
import { ConstitutionRegistryStore, constitutionRegistryDigestFor } from "@/lib/constitution/registry"
import { ConstitutionBindingEvidenceStore } from "@/lib/constitution/binding-evidence"
import { bindConstitutionToExecution } from "@/lib/constitution/execution-binding"
import { resolveDispatchConstitutionChain } from "@/lib/constitution/dispatch-binding"

const NOW = () => new Date("2026-08-22T04:00:00.000Z")
const PROFILE = ["CI-01", "CI-02", "CI-08", "CI-10"]

async function makeStore() {
  const root = await mkdtemp(join(tmpdir(), "constitution-registry-"))
  const evidence = new ConstitutionRegistryEvidenceStore(join(root, "registry-evidence"))
  const registry = new ConstitutionRegistryStore(join(root, "registry"), evidence)
  return { root, registry, evidence }
}

function digestOf(version: string, profile: string[] = PROFILE): string {
  return constitutionRegistryDigestFor({ constitutionVersion: version, invariantProfile: profile })
}

describe("constitution registry", () => {
  it("1. register v1 → ACTIVE record + deterministic digest + append-only evidence", async () => {
    const { root, registry, evidence } = await makeStore()
    try {
      const res = await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.replay).toBe(false)
      expect(res.record.status).toBe("ACTIVE")
      expect(res.record.digest).toBe(digestOf("v1"))
      expect(res.record.invariantProfile).toEqual(PROFILE)
      expect(res.evidence?.nodeType).toBe("constitution_registry")
      expect(res.evidence?.finalTruthAuthority).toBe(false)
      expect(res.evidence?.transition).toEqual({ to: "ACTIVE" })
      expect(res.evidence?.digest).toBe(digestOf("v1"))
      expect(res.evidence?.previousVersion).toBeUndefined()

      const loaded = await registry.get("v1")
      expect(loaded).toEqual(res.record)
      expect(await readdir(join(root, "registry", "records"))).toHaveLength(1)
      expect(await readdir(join(root, "registry", "status"))).toHaveLength(1)
      expect(await readdir(join(root, "registry-evidence", "evidence"))).toHaveLength(1)
      const evLoaded = await evidence.load(res.evidence!.evidenceId)
      expect(evLoaded?.constitutionVersion).toBe("v1")
      expect(evLoaded?.actor).toBe("system")
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("2. duplicate version: different content → conflict; identical content → replay (no new evidence)", async () => {
    const { root, registry } = await makeStore()
    try {
      const first = await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
      expect(first.ok).toBe(true)
      const conflict = await registry.register({ version: "v1", invariantProfile: ["CI-01"], actor: "system", now: NOW() })
      expect(conflict.ok).toBe(false)
      if (!conflict.ok) expect(conflict.code).toBe("VERSION_CONFLICT")

      const replay = await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
      expect(replay.ok).toBe(true)
      if (replay.ok) expect(replay.replay).toBe(true)
      expect(await readdir(join(root, "registry-evidence", "evidence"))).toHaveLength(1)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("3. digest tamper detection: register-time mismatch + persisted record/evidence tamper → fail closed", async () => {
    const { root, registry, evidence } = await makeStore()
    try {
      const wrong = await registry.register({ version: "v9", invariantProfile: PROFILE, digest: "f".repeat(64), actor: "system", now: NOW() })
      expect(wrong.ok).toBe(false)
      if (!wrong.ok) expect(wrong.code).toBe("DIGEST_MISMATCH")

      const res = await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
      expect(res.ok).toBe(true)
      if (!res.ok) return

      // tamper persisted record (profile) → read fails closed
      const recordFile = join(root, "registry", "records", "v1.json")
      const rawRecord = JSON.parse(await readFile(recordFile, "utf8")) as Record<string, unknown>
      rawRecord.invariantProfile = ["CI-99"]
      await writeFile(recordFile, JSON.stringify(rawRecord), "utf8")
      await expect(registry.get("v1")).rejects.toThrow(/tamper/)
      await expect(registry.list()).rejects.toThrow(/tamper/)

      // restore, then tamper evidence (actor) → evidence load fails closed
      rawRecord.invariantProfile = PROFILE
      await writeFile(recordFile, JSON.stringify(rawRecord), "utf8")
      const evFile = join(root, "registry-evidence", "evidence", res.evidence!.evidenceId + ".json")
      const rawEv = JSON.parse(await readFile(evFile, "utf8")) as Record<string, unknown>
      rawEv.actor = "attacker"
      rawEv.previousVersion = "v0"
      await writeFile(evFile, JSON.stringify(rawEv), "utf8")
      await expect(evidence.load(res.evidence!.evidenceId)).rejects.toThrow(/tamper/)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("4. supersede v1 → v2: successor ACTIVE + supersedes ref; predecessor SUPERSEDED; both evidenced", async () => {
    const { root, registry } = await makeStore()
    try {
      await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
      const sup = await registry.supersede({ supersededVersion: "v1", successorVersion: "v2", invariantProfile: PROFILE, actor: "system", now: NOW() })
      expect(sup.ok).toBe(true)
      if (!sup.ok) return
      expect(sup.predecessor.status).toBe("SUPERSEDED")
      expect(sup.predecessor.digest).toBe(digestOf("v1"))
      expect(sup.successor.status).toBe("ACTIVE")
      expect(sup.successor.supersedes).toBe("v1")
      expect(sup.successor.digest).toBe(digestOf("v2"))
      expect(sup.evidence).toHaveLength(2)
      expect(sup.evidence.map((e) => e.transition)).toEqual(
        expect.arrayContaining([{ to: "ACTIVE" }, { from: "ACTIVE", to: "SUPERSEDED" }]),
      )
      // spec Evidence.previousVersion: successor activation records the replaced version
      const activeEv = sup.evidence.find((e) => e.transition.to === "ACTIVE")
      expect(activeEv?.previousVersion).toBe("v1")
      const supersededEv = sup.evidence.find((e) => e.transition.to === "SUPERSEDED")
      expect(supersededEv?.previousVersion).toBeUndefined()
      expect(await readdir(join(root, "registry-evidence", "evidence"))).toHaveLength(3)

      const v1 = await registry.get("v1")
      expect(v1?.status).toBe("SUPERSEDED")
      expect(v1?.digest).toBe(digestOf("v1"))
      // registry lookup returns immutable record: supersede 不改写 v1 的不可变内容
      expect(v1?.invariantProfile).toEqual(PROFILE)
      expect(v1?.createdAt).toBe("2026-08-22T04:00:00.000Z")
      const v2 = await registry.get("v2")
      expect(v2?.status).toBe("ACTIVE")
      expect(v2?.supersedes).toBe("v1")

      // superseding an already-superseded version fails closed
      const again = await registry.supersede({ supersededVersion: "v1", successorVersion: "v3", invariantProfile: PROFILE, actor: "system", now: NOW() })
      expect(again.ok).toBe(false)
      if (!again.ok) expect(again.code).toBe("SUPERSEDED_TARGET_CONFLICT")
      // duplicate successor fails closed
      const dup = await registry.supersede({ supersededVersion: "v2", successorVersion: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
      expect(dup.ok).toBe(false)
      if (!dup.ok) expect(dup.code).toBe("VERSION_CONFLICT")
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("5. new execution cannot use superseded/revoked/deprecated constitution; ACTIVE allowed", async () => {
    const { root, registry } = await makeStore()
    try {
      await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
      await registry.supersede({ supersededVersion: "v1", successorVersion: "v2", invariantProfile: PROFILE, actor: "system", now: NOW() })

      const old = await registry.checkBindingAllowed("v1")
      expect(old.ok).toBe(false)
      if (!old.ok) {
        expect(old.reason).toBe("not_active")
        expect(old.status).toBe("SUPERSEDED")
      }
      const current = await registry.checkBindingAllowed("v2")
      expect(current.ok).toBe(true)

      // revoke → terminal: no new bindings
      const rev = await registry.revoke({ version: "v2", actor: "system", now: NOW() })
      expect(rev.ok).toBe(true)
      const revoked = await registry.checkBindingAllowed("v2")
      expect(revoked.ok).toBe(false)
      if (!revoked.ok) expect(revoked.status).toBe("REVOKED")

      // deprecated directly-registered version is not usable for new bindings
      const dep = await registry.register({ version: "v3", invariantProfile: PROFILE, status: "DEPRECATED", actor: "system", now: NOW() })
      expect(dep.ok).toBe(true)
      const deprecated = await registry.checkBindingAllowed("v3")
      expect(deprecated.ok).toBe(false)
      if (!deprecated.ok) expect(deprecated.status).toBe("DEPRECATED")

      // missing version
      const missing = await registry.checkBindingAllowed("v99")
      expect(missing.ok).toBe(false)
      if (!missing.ok) expect(missing.reason).toBe("not_found")
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it("6. old execution lineage remains valid after supersede (binding evidence + dispatch chain + registry lineage)", async () => {
    const { root, registry } = await makeStore()
    try {
      const execEvidence = new ConstitutionBindingEvidenceStore(join(root, "exec-bindings"))
      await registry.register({ version: "v1", invariantProfile: PROFILE, actor: "system", now: NOW() })
      const bound = await bindConstitutionToExecution({
        executionId: "exec-1",
        grantId: "grant-1",
        actor: "system",
        constitutionVersion: "v1",
        invariantProfile: PROFILE,
        store: execEvidence,
        now: NOW(),
      })
      expect(bound.ok).toBe(true)
      if (!bound.ok) return

      // v1 superseded later — old execution binding must keep working
      await registry.supersede({ supersededVersion: "v1", successorVersion: "v2", invariantProfile: PROFILE, actor: "system", now: NOW() })

      const loaded = await execEvidence.load(bound.evidence.evidenceId)
      expect(loaded?.constitutionVersion).toBe("v1")
      expect(loaded?.constitutionDigest).toBe(digestOf("v1"))

      const chain = await resolveDispatchConstitutionChain({
        dispatchId: "d-1",
        constitutionBindingRef: bound.evidence.evidenceId,
        executionBindingEvidence: execEvidence,
      })
      expect(chain.ok).toBe(true)
      if (chain.ok) {
        expect(chain.chain.constitutionVersion).toBe("v1")
        expect(chain.chain.constitutionDigest).toBe(digestOf("v1"))
      }

      const lineageV1 = await registry.resolveLineage("v1")
      expect(lineageV1.ok).toBe(true)
      if (lineageV1.ok) {
        expect(lineageV1.lineage).toHaveLength(1)
        expect(lineageV1.lineage[0].status).toBe("SUPERSEDED")
      }
      const lineageV2 = await registry.resolveLineage("v2")
      expect(lineageV2.ok).toBe(true)
      if (lineageV2.ok) {
        expect(lineageV2.lineage.map((r) => r.version)).toEqual(["v2", "v1"])
      }

      // cross-validation: registry digest == execution binding digest
      expect((await registry.get("v1"))?.digest).toBe(bound.binding.constitutionDigest)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
