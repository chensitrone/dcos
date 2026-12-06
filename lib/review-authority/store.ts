/**
 * ReviewVerdictStore:严格 allowlist schema + 原子写 + 独立 namespace。
 * verdict 是 durable 事实(restart 不丢);同一 verdictId 内容必须一致(幂等),不同内容拒绝覆盖。
 * unknown field / unknown version / corrupt → store-corrupt(fail closed)。
 */
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import { atomicWriteJson, readJsonFile, DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { REVIEW_VERDICT_STORE_VERSION, type ReviewVerdict } from "@/lib/review-authority/types"
import { isReviewDecision } from "@/lib/review-authority/policy"

const ALLOWED_VERDICT_KEYS = [
  "version", "verdictId", "ticketId", "executionId", "operationId", "reviewerId",
  "reviewerRuntimeId", "evidenceDigest", "decision", "reasoningDigest", "createdAt", "policyVersion",
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fail(label: string): never {
  throw new DurableStoreError("review-verdict store schema 校验失败: " + label, "store-corrupt")
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!(allowed as readonly string[]).includes(key)) fail(label + " 含未授权字段: " + key)
  }
}

function requireString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key]
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

function requireOptionalString(record: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value) fail(label + "." + key + " 必须是非空字符串")
  return value
}

export function validateReviewVerdictStrict(value: unknown): ReviewVerdict {
  if (!isPlainObject(value)) fail("verdict 必须是对象")
  rejectUnknownKeys(value, ALLOWED_VERDICT_KEYS, "verdict")
  if (value.version !== REVIEW_VERDICT_STORE_VERSION) fail("verdict version 未知: " + String(value.version))
  const record = value
  const decision = requireString(record, "decision", "verdict")
  if (!isReviewDecision(decision)) fail("verdict.decision 非法: " + decision)
  if (record.policyVersion !== "v1") fail("verdict.policyVersion 未知")
  const parsed: ReviewVerdict = {
    version: REVIEW_VERDICT_STORE_VERSION,
    verdictId: requireString(record, "verdictId", "verdict"),
    ticketId: requireString(record, "ticketId", "verdict"),
    executionId: requireString(record, "executionId", "verdict"),
    operationId: requireString(record, "operationId", "verdict"),
    reviewerId: requireString(record, "reviewerId", "verdict"),
    evidenceDigest: requireString(record, "evidenceDigest", "verdict"),
    decision: decision as ReviewVerdict["decision"],
    createdAt: requireString(record, "createdAt", "verdict"),
    policyVersion: "v1",
  }
  const reviewerRuntimeId = requireOptionalString(record, "reviewerRuntimeId", "verdict")
  if (reviewerRuntimeId !== undefined) parsed.reviewerRuntimeId = reviewerRuntimeId
  const reasoningDigest = requireOptionalString(record, "reasoningDigest", "verdict")
  if (reasoningDigest !== undefined) parsed.reasoningDigest = reasoningDigest
  return parsed
}

function safeJoin(root: string, ...parts: string[]): string {
  const p = join(root, ...parts)
  if (!p.startsWith(root)) throw new DurableStoreError("非法路径", "store-io")
  return p
}

export class ReviewVerdictStore {
  constructor(private readonly root: string) {}

  private pathFor(verdictId: string): string {
    return safeJoin(this.root, "verdicts", verdictId + ".json")
  }

  /** 幂等写:除重放时钟外语义一致 → 返回原裁定;其他差异拒绝覆盖。 */
  async saveVerdict(verdict: ReviewVerdict): Promise<{ reused: boolean; verdict: ReviewVerdict }> {
    const parsed = validateReviewVerdictStrict(verdict)
    const filePath = this.pathFor(parsed.verdictId)
    const persisted = (value: unknown, reused: boolean) => {
      const existing = validateReviewVerdictStrict(value)
      const expected = reused ? { ...parsed, createdAt: existing.createdAt } : parsed
      if (JSON.stringify(existing) !== JSON.stringify(expected)) {
        throw new DurableStoreError("同一 verdictId 已存在不同 verdict,拒绝覆盖。", "store-conflict")
      }
      return { reused, verdict: existing }
    }
    const existingValue = await readJsonFile<unknown>(filePath)
    if (existingValue !== null) return persisted(existingValue, true)

    // Write a complete private candidate, then publish without replacing a concurrent winner.
    const candidatePath = filePath + "." + randomUUID() + ".pending"
    try {
      await atomicWriteJson(candidatePath, parsed)
      let reused = false
      try {
        await fs.link(candidatePath, filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new DurableStoreError("review verdict 独占发布失败", "store-io")
        }
        reused = true
      }
      const saved = await readJsonFile<unknown>(filePath)
      if (saved === null) throw new DurableStoreError("review verdict 发布后记录缺失", "store-io")
      return persisted(saved, reused)
    } finally {
      await fs.unlink(candidatePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw new DurableStoreError("review verdict 临时文件清理失败", "store-io")
      })
    }
  }

  async loadVerdict(verdictId: string): Promise<ReviewVerdict | null> {
    const value = await readJsonFile<unknown>(this.pathFor(verdictId))
    if (value === null) return null
    return validateReviewVerdictStrict(value)
  }

  async listByTicket(ticketId: string): Promise<ReviewVerdict[]> {
    const dir = safeJoin(this.root, "verdicts")
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw new DurableStoreError("review verdicts 目录读取失败", "store-io")
    }
    const verdicts: ReviewVerdict[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const value = await readJsonFile<unknown>(safeJoin(dir, name))
      if (value !== null) verdicts.push(validateReviewVerdictStrict(value))
    }
    return verdicts.filter((v) => v.ticketId === ticketId)
  }
}

