import { createHash, randomBytes } from "node:crypto"
import { promises as fs } from "node:fs"
import { join } from "node:path"
import { atomicWriteJson, DurableStoreError, readJsonFile } from "@/lib/harness/callback/durable/atomic-write"
import { loadOrInitManifest } from "@/lib/harness/callback/durable/manifest"
import { validateCallbackRecordStrict, validateExecutionContextStrict } from "@/lib/harness/callback/durable/schema"
import {
  HARNESS_CALLBACK_DURABLE_LIMITS,
  type DurableCallbackExecutionContext,
  type DurableCallbackRecord,
  type DurableStoreLoadResult,
} from "@/lib/harness/callback/durable/types"
import type {
  HarnessCallbackExecutionRecord,
  HarnessCallbackIdempotencyStore,
  HarnessCallbackSecretStore,
  HarnessCallbackVerificationContext,
} from "@/lib/harness/callback/types"

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function executionFile(root: string, executionId: string): string {
  return join(root, "executions", sha256(executionId) + ".json")
}

function callbackFile(root: string, executionId: string, idempotencyKey: string): string {
  return join(root, "callbacks", sha256(executionId), sha256(idempotencyKey) + ".json")
}

/**
 * File-based durable callback store:execution verification context + idempotency 记录。
 * - 原子写(temp + rename);路径用 SHA-256 派生,防路径逃逸;
 * - 二阶段 claim(claimed)→ finalize(applied);
 * - 加载 fail-closed:manifest 版本/损坏/缺失均拒绝,不静默降级空内存 store;
 * - 单节点 / single-active-process only。
 */
export class DurableHarnessCallbackStore implements HarnessCallbackSecretStore, HarnessCallbackIdempotencyStore {
  private readonly executionsDir: string
  private readonly callbacksDir: string
  private loaded = false
  private loadSummary: DurableStoreLoadResult | null = null

  constructor(private readonly root: string) {
    this.executionsDir = join(root, "executions")
    this.callbacksDir = join(root, "callbacks")
  }

  get rootPath(): string {
    return this.root
  }

  async initialize(): Promise<DurableStoreLoadResult> {
    await loadOrInitManifest(this.root)
    const summary = await this.recover()
    this.loaded = true
    this.loadSummary = summary
    return summary
  }

  private assertLoaded(): void {
    if (!this.loaded) throw new DurableStoreError("durable store 未初始化", "store-not-ready")
  }

  // ---- HarnessCallbackSecretStore ----

  async issue(executionId: string, options?: { dcosTaskId?: string; projectId?: string; runtimeProvider?: string }): Promise<HarnessCallbackExecutionRecord> {
    this.assertLoaded()
    const existing = await this.lookup(executionId)
    if (existing) return existing
    if (this.loadSummary) {
      const execCount = this.loadSummary.executions.length + 1
      if (execCount > HARNESS_CALLBACK_DURABLE_LIMITS.maxExecutions) {
        throw new DurableStoreError("execution 数量超出 durable store 上限", "store-limit")
      }
    }
    const context: DurableCallbackExecutionContext = {
      version: 1,
      executionId,
      dcosTaskId: options?.dcosTaskId ?? "TASK-" + executionId,
      projectId: options?.projectId ?? "digital-court-os",
      runtimeProvider: options?.runtimeProvider ?? "deepseek-harness",
      callbackSecret: randomBytes(32).toString("hex"),
      issuedAt: new Date().toISOString(),
      state: "active",
    }
    await atomicWriteJson(executionFile(this.root, executionId), context)
    return {
      executionId,
      dcosTaskId: context.dcosTaskId,
      projectId: context.projectId,
      runtimeProvider: context.runtimeProvider,
      secret: context.callbackSecret,
      createdAt: context.issuedAt,
      state: context.state,
    }
  }

  async lookup(executionId: string): Promise<HarnessCallbackExecutionRecord | null> {
    this.assertLoaded()
    const context = await readJsonFile<DurableCallbackExecutionContext>(executionFile(this.root, executionId))
    if (!context) return null
    this.validateExecutionContext(context)
    return {
      executionId: context.executionId,
      dcosTaskId: context.dcosTaskId,
      projectId: context.projectId,
      runtimeProvider: context.runtimeProvider,
      secret: context.callbackSecret,
      createdAt: context.issuedAt,
      state: context.state,
    }
  }

  async getVerificationContext(executionId: string): Promise<HarnessCallbackVerificationContext | null> {
    const record = await this.lookup(executionId)
    if (!record) return null
    return {
      executionId: record.executionId,
      secret: record.secret,
      runtimeProvider: record.runtimeProvider,
      dcosTaskId: record.dcosTaskId,
      projectId: record.projectId,
      createdAt: record.createdAt,
    }
  }

  async retire(executionId: string): Promise<void> {
    this.assertLoaded()
    const filePath = executionFile(this.root, executionId)
    const context = await readJsonFile<DurableCallbackExecutionContext>(filePath)
    if (!context) return
    context.state = "retired"
    await atomicWriteJson(filePath, context)
  }

  // ---- HarnessCallbackIdempotencyStore ----

  async get(executionId: string, idempotencyKey: string): Promise<string | null> {
    this.assertLoaded()
    const record = await readJsonFile<DurableCallbackRecord>(callbackFile(this.root, executionId, idempotencyKey))
    if (!record) return null
    this.validateCallbackRecord(record)
    return record.semanticDigest
  }

  async claim(executionId: string, idempotencyKey: string, semanticDigest: string): Promise<boolean> {
    this.assertLoaded()
    const filePath = callbackFile(this.root, executionId, idempotencyKey)
    const existing = await readJsonFile<DurableCallbackRecord>(filePath)
    if (existing) return false
    const record: DurableCallbackRecord = {
      version: 1,
      executionId,
      idempotencyKey,
      callbackId: "unknown",
      semanticDigest,
      resultStatus: "succeeded",
      governanceEffect: "review_pending",
      state: "claimed",
      acceptedAt: new Date().toISOString(),
    }
    await atomicWriteJson(filePath, record)
    return true
  }

  /** 二阶段 finalize:claim 后由 processor 补全 callbackId/resultStatus/governanceEffect 并置 applied。 */
  async finalize(executionId: string, idempotencyKey: string, meta: {
    callbackId: string
    resultStatus: DurableCallbackRecord["resultStatus"]
    governanceEffect: DurableCallbackRecord["governanceEffect"]
    acceptedAt: string
  }): Promise<void> {
    this.assertLoaded()
    const filePath = callbackFile(this.root, executionId, idempotencyKey)
    const record = await readJsonFile<DurableCallbackRecord>(filePath)
    if (!record) return
    record.callbackId = meta.callbackId
    record.resultStatus = meta.resultStatus
    record.governanceEffect = meta.governanceEffect
    record.acceptedAt = meta.acceptedAt
    record.state = "applied"
    record.finalizedAt = new Date().toISOString()
    await atomicWriteJson(filePath, record)
  }

  // ---- 校验 ----

  private validateExecutionContext(context: DurableCallbackExecutionContext): void {
    // 严格 allowlist:任何未知字段 fail-closed(见 durable/schema.ts)
    validateExecutionContextStrict(context)
  }

  private validateCallbackRecord(record: DurableCallbackRecord): void {
    // 严格 allowlist:任何未知字段 fail-closed(见 durable/schema.ts)
    validateCallbackRecordStrict(record)
  }

  // ---- 恢复 ----

  private async recover(): Promise<DurableStoreLoadResult> {
    const executions: DurableCallbackExecutionContext[] = []
    const callbacks: DurableCallbackRecord[] = []
    const recoveredFinalized: string[] = []
    const orphaned: Array<{ executionId: string; callbackCount: number }> = []

    let execFiles: string[] = []
    try {
      execFiles = await fs.readdir(this.executionsDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    const execIds = new Set<string>()
    for (const name of execFiles) {
      if (!name.endsWith(".json")) continue
      const context = await readJsonFile<DurableCallbackExecutionContext>(join(this.executionsDir, name))
      if (!context) continue
      this.validateExecutionContext(context)
      executions.push(context)
      execIds.add(context.executionId)
    }

    let execDirs: string[] = []
    try {
      execDirs = await fs.readdir(this.callbacksDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    for (const dirName of execDirs) {
      if (!dirName.endsWith(".json")) {
        const dirPath = join(this.callbacksDir, dirName)
        const files = await fs.readdir(dirPath).catch(() => [] as string[])
        const callbackRecords: DurableCallbackRecord[] = []
        for (const fileName of files) {
          if (!fileName.endsWith(".json")) continue
          const record = await readJsonFile<DurableCallbackRecord>(join(dirPath, fileName))
          if (!record) continue
          this.validateCallbackRecord(record)
          callbackRecords.push(record)
          callbacks.push(record)
        }
        const execIdForDir = callbackRecords[0]?.executionId
        if (execIdForDir && !execIds.has(execIdForDir)) {
          orphaned.push({ executionId: execIdForDir, callbackCount: callbackRecords.length })
        }
      }
    }

    // 恢复:claimed 记录补 finalize(不重放 effect;只补状态) 
    for (const record of callbacks) {
      if (record.state === "claimed") {
        record.state = "applied"
        record.finalizedAt = new Date().toISOString()
        await atomicWriteJson(callbackFile(this.root, record.executionId, record.idempotencyKey), record)
        recoveredFinalized.push(record.executionId + "|" + record.idempotencyKey)
      }
    }

    return {
      executions,
      callbacks,
      recoveredFinalized: recoveredFinalized.length,
      orphaned,
    }
  }

  loadSummaryOf(): DurableStoreLoadResult | null {
    return this.loadSummary
  }
}