import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { signCallbackEnvelope } from "@/lib/harness/callback/sign"
import { processHarnessCallback } from "@/lib/harness/callback/processor"
import { DurableHarnessCallbackStore } from "@/lib/harness/callback/durable/file-store"
import { createCallbackGovernancePlanner } from "@/lib/harness/callback/governance"
import type { HarnessCallbackEnvelopeV1, HarnessCallbackProcessorDeps } from "@/lib/harness/callback/types"
import type { DurableCrashPoint } from "@/lib/harness/callback/durable/types"

const NOW = new Date("2026-08-15T00:00:00.000Z")
const WINDOW = 5 * 60 * 1000

function makeEnvelope(executionId: string, secret: string, over: {
  resultStatus?: "succeeded" | "failed" | "canceled"
  idempotencyKey?: string
  sentAt?: string
  runtimeProvider?: string
} = {}): HarnessCallbackEnvelopeV1 {
  const base: HarnessCallbackEnvelopeV1 = {
    version: 1,
    callbackId: "cb-" + Math.random().toString(36).slice(2),
    executionId,
    runtime: { provider: "deepseek-harness" },
    result: { status: over.resultStatus ?? "succeeded" },
    evidence: [],
    sentAt: over.sentAt ?? NOW.toISOString(),
    idempotencyKey: over.idempotencyKey ?? "idem-1",
    integrity: { algorithm: "hmac-sha256", signature: "" },
  }
  if (over.runtimeProvider) base.runtime.provider = over.runtimeProvider as "deepseek-harness"
  const signature = signCallbackEnvelope(base, secret)
  return { ...base, integrity: { algorithm: "hmac-sha256", signature } }
}

type Env = {
  root: string
  store: DurableHarnessCallbackStore
  counter: { effect: number }
  deps: (store: DurableHarnessCallbackStore, crashAt?: DurableCrashPoint) => HarnessCallbackProcessorDeps
}

async function makeEnv(): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), "dcos-callback-durable-"))
  const store = new DurableHarnessCallbackStore(root)
  await store.initialize()
  await store.issue("exec-A", { dcosTaskId: "TASK-A", projectId: "digital-court-os" })
  await store.issue("exec-B", { dcosTaskId: "TASK-B", projectId: "digital-court-os" })
  const counter = { effect: 0 }
  const planner = createCallbackGovernancePlanner({ getCurrentStatus: async () => "in_progress" })
  const deps = (s: DurableHarnessCallbackStore, crashAt?: DurableCrashPoint): HarnessCallbackProcessorDeps => ({
    lookupExecution: (id) => s.lookup(id),
    idempotency: s,
    planGovernance: async (input) => { counter.effect += 1; return planner(input) },
    finalizeCallback: (meta) => s.finalize(meta.executionId, meta.idempotencyKey, {
      callbackId: meta.callbackId,
      resultStatus: meta.resultStatus as "succeeded" | "failed" | "canceled",
      governanceEffect: meta.governanceEffect as "review_pending" | "blocked",
      acceptedAt: meta.acceptedAt,
    }),
    now: () => NOW,
    replayWindowMs: WINDOW,
    injectCrash: crashAt ? (point) => { if (point === crashAt) throw new Error("injected-crash:" + point) } : undefined,
  })
  return { root, store, counter, deps }
}

async function restartTo(env: Env) {
  const store = new DurableHarnessCallbackStore(env.root)
  const summary = await store.initialize()
  return { store, summary, deps: env.deps(store) }
}

describe("harness callback durability 单元验证", () => {
  it("1. execution context 持久化:重启后 secret/runtime binding 可恢复", async () => {
    const env = await makeEnv()
    const aSecret = (await env.store.getVerificationContext("exec-A"))!.secret
    const fresh = await restartTo(env)
    const ctx = await fresh.store.getVerificationContext("exec-A")
    expect(ctx).not.toBeNull()
    expect(ctx!.secret).toBe(aSecret)
    expect(ctx!.runtimeProvider).toBe("deepseek-harness")
    expect(ctx!.dcosTaskId).toBe("TASK-A")
  })

  it("2+3. 首次接受并持久化;重启后 duplicate no-op,effect=1", async () => {
    const env = await makeEnv()
    const record = await env.store.lookup("exec-A")
    const envA = makeEnvelope("exec-A", record!.secret)
    const first = await processHarnessCallback(envA, env.deps(env.store))
    expect(first.status).toBe("accepted")
    expect(env.counter.effect).toBe(1)
    const fresh = await restartTo(env)
    const dup = await processHarnessCallback(envA, fresh.deps)
    expect(dup.status).toBe("duplicate")
    expect(env.counter.effect).toBe(1)
  })

  it("4. conflict after restart:同 key 不同语义 → idempotency_conflict,原 effect 不变", async () => {
    const env = await makeEnv()
    const record = await env.store.lookup("exec-A")
    const env1 = makeEnvelope("exec-A", record!.secret, { idempotencyKey: "idem-x", resultStatus: "succeeded" })
    const first = await processHarnessCallback(env1, env.deps(env.store))
    expect(first.status).toBe("accepted")
    const fresh = await restartTo(env)
    const env2 = makeEnvelope("exec-A", record!.secret, { idempotencyKey: "idem-x", resultStatus: "failed" })
    const conflict = await processHarnessCallback(env2, fresh.deps)
    expect(conflict.status).toBe("rejected")
    expect(conflict.code).toBe("idempotency_conflict")
    expect(env.counter.effect).toBe(1)
  })

  it("5. wrong secret after restart → invalid_signature(而非 unknown execution)", async () => {
    const env = await makeEnv()
    const fresh = await restartTo(env)
    const envWrong = makeEnvelope("exec-A", "wrong-secret")
    const out = await processHarnessCallback(envWrong, fresh.deps)
    expect(out.status).toBe("rejected")
    expect(out.code).toBe("invalid_signature")
  })

  it("6. cross-execution after restart:A secret + B body → invalid_signature,A/B 无副作用", async () => {
    const env = await makeEnv()
    const a = await env.store.lookup("exec-A")
    const fresh = await restartTo(env)
    const attack = makeEnvelope("exec-B", a!.secret)
    const out = await processHarnessCallback(attack, fresh.deps)
    expect(out.status).toBe("rejected")
    expect(out.code).toBe("invalid_signature")
    expect(env.counter.effect).toBe(0)
  })

  it("7. replay/expiry 不因重启重置:过期 callback 重启后仍 expired", async () => {
    const env = await makeEnv()
    const record = await env.store.lookup("exec-A")
    const past = new Date(NOW.getTime() - WINDOW - 60_000).toISOString()
    const expired = makeEnvelope("exec-A", record!.secret, { sentAt: past })
    const fresh = await restartTo(env)
    const out = await processHarnessCallback(expired, fresh.deps)
    expect(out.status).toBe("rejected")
    expect(out.code).toBe("expired_callback")
  })

  it("8. unknown durable store version → fail closed", async () => {
    const env = await makeEnv()
    writeFileSync(join(env.root, "manifest.json"), JSON.stringify({ storeVersion: 999, instanceType: "x", createdAt: "now" }))
    await expect((async () => { const s = new DurableHarnessCallbackStore(env.root); await s.initialize() })()).rejects.toMatchObject({ code: "store-version" })
  })

  it("9. corrupt durable state → fail closed(不静默清空)", async () => {
    const env = await makeEnv()
    await env.store.issue("exec-A")
    // 手工破坏 execution 记录
    const execFiles = (await import("node:fs")).readdirSync(join(env.root, "executions"))
    writeFileSync(join(env.root, "executions", execFiles[0]), "{ truncated")
    await expect((async () => { const s = new DurableHarnessCallbackStore(env.root); await s.initialize() })()).rejects.toMatchObject({ code: "store-corrupt" })
  })

  it("10. 目录非空但缺 manifest → fail closed,不当作全新 store", async () => {
    const env = await makeEnv()
    await restartTo(env)
    const fs = await import("node:fs")
    fs.rmSync(join(env.root, "manifest.json"))
    await expect((async () => { const s = new DurableHarnessCallbackStore(env.root); await s.initialize() })()).rejects.toMatchObject({ code: "store-corrupt" })
  })

  it("11. crash after claim:恢复为 applied,duplicate no-op,不创建第二条 effect", async () => {
    const env = await makeEnv()
    const record = await env.store.lookup("exec-A")
    const envA = makeEnvelope("exec-A", record!.secret)
    // effect 在 claim 之后才计数;crash at before_effect → claim 已写,effect 未跑
    await expect(processHarnessCallback(envA, env.deps(env.store, "before_effect"))).rejects.toThrow("injected-crash")
    const fresh = await restartTo(env)
    expect(fresh.summary.recoveredFinalized).toBeGreaterThanOrEqual(1)
    const dup = await processHarnessCallback(envA, fresh.deps)
    expect(dup.status).toBe("duplicate")
    expect(env.counter.effect).toBe(0)
  })

  it("12. crash after effect:effect 已发生,重启后 duplicate 不重放,effect 总数=1", async () => {
    const env = await makeEnv()
    const record = await env.store.lookup("exec-A")
    const envA = makeEnvelope("exec-A", record!.secret)
    await expect(processHarnessCallback(envA, env.deps(env.store, "before_finalize"))).rejects.toThrow("injected-crash")
    expect(env.counter.effect).toBe(1)
    const fresh = await restartTo(env)
    expect(fresh.summary.recoveredFinalized).toBeGreaterThanOrEqual(1)
    const dup = await processHarnessCallback(envA, fresh.deps)
    expect(dup.status).toBe("duplicate")
    expect(env.counter.effect).toBe(1)
  })

  it("13. succeeded governance → review_pending,done=0", async () => {
    const env = await makeEnv()
    const record = await env.store.lookup("exec-A")
    const out = await processHarnessCallback(makeEnvelope("exec-A", record!.secret, { resultStatus: "succeeded" }), env.deps(env.store))
    expect(out.status).toBe("accepted")
    expect(out.governanceEffect).toBe("review_pending")
  })

  it("14. failed governance → blocked,done=0", async () => {
    const env = await makeEnv()
    const record = await env.store.lookup("exec-A")
    const out = await processHarnessCallback(makeEnvelope("exec-A", record!.secret, { resultStatus: "failed" }), env.deps(env.store))
    expect(out.status).toBe("accepted")
    expect(out.governanceEffect).toBe("blocked")
  })

  it("15. orphan durable state:有 callback 记录但缺 execution → orphaned 报告,不反向建单", async () => {
    const env = await makeEnv()
    const record = await env.store.lookup("exec-A")
    const envA = makeEnvelope("exec-A", record!.secret)
    await processHarnessCallback(envA, env.deps(env.store))
    // 删除 execution context 文件模拟孤儿
    const fs = await import("node:fs")
    fs.rmSync(join(env.root, "executions"), { recursive: true, force: true })
    const fresh = await restartTo(env)
    expect(fresh.summary.orphaned.length).toBeGreaterThanOrEqual(1)
    // 不创建任何新 execution
    expect(await fresh.store.lookup("exec-A")).toBeNull()
  })

  it("关键计数:first+restart+duplicate+restart+duplicate → acceptance=1, effect=1, done=0", async () => {
    const env = await makeEnv()
    const record = await env.store.lookup("exec-A")
    const envA = makeEnvelope("exec-A", record!.secret)
    const first = await processHarnessCallback(envA, env.deps(env.store))
    expect(first.status).toBe("accepted")
    const r1 = await restartTo(env)
    const d1 = await processHarnessCallback(envA, r1.deps)
    expect(d1.status).toBe("duplicate")
    const r2 = await restartTo(env)
    const d2 = await processHarnessCallback(envA, r2.deps)
    expect(d2.status).toBe("duplicate")
    expect(env.counter.effect).toBe(1)
    expect(d2.governanceEffect).toBeUndefined()
  })
})