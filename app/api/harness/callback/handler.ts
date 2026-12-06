import { NextRequest, NextResponse } from "next/server"
import { join } from "node:path"
import { createCallbackGovernancePlanner } from "@/lib/harness/callback/governance"
import { DurableHarnessCallbackStore } from "@/lib/harness/callback/durable/file-store"
import { processHarnessCallback } from "@/lib/harness/callback/processor"
import type { HarnessCallbackIngestOutcome } from "@/lib/harness/callback/types"

/**
 * @file DCOS-HARNESS-DURABILITY-1 callback endpoint(durable backend)。
 *
 * POST /api/harness/callback
 * - 认证:execution-scoped HMAC-SHA256(恒定时间);
 * - 幂等:durable claim → effect → finalize;duplicate no-op / conflict 拒绝;
 * - durable store 不可用(损坏/缺失/IO):503,不静默降级空内存 store;
 * - 治理:复用既有 result-policy,永不 done。
 */
export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const MAX_BODY_BYTES = 256 * 1024

function durableRoot(): string {
  const configured = process.env.DCOS_HARNESS_CALLBACK_DURABLE_ROOT
  if (configured && configured.trim()) return configured.trim()
  return join(process.cwd(), ".data", "harness-callback")
}

let storePromise: Promise<DurableHarnessCallbackStore> | null = null
let storeError: string | null = null

export function getStore(): Promise<DurableHarnessCallbackStore> {
  if (storeError) return Promise.reject(new Error(storeError))
  if (!storePromise) {
    storePromise = (async () => {
      const store = new DurableHarnessCallbackStore(durableRoot())
      try {
        await store.initialize()
      } catch (error) {
        storeError = error instanceof Error ? error.message : String(error)
        throw error
      }
      return store
    })()
  }
  return storePromise
}

function outcomeStatus(outcome: HarnessCallbackIngestOutcome): number {
  switch (outcome.status) {
    case "accepted": return 202
    case "duplicate": return 200
    case "conflict": return 409
    default: {
      switch (outcome.code) {
        case "unknown_execution": return 404
        case "idempotency_conflict": return 409
        case "invalid_signature":
        case "forbidden_field": return 403
        case "body_too_large": return 413
        default: return 400
      }
    }
  }
}

export async function POST(request: NextRequest) {
  let store: DurableHarnessCallbackStore
  try {
    store = await getStore()
  } catch (error) {
    return NextResponse.json({ status: "rejected", code: "store_unavailable", reason: "durable store 不可用: " + (error instanceof Error ? error.message : String(error)) }, { status: 503 })
  }

  const raw = await request.arrayBuffer().catch(() => null)
  if (raw === null) {
    return NextResponse.json({ error: "invalid request body" }, { status: 400 })
  }
  if (raw.byteLength > MAX_BODY_BYTES) {
    return NextResponse.json({ status: "rejected", code: "body_too_large", reason: "callback body 超出大小上限。" }, { status: 413 })
  }

  let input: unknown
  try {
    input = JSON.parse(Buffer.from(raw).toString("utf8"))
  } catch {
    return NextResponse.json({ status: "rejected", code: "malformed", reason: "JSON 解析失败。" }, { status: 400 })
  }

  const planner = createCallbackGovernancePlanner({
    getCurrentStatus: async () => "in_progress" as const,
  })

  const outcome = await processHarnessCallback(input, {
    lookupExecution: (executionId) => store.lookup(executionId),
    idempotency: store,
    planGovernance: planner,
    finalizeCallback: async (meta) => {
      await store.finalize(meta.executionId, meta.idempotencyKey, {
        callbackId: meta.callbackId,
        resultStatus: meta.resultStatus,
        governanceEffect: meta.governanceEffect as "review_pending" | "blocked",
        acceptedAt: meta.acceptedAt,
      })
    },
  })

  return NextResponse.json(outcome, { status: outcomeStatus(outcome) })
}