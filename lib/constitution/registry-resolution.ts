/**
 * DCOS-CONSTITUTION-REGISTRY-WIRING-1
 * Read-only resolution of the single Constitution eligible for a new
 * execution. Callers cannot select a version, profile, digest, or evidence.
 */
import type { ConstitutionRegistryStore } from "./registry"

export type ActiveConstitutionResolution = {
  constitutionVersion: string
  constitutionDigest: string
  invariantProfile: string[]
  registryEvidenceRef: string
}

export type ActiveConstitutionResolutionErrorCode =
  | "NO_ACTIVE_CONSTITUTION"
  | "MULTIPLE_ACTIVE_CONSTITUTIONS"
  | "REGISTRY_EVIDENCE_UNAVAILABLE"

export class ActiveConstitutionResolutionError extends Error {
  constructor(
    readonly code: ActiveConstitutionResolutionErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "ActiveConstitutionResolutionError"
  }
}

/** Resolve exactly one ACTIVE Constitution without mutating Registry state. */
export async function resolveActiveConstitution(
  store: ConstitutionRegistryStore,
): Promise<ActiveConstitutionResolution> {
  const records = await store.list()
  const active = records.filter((record) => record.status === "ACTIVE")
  if (active.length === 0) {
    throw new ActiveConstitutionResolutionError(
      "NO_ACTIVE_CONSTITUTION",
      "Registry 不存在 ACTIVE Constitution;execution creation fail closed",
    )
  }
  if (active.length > 1) {
    throw new ActiveConstitutionResolutionError(
      "MULTIPLE_ACTIVE_CONSTITUTIONS",
      "Registry 存在多个 ACTIVE Constitution;无法确定唯一治理来源",
    )
  }

  const allowed = await store.checkBindingAllowed(active[0].version)
  if (!allowed.ok) {
    throw new ActiveConstitutionResolutionError(
      "NO_ACTIVE_CONSTITUTION",
      "Registry ACTIVE Constitution 在 binding admission 复核时失效",
    )
  }
  const registryEvidenceRef = await store.resolveActiveEvidenceRef(allowed.record.version)
  if (!registryEvidenceRef) {
    throw new ActiveConstitutionResolutionError(
      "REGISTRY_EVIDENCE_UNAVAILABLE",
      "ACTIVE Constitution 缺少可验证 Registry evidence",
    )
  }
  return {
    constitutionVersion: allowed.record.version,
    constitutionDigest: allowed.record.digest,
    invariantProfile: [...allowed.record.invariantProfile],
    registryEvidenceRef,
  }
}
