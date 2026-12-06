import "server-only"

import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

import type { ExternalActionPolicyResolver } from "@/lib/external-bridge/action-admission-types"
import {
  normalizeProductionExternalActionAuthorityArtifact,
  resolveProductionExternalActionAuthorityDecisionState,
} from "@/lib/external-bridge/production-authority"
import type { ProductionExternalActionAuthorityArtifact } from "@/lib/external-bridge/production-authority-types"
import { getOperationalDecisionLedgerStore } from "@/lib/decision-ledger/runtime"
import type { OperationalDecisionLedgerStore } from "@/lib/decision-ledger/store"

type Env = Record<string, string | undefined>

function runtimeRoot(env: Env): string {
  const explicit = env.DCOS_RUNTIME_DIR?.trim()
  if (explicit) return path.resolve(explicit)
  if (process.platform === "win32") {
    const local = env.LOCALAPPDATA?.trim() || path.join(homedir(), "AppData", "Local")
    return path.resolve(local, "digital-court-os")
  }
  const home = env.HOME?.trim() || homedir()
  return path.resolve(home, ".local", "state", "digital-court-os")
}

export function resolveProductionExternalActionAuthorityRoot(env: Env = process.env): string {
  const explicit = env.DCOS_PRODUCTION_AUTHORITY_DIR?.trim()
  return explicit ? path.resolve(explicit) : path.join(runtimeRoot(env), "production-external-action-authority")
}

export function productionExternalActionAuthorityArtifactFilename(policyRef: string): string {
  return `${createHash("sha256").update(policyRef, "utf8").digest("hex")}.json`
}

async function assertSafeDirectory(dir: string, allowMissing: boolean): Promise<boolean> {
  try {
    const stat = await fs.lstat(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("production-authority-unsafe-directory")
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && allowMissing) return false
    throw error
  }
}

async function readSafeArtifact(file: string): Promise<unknown> {
  const stat = await fs.lstat(file)
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("production-authority-unsafe-artifact")
  return JSON.parse(await fs.readFile(file, "utf8")) as unknown
}

export class ProductionExternalActionAuthorityArtifactStore {
  private readonly root: string

  constructor(root = resolveProductionExternalActionAuthorityRoot()) {
    this.root = path.resolve(root)
  }

  getRoot(): string {
    return this.root
  }

  artifactPath(policyRef: string): string {
    return path.join(this.root, productionExternalActionAuthorityArtifactFilename(policyRef))
  }

  async read(policyRef: string): Promise<ProductionExternalActionAuthorityArtifact | null> {
    const exists = await assertSafeDirectory(this.root, true)
    if (!exists) return null
    const file = this.artifactPath(policyRef)
    let value: unknown
    try {
      value = await readSafeArtifact(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
    const artifact = normalizeProductionExternalActionAuthorityArtifact(value)
    if (artifact.policy.policyRef !== policyRef) throw new Error("production-authority-policy-ref-mismatch")
    return artifact
  }
}

export function createProductionExternalActionPolicyResolver(options: {
  artifactStore?: ProductionExternalActionAuthorityArtifactStore
  decisionStore?: OperationalDecisionLedgerStore
} = {}): ExternalActionPolicyResolver {
  const artifactStore = options.artifactStore ?? new ProductionExternalActionAuthorityArtifactStore()
  const decisionStore = options.decisionStore ?? getOperationalDecisionLedgerStore()
  return {
    async resolvePolicy(policyRef) {
      const artifact = await artifactStore.read(policyRef)
      if (!artifact) return null
      const state = resolveProductionExternalActionAuthorityDecisionState(artifact, await decisionStore.list())
      if (state === "revoked") return { ...artifact.policy, state: "revoked" }
      return artifact.policy
    },
  }
}
