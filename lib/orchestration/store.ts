/**
 * Orchestration 本地持久 store(独立 namespace,不混用 callback durable 主账)。
 * 布局:
 *   records/<orchestrationKey>.json      DurableOrchestrationRecord(prepared/applied)
 *   attempts/<taskId>/<n>.json           TaskExecutionAttempt(不可变历史)
 *   tasks/<taskId>.json                  TaskExecutionOrchestration(指针/账本)
 *   audit/<taskId>.json                  OrchestrationAuditEvent[]
 * 全部 atomic write(temp+rename);读入严格 schema 校验,unknown version / corrupt → fail closed。
 */
import { join } from "node:path"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { validateAttemptStrict, validateAuditEventStrict, validateOrchestrationRecordStrict, validateTaskOrchestrationStrict } from "@/lib/orchestration/schema"
import type { DurableOrchestrationRecord, OrchestrationAuditEvent, TaskExecutionAttempt, TaskExecutionOrchestration } from "@/lib/orchestration/types"

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class OrchestrationStore {
  constructor(private readonly root: string) {}

  // ---- orchestration records ----
  async prepareOrchestration(record: DurableOrchestrationRecord): Promise<{ created: boolean }> {
    const existing = await this.loadOrchestrationRecord(record.orchestrationKey)
    if (existing) return { created: false }
    await atomicWriteJson(safeJoin(this.root, "records", record.orchestrationKey + ".json"), record)
    return { created: true }
  }

  async loadOrchestrationRecord(key: string): Promise<DurableOrchestrationRecord | null> {
    const value = await readJsonFile<unknown>(safeJoin(this.root, "records", key + ".json"))
    if (value === null) return null
    return validateOrchestrationRecordStrict(value)
  }

  async listOrchestrationRecords(): Promise<DurableOrchestrationRecord[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "records")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("orchestration records 目录读取失败", "store-io")
    }
    const records: DurableOrchestrationRecord[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const value = await readJsonFile<unknown>(safeJoin(dir, name))
      if (value !== null) records.push(validateOrchestrationRecordStrict(value))
    }
    return records
  }

  async markOrchestrationApplied(key: string, appliedAt: string): Promise<void> {
    const record = await this.loadOrchestrationRecord(key)
    if (!record) throw new DurableStoreError("orchestration record 不存在: " + key, "store-corrupt")
    await atomicWriteJson(safeJoin(this.root, "records", key + ".json"), { ...record, state: "applied", appliedAt })
  }

  // ---- attempts ----
  /**
   * 创建 attempt(幂等边界):attemptNumber 在 task 内唯一;executionId 全局唯一(不能跨 Task 复用)。
   * 失败返回原因,不抛错(调用方决定 fail-closed 路径)。
   */
  async createAttempt(attempt: TaskExecutionAttempt): Promise<{ created: true } | { created: false; reason: "duplicate_attempt" | "execution_in_use" }> {
    const existingByNumber = await this.getAttempt(attempt.taskId, attempt.attemptNumber)
    if (existingByNumber) return { created: false, reason: "duplicate_attempt" }
    if (await this.isExecutionIdUsed(attempt.executionId)) return { created: false, reason: "execution_in_use" }
    await atomicWriteJson(safeJoin(this.root, "attempts", attempt.taskId, String(attempt.attemptNumber) + ".json"), attempt)
    return { created: true }
  }

  /** 覆写 attempt(调用方负责不可变历史守卫;仍走严格 schema + atomic write)。 */
  async saveAttempt(attempt: TaskExecutionAttempt): Promise<void> {
    await atomicWriteJson(safeJoin(this.root, "attempts", attempt.taskId, String(attempt.attemptNumber) + ".json"), attempt)
  }

  async getAttempt(taskId: string, attemptNumber: number): Promise<TaskExecutionAttempt | null> {
    const value = await readJsonFile<unknown>(safeJoin(this.root, "attempts", taskId, String(attemptNumber) + ".json"))
    if (value === null) return null
    return validateAttemptStrict(value)
  }

  async listAttempts(taskId: string): Promise<TaskExecutionAttempt[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "attempts", taskId)
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("attempts 目录读取失败", "store-io")
    }
    const attempts: TaskExecutionAttempt[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const value = await readJsonFile<unknown>(safeJoin(dir, name))
      if (value !== null) attempts.push(validateAttemptStrict(value))
    }
    attempts.sort((a, b) => a.attemptNumber - b.attemptNumber)
    return attempts
  }

  /** 覆盖全部 task 的 attempts(executionId 全局唯一约束用)。 */
  async isExecutionIdUsed(executionId: string): Promise<boolean> {
    const { promises: fs } = await import("node:fs")
    const attemptsRoot = safeJoin(this.root, "attempts")
    let taskNames: string[]
    try {
      taskNames = await fs.readdir(attemptsRoot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
      throw new DurableStoreError("attempts 根目录读取失败", "store-io")
    }
    for (const taskName of taskNames) {
      const attempts = await this.listAttempts(taskName)
      if (attempts.some((a) => a.executionId === executionId)) return true
    }
    return false
  }

  async listTaskIds(): Promise<string[]> {
    const { promises: fs } = await import("node:fs")
    const dir = safeJoin(this.root, "attempts")
    try {
      return (await fs.readdir(dir)).filter((n) => !n.startsWith("."))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("attempts 根目录读取失败", "store-io")
    }
  }

  // ---- task orchestration ledger ----
  async loadTaskOrchestration(taskId: string): Promise<TaskExecutionOrchestration | null> {
    const value = await readJsonFile<unknown>(safeJoin(this.root, "tasks", taskId + ".json"))
    if (value === null) return null
    return validateTaskOrchestrationStrict(value)
  }

  async saveTaskOrchestration(value: TaskExecutionOrchestration): Promise<void> {
    await atomicWriteJson(safeJoin(this.root, "tasks", value.taskId + ".json"), value)
  }

  // ---- audit ----
  async nextAuditSeq(taskId: string): Promise<number> {
    const events = await this.loadAudit(taskId)
    return events.length + 1
  }

  async appendAudit(event: OrchestrationAuditEvent): Promise<void> {
    const filePath = safeJoin(this.root, "audit", event.taskId + ".json")
    const existing = await readJsonFile<unknown>(filePath)
    const events: OrchestrationAuditEvent[] = Array.isArray(existing) ? (existing as unknown[]).map((v) => validateAuditEventStrict(v)) : []
    events.push(event)
    await atomicWriteJson(filePath, events)
  }

  async loadAudit(taskId: string): Promise<OrchestrationAuditEvent[]> {
    const value = await readJsonFile<unknown>(safeJoin(this.root, "audit", taskId + ".json"))
    if (value === null) return []
    if (!Array.isArray(value)) throw new DurableStoreError("audit 文件损坏", "store-corrupt")
    return value.map((v) => validateAuditEventStrict(v))
  }
}
