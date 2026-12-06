import { promises as fs } from "node:fs"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { HARNESS_CALLBACK_DURABLE_LIMITS } from "@/lib/harness/callback/durable/types"

export class DurableStoreError extends Error {
  constructor(message: string, readonly code = "durable-store-error") {
    super(message)
    this.name = "DurableStoreError"
  }
}

/**
 * 原子写 JSON:temp 文件 + rename。crash 不会留下半份状态。
 * Windows rename 语义:同卷 rename 原子替换已有文件。
 */
export async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const serialized = JSON.stringify(data, null, 2)
  if (serialized.length > HARNESS_CALLBACK_DURABLE_LIMITS.maxFileBytes) {
    throw new DurableStoreError("durable record 超出单文件大小上限", "store-limit")
  }
  await fs.mkdir(dirname(filePath), { recursive: true })
  const tempPath = join(dirname(filePath), "." + filePath.split(/[\\/]/).pop() + "." + randomUUID() + ".tmp")
  try {
    await fs.writeFile(tempPath, serialized, { encoding: "utf8", flag: "wx" })
    await fs.rename(tempPath, filePath)
  } finally {
    await fs.unlink(tempPath).catch(() => undefined)
  }
}

/** 读 JSON;ENOENT 返回 null;损坏抛 DurableStoreError(fail-closed)。 */
export async function readJsonFile<T>(filePath: string): Promise<T | null> {
  let raw: Buffer
  try {
    raw = await fs.readFile(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new DurableStoreError("durable state 读取失败: " + String((error as Error).message), "store-io")
  }
  if (raw.byteLength > HARNESS_CALLBACK_DURABLE_LIMITS.maxFileBytes) {
    throw new DurableStoreError("durable state 文件超限", "store-corrupt")
  }
  try {
    return JSON.parse(raw.toString("utf8")) as T
  } catch {
    throw new DurableStoreError("durable state 损坏(非法 JSON)", "store-corrupt")
  }
}

/** 目录是否已存在且非空。 */
export async function dirExistsNonEmpty(dir: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(dir)
    return entries.length > 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw new DurableStoreError("durable 目录读取失败", "store-io")
  }
}