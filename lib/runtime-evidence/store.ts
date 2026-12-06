import { createHash } from "node:crypto"
import { join } from "node:path"
import { canonicalStringify } from "@/lib/authority/canonical"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { validateRuntimeEvidenceFacet } from "./receipt"
import type { RuntimeEvidenceFacet } from "./types"

export function runtimeEvidenceFacetStorePath(root: string, executionId: string): string {
  const key = createHash("sha256").update(executionId, "utf8").digest("hex")
  return join(root, "runtime-evidence-facets", key + ".json")
}

/** Durable append-only Runtime Evidence Facet store. */
export class RuntimeEvidenceFacetStore {
  constructor(private readonly root: string) {}

  async list(executionId: string): Promise<RuntimeEvidenceFacet[]> {
    const value = await readJsonFile<unknown>(runtimeEvidenceFacetStorePath(this.root, executionId))
    if (value === null) return []
    if (!Array.isArray(value)) throw new DurableStoreError("runtime evidence facet store corrupt", "store-corrupt")
    try {
      return value.map(validateRuntimeEvidenceFacet)
    } catch (error) {
      throw new DurableStoreError(
        "runtime evidence facet validation failed: " + String((error as Error).message),
        "store-corrupt",
      )
    }
  }

  async append(facet: RuntimeEvidenceFacet): Promise<void> {
    let validated: RuntimeEvidenceFacet
    try {
      validated = validateRuntimeEvidenceFacet(facet)
    } catch (error) {
      throw new DurableStoreError(
        "runtime evidence facet rejected at capture: " + String((error as Error).message),
        "store-corrupt",
      )
    }

    const existing = await this.list(validated.executionId)
    const duplicate = existing.find((item) => item.facetId === validated.facetId)
    if (duplicate) {
      if (canonicalStringify(duplicate) !== canonicalStringify(validated)) {
        throw new DurableStoreError("runtime evidence facet immutable conflict", "store-corrupt")
      }
      return
    }
    await atomicWriteJson(runtimeEvidenceFacetStorePath(this.root, validated.executionId), [...existing, validated])
  }
}
