import { promises as fs } from "node:fs"
import { join } from "node:path"
import { DurableStoreError, dirExistsNonEmpty, readJsonFile } from "@/lib/harness/callback/durable/atomic-write"
import { HARNESS_CALLBACK_DURABLE_STORE_VERSION, type DurableCallbackStoreManifest } from "@/lib/harness/callback/durable/types"
import { validateManifestStrict } from "@/lib/harness/callback/durable/schema"

export const DURABLE_MANIFEST_FILE = "manifest.json"
export const DURABLE_INSTANCE_TYPE = "DCOS-HARNESS-DURABILITY-1"

/**
 * 加载或初始化 store manifest。
 * - 全新目录:初始化新 manifest。
 * - 已有非空目录但缺 manifest(或未知版本):fail-closed——
 *   不得静默当全新实例,否则已接受的 duplicate 会重新产生 effect。
 */
export async function loadOrInitManifest(root: string): Promise<DurableCallbackStoreManifest> {
  const manifestPath = join(root, DURABLE_MANIFEST_FILE)
  const existing = await readJsonFile<DurableCallbackStoreManifest>(manifestPath)
  if (existing) {
    // 严格 allowlist 校验:未知字段/未知版本 fail-closed
    const validated = validateManifestStrict(existing)
    if (validated.instanceType !== DURABLE_INSTANCE_TYPE) {
      throw new DurableStoreError("durable store 实例类型不匹配", "store-corrupt")
    }
    return validated
  }
  const nonEmpty = await dirExistsNonEmpty(root)
  if (nonEmpty) {
    throw new DurableStoreError("durable 目录非空但缺 manifest;疑似状态丢失或损坏,拒绝启动", "store-corrupt")
  }
  const fresh: DurableCallbackStoreManifest = {
    storeVersion: HARNESS_CALLBACK_DURABLE_STORE_VERSION,
    instanceType: DURABLE_INSTANCE_TYPE,
    createdAt: new Date().toISOString(),
  }
  await fs.mkdir(root, { recursive: true })
  await fs.writeFile(manifestPath, JSON.stringify(fresh, null, 2), "utf8")
  return fresh
}