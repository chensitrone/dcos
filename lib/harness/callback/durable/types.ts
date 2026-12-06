import type { HarnessCallbackResultStatus } from "@/lib/harness/callback/types"

export const HARNESS_CALLBACK_DURABLE_STORE_VERSION = 1

/** Durable execution verification context(含 secret;文件权限受限、gitignored、不落日志)。 */
export type DurableCallbackExecutionContext = {
  version: 1
  executionId: string
  dcosTaskId: string
  projectId: string
  runtimeProvider: string
  callbackSecret: string
  issuedAt: string
  expiresAt?: string
  state: "active" | "retired"
}

/** Durable callback 幂等记录(二阶段:claimed → applied)。 */
export type DurableCallbackRecord = {
  version: 1
  executionId: string
  idempotencyKey: string
  callbackId: string
  semanticDigest: string
  resultStatus: HarnessCallbackResultStatus
  governanceEffect: "review_pending" | "blocked"
  state: "claimed" | "applied"
  acceptedAt: string
  finalizedAt?: string
}

export type DurableCallbackStoreManifest = {
  storeVersion: number
  instanceType: string
  createdAt: string
}

/** crash 注入点(仅测试;生产路径不注入)。 */
export type DurableCrashPoint = "after_claim" | "before_effect" | "after_effect" | "before_finalize"

export const HARNESS_CALLBACK_DURABLE_LIMITS = {
  maxExecutions: 256,
  maxCallbacksPerExecution: 512,
  maxFileBytes: 256 * 1024,
} as const

export type DurableStoreLoadResult = {
  executions: DurableCallbackExecutionContext[]
  callbacks: DurableCallbackRecord[]
  /** 恢复时从 claimed 补 finalize 的记录数。 */
  recoveredFinalized: number
  /** 有 callback 记录但缺 execution context 的孤儿(仅报告,不建单)。 */
  orphaned: Array<{ executionId: string; callbackCount: number }>
}