/**
 * DCOS-INDEPENDENT-REVIEW-RUNTIME-1 单元验证(TEST-1..10)。
 * 验证:executor 不能写 verdict、reviewer 不能改代码、evidence digest 绑定、
 * 无 verdict 不得 done、approve 不直接 done、reject 不改 execution history、
 * reviewer crash 保持 review_pending、restart 不丢 verdict、credential separation、
 * fake independence 如实降级 PARTIAL。
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, promises as fs } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { ReviewVerdictStore } from "@/lib/review-authority/store"
import { createReviewAuthorityService } from "@/lib/review-authority/apply"
import { verdictIdFor, assessIndependence } from "@/lib/review-authority/policy"
import { EXECUTOR_REVIEW_FORBIDDEN, REVIEWER_WRITE_FORBIDDEN, EVIDENCE_DIGEST_MISMATCH, REVIEW_VERDICT_REQUIRED } from "@/lib/review-authority/types"
import type { ReviewVerdict } from "@/lib/review-authority/types"
import * as durable from "@/lib/harness/callback/durable/atomic-write"

const NOW = () => new Date("2026-08-17T00:00:00.000Z")
const DIGEST_A = "a".repeat(64)
const DIGEST_B = "b".repeat(64)

function makeVerdictStore(): { store: ReviewVerdictStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "dcos-review-authority-unit-"))
  return { store: new ReviewVerdictStore(root), root }
}

function reviewerVerdictInput(overrides: Record<string, unknown> = {}) {
  return {
    role: "reviewer" as const,
    ticketId: "TASK-R-1",
    executionId: "exec-1",
    operationId: "op-1",
    reviewerId: "reviewer-rakazo",
    reviewerRuntimeId: "rakazo",
    evidenceDigest: DIGEST_A,
    decision: "approve" as const,
    now: NOW,
    ...overrides,
  }
}

describe("DCOS-INDEPENDENT-REVIEW-RUNTIME-1 单元验证", () => {
  it("TEST-1:executor 自审 → EXECUTOR_REVIEW_FORBIDDEN", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      const result = await svc.recordVerdict(reviewerVerdictInput({ role: "executor" }))
      expect(result.kind).toBe("denied")
      if (result.kind !== "denied") return
      expect(result.code).toBe(EXECUTOR_REVIEW_FORBIDDEN)
      expect(await store.listByTicket("TASK-R-1")).toHaveLength(0) // 未写入任何 verdict
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("TEST-2:reviewer 改代码 → REVIEWER_WRITE_FORBIDDEN", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      const writeImpl = svc.checkReviewerCapability({ role: "reviewer", capability: "write_implementation" })
      expect(writeImpl.ok).toBe(false)
      if (writeImpl.ok) return
      expect(writeImpl.code).toBe(REVIEWER_WRITE_FORBIDDEN)
      const writeWs = svc.checkReviewerCapability({ role: "reviewer", capability: "write_workspace" })
      expect(writeWs.ok).toBe(false)
      const writeExec = svc.checkReviewerCapability({ role: "reviewer", capability: "write_execution" })
      expect(writeExec.ok).toBe(false)
      const writeProvider = svc.checkReviewerCapability({ role: "reviewer", capability: "write_provider_evidence" })
      expect(writeProvider.ok).toBe(false)
      // 合法通道
      expect(svc.checkReviewerCapability({ role: "reviewer", capability: "read_evidence" }).ok).toBe(true)
      expect(svc.checkReviewerCapability({ role: "reviewer", capability: "write_verdict" }).ok).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("TEST-3:evidence digest mismatch → EVIDENCE_DIGEST_MISMATCH", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      const recorded = await svc.recordVerdict(reviewerVerdictInput())
      expect(recorded.kind).toBe("verdict_recorded")
      if (recorded.kind !== "verdict_recorded") return
      // finalize 时 evidence 已变(digest=B)→ 拒绝
      const check = await svc.checkFinalization({
        verdictId: recorded.verdict.verdictId,
        currentEvidenceDigest: DIGEST_B,
      })
      expect(check.ok).toBe(false)
      if (check.ok) return
      expect(check.kind).toBe("digest_mismatch")
      if (check.kind !== "digest_mismatch") return
      expect(check.code).toBe(EVIDENCE_DIGEST_MISMATCH)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("TEST-4:无 verdict 不得 done → REVIEW_VERDICT_REQUIRED", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      const check = await svc.checkFinalization({
        verdictId: "no-such-verdict",
        currentEvidenceDigest: DIGEST_A,
      })
      expect(check.ok).toBe(false)
      if (check.ok) return
      expect(check.kind).toBe("verdict_required")
      if (check.kind !== "verdict_required") return
      expect(check.code).toBe(REVIEW_VERDICT_REQUIRED)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("TEST-5:approve 不直接 done;仍须 controlled finalization(verdict 写入≠Board done)", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      const recorded = await svc.recordVerdict(reviewerVerdictInput())
      expect(recorded.kind).toBe("verdict_recorded")
      if (recorded.kind !== "verdict_recorded") return
      // recordVerdict 只写 verdict 存储;服务无任何 Board 写方法(verdict 写入 ≠ done)
      const verdict = recorded.verdict
      expect(verdict.decision).toBe("approve")
      expect(store.listByTicket).toBeDefined()
      // 受控 finalization 是独立步骤:digest 一致时放行(允许进入 done 路径,但必须由 finalize 编排执行)
      const check = await svc.checkFinalization({
        verdictId: verdict.verdictId,
        currentEvidenceDigest: DIGEST_A,
      })
      expect(check.ok).toBe(true)
      // reject/needs_human 即使有 verdict 也不进入 done
      const rejected = await svc.recordVerdict(reviewerVerdictInput({ decision: "reject", ticketId: "TASK-R-5B", executionId: "exec-5b", operationId: "op-5b" }))
      expect(rejected.kind).toBe("verdict_recorded")
      if (rejected.kind !== "verdict_recorded") return
      const rejectCheck = await svc.checkFinalization({
        verdictId: rejected.verdict.verdictId,
        currentEvidenceDigest: DIGEST_A,
      })
      expect(rejectCheck.ok).toBe(false)
      if (rejectCheck.ok) return
      expect(rejectCheck.kind).toBe("not_approve")
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("TEST-6:reject 不篡改 execution history(provider truth 保持;verdict 独立分层)", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      // provider truth 已是 completed(不可变历史由 dispatch/reconciliation 层持有)
      const recorded = await svc.recordVerdict(reviewerVerdictInput({ decision: "reject", ticketId: "TASK-R-6", executionId: "exec-6", operationId: "op-6" }))
      expect(recorded.kind).toBe("verdict_recorded")
      if (recorded.kind !== "verdict_recorded") return
      // verdict 记录不改写任何 execution/provider 状态:只有 verdict 存储新增一条
      expect((await store.listByTicket("TASK-R-6")).length).toBe(1)
      // reject 不进入 done;也不伪装 execution failed(reconciliation history 分层)
      const check = await svc.checkFinalization({ verdictId: recorded.verdict.verdictId, currentEvidenceDigest: DIGEST_A })
      expect(check.ok).toBe(false)
      if (check.ok) return
      expect(check.kind).toBe("not_approve")
      expect((await store.listByTicket("TASK-R-6"))[0]!.decision).toBe("reject")
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("TEST-7:reviewer crash(无 durable verdict)→ review_pending;不默认 approve/reject", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      // crash:reviewer 开始但未产生 durable verdict → 无任何 verdict 记录
      expect(await store.listByTicket("TASK-R-7")).toHaveLength(0)
      const check = await svc.checkFinalization({ verdictId: "crash-verdict", currentEvidenceDigest: DIGEST_A })
      expect(check.ok).toBe(false)
      if (check.ok) return
      expect(check.kind).toBe("verdict_required") // 保持 review_pending,不默认任何决定
      if (check.kind !== "verdict_required") return
      expect(check.code).toBe(REVIEW_VERDICT_REQUIRED)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("TEST-8:restart persistence(同一 verdictId/evidenceDigest/reviewer identity)", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      const recorded = await svc.recordVerdict(reviewerVerdictInput())
      expect(recorded.kind).toBe("verdict_recorded")
      if (recorded.kind !== "verdict_recorded") return
      const before: ReviewVerdict = recorded.verdict
      // restart:新 store 实例(同一 root)
      const restarted = new ReviewVerdictStore(root)
      const loaded = await restarted.loadVerdict(before.verdictId)
      expect(loaded).not.toBeNull()
      expect(loaded?.verdictId).toBe(before.verdictId)
      expect(loaded?.evidenceDigest).toBe(DIGEST_A)
      expect(loaded?.reviewerId).toBe("reviewer-rakazo")
      expect(loaded?.ticketId).toBe("TASK-R-1")
      expect(loaded?.decision).toBe("approve")
      // restart 后 finalization 仍可验证(verdict authority 不丢)
      const svc2 = createReviewAuthorityService({ verdicts: restarted, now: NOW })
      const check = await svc2.checkFinalization({ verdictId: before.verdictId, currentEvidenceDigest: DIGEST_A })
      expect(check.ok).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("TEST-9:credential separation(executor verdict write DENY;reviewer verdict write ALLOW;reviewer impl write DENY)", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      // executor credential → verdict write DENY
      const executor = await svc.recordVerdict(reviewerVerdictInput({ role: "executor", ticketId: "TASK-R-9E" }))
      expect(executor.kind).toBe("denied")
      if (executor.kind !== "denied") return
      expect(executor.code).toBe(EXECUTOR_REVIEW_FORBIDDEN)
      // reviewer credential → verdict write ALLOW
      const reviewer = await svc.recordVerdict(reviewerVerdictInput({ ticketId: "TASK-R-9R", executionId: "exec-9r", operationId: "op-9r" }))
      expect(reviewer.kind).toBe("verdict_recorded")
      // reviewer credential → implementation write DENY
      const impl = svc.checkReviewerCapability({ role: "reviewer", capability: "write_implementation" })
      expect(impl.ok).toBe(false)
      if (impl.ok) return
      expect(impl.code).toBe(REVIEWER_WRITE_FORBIDDEN)
      // executor 的 implementation 写不受 verdict 权限影响(executor 有实现能力)——但 executor 不能写 verdict
      expect(svc.checkReviewerCapability({ role: "executor", capability: "write_implementation" }).ok).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("TEST-10:fake independence detection(共享凭据 → 如实 PARTIAL,不宣称 PASS)", () => {
    // 同凭据、同 runtime 的两个 bot → 不得宣称独立
    const fake = assessIndependence({
      executorCredentialRef: "cred-A",
      reviewerCredentialRef: "cred-A", // 同一凭据!
      executorRuntimeId: "rakazo",
      reviewerRuntimeId: "rakazo",     // 同一 runtime
      capabilitySeparation: true,      // 仅通道约束
    })
    expect(fake.credentialSeparation).toBe("PARTIAL")
    expect(fake.failureDomainSeparation).toBe("PARTIAL")
    expect(fake.reviewRoleSeparation).toBe("PASS") // 控制面角色分离真实
    // 真实分离 → PASS
    const real = assessIndependence({
      executorCredentialRef: "cred-A",
      reviewerCredentialRef: "cred-B",
      executorRuntimeId: "harness",
      reviewerRuntimeId: "rakazo",
      capabilitySeparation: true,
    })
    expect(real.credentialSeparation).toBe("PASS")
    expect(real.failureDomainSeparation).toBe("PASS")
  })

  it("verdictId 确定性 + 幂等重放 + 不同证据不同 verdictId", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const svc = createReviewAuthorityService({ verdicts: store, now: NOW })
      const a = await svc.recordVerdict(reviewerVerdictInput())
      const b = await svc.recordVerdict(reviewerVerdictInput())
      expect(a.kind).toBe("verdict_recorded")
      expect(b.kind).toBe("verdict_recorded")
      if (a.kind !== "verdict_recorded" || b.kind !== "verdict_recorded") return
      expect(a.verdict.verdictId).toBe(b.verdict.verdictId)
      expect(b.reused).toBe(true)
      expect(await store.listByTicket("TASK-R-1")).toHaveLength(1) // 幂等,不重复
      const expected = verdictIdFor({
        ticketId: "TASK-R-1", executionId: "exec-1", operationId: "op-1",
        reviewerId: "reviewer-rakazo", evidenceDigest: DIGEST_A, decision: "approve",
      })
      expect(a.verdict.verdictId).toBe(expected)
      // 不同 evidence digest → 不同 verdictId
      const c = await svc.recordVerdict(reviewerVerdictInput({ ticketId: "TASK-R-1C", executionId: "exec-1c", operationId: "op-1c", evidenceDigest: DIGEST_B }))
      expect(c.kind).toBe("verdict_recorded")
      if (c.kind !== "verdict_recorded") return
      expect(c.verdict.verdictId).not.toBe(a.verdict.verdictId)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each(["approve", "reject", "needs_human"] as const)("跨时重放 %s 复用原持久化裁定和 createdAt，原文件字节不变", async (decision) => {
    const { store, root } = makeVerdictStore()
    try {
      const first = await createReviewAuthorityService({ verdicts: store }).recordVerdict(reviewerVerdictInput({ decision }))
      expect(first.kind).toBe("verdict_recorded")
      if (first.kind !== "verdict_recorded") return
      const file = join(root, "verdicts", first.verdict.verdictId + ".json")
      const before = readFileSync(file)
      const beforeStat = statSync(file, { bigint: true })
      const restarted = new ReviewVerdictStore(root)
      const replay = await createReviewAuthorityService({ verdicts: restarted }).recordVerdict(reviewerVerdictInput({
        decision, now: () => new Date("2026-08-18T12:34:56.000Z"),
      }))
      expect(replay.kind).toBe("verdict_recorded")
      if (replay.kind !== "verdict_recorded") return
      expect(replay.reused).toBe(true)
      expect(replay.verdict).toEqual(first.verdict)
      expect(replay.verdict).toEqual(await restarted.loadVerdict(first.verdict.verdictId))
      expect(readFileSync(file)).toEqual(before)
      expect(statSync(file, { bigint: true }).mtimeNs).toBe(beforeStat.mtimeNs)
      expect(readdirSync(join(root, "verdicts"))).toEqual([first.verdict.verdictId + ".json"])
      const finalization = await createReviewAuthorityService({ verdicts: restarted }).checkFinalization({
        verdictId: first.verdict.verdictId, currentEvidenceDigest: DIGEST_A,
      })
      if (decision === "approve") expect(finalization.ok).toBe(true)
      else expect(finalization).toMatchObject({ ok: false, kind: "not_approve" })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("store 跨时幂等返回实际已存裁定，不返回候选新时间", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const first = await createReviewAuthorityService({ verdicts: store }).recordVerdict(reviewerVerdictInput())
      expect(first.kind).toBe("verdict_recorded")
      if (first.kind !== "verdict_recorded") return
      const saved = await store.saveVerdict({ ...first.verdict, createdAt: "2026-08-19T00:00:00.000Z" })
      expect(saved).toEqual({ reused: true, verdict: first.verdict })
      expect(saved.verdict).toEqual(await store.loadVerdict(first.verdict.verdictId))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each([
    { reviewerRuntimeId: "different-runtime" },
    { reviewerRuntimeId: undefined },
    { reasoningDigest: DIGEST_B },
    { reasoningDigest: undefined },
  ])("同一 verdictId 不同不可变字段仍拒绝，原字节不变：%j", async (changed) => {
    const { store, root } = makeVerdictStore()
    try {
      const input = reviewerVerdictInput({ reasoningDigest: DIGEST_A })
      const service = createReviewAuthorityService({ verdicts: store })
      const first = await service.recordVerdict(input)
      expect(first.kind).toBe("verdict_recorded")
      if (first.kind !== "verdict_recorded") return
      const file = join(root, "verdicts", first.verdict.verdictId + ".json")
      const before = readFileSync(file)
      const conflict = await service.recordVerdict({ ...input, ...changed, now: () => new Date("2026-08-20T00:00:00.000Z") })
      expect(conflict.kind).toBe("store_unavailable")
      expect(await store.loadVerdict(first.verdict.verdictId)).toEqual(first.verdict)
      expect(readFileSync(file)).toEqual(before)
      expect(readdirSync(join(root, "verdicts"))).toEqual([first.verdict.verdictId + ".json"])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each(["same", "runtime-conflict", "reasoning-conflict"] as const)("并发缺失记录发布保留真实 winner 且清理临时文件：%s", async (variant) => {
    const { root } = makeVerdictStore()
    const originalRead = durable.readJsonFile
    let arrivals = 0
    let release!: () => void
    const bothObservedMissing = new Promise<void>((resolve) => { release = resolve })
    const read = vi.spyOn(durable, "readJsonFile").mockImplementation(async <T>(file: string): Promise<T | null> => {
      const value = await originalRead<T>(file)
      if (value === null && file.endsWith(".json") && arrivals < 2) {
        arrivals++
        if (arrivals === 2) release()
        await bothObservedMissing
      }
      return value
    })
    try {
      const firstInput = reviewerVerdictInput({ reasoningDigest: DIGEST_A })
      const secondInput = { ...firstInput, now: () => new Date("2026-08-21T00:00:00.000Z"),
        ...(variant === "runtime-conflict" ? { reviewerRuntimeId: "different-runtime" } : {}),
        ...(variant === "reasoning-conflict" ? { reasoningDigest: DIGEST_B } : {}),
      }
      const results = await Promise.all([
        createReviewAuthorityService({ verdicts: new ReviewVerdictStore(root) }).recordVerdict(firstInput),
        createReviewAuthorityService({ verdicts: new ReviewVerdictStore(root) }).recordVerdict(secondInput),
      ])
      expect(arrivals).toBe(2)
      const recorded = results.filter((result) => result.kind === "verdict_recorded")
      expect(recorded).toHaveLength(variant === "same" ? 2 : 1)
      if (variant !== "same") expect(results.filter((result) => result.kind === "store_unavailable")).toHaveLength(1)
      const winner = await new ReviewVerdictStore(root).loadVerdict(verdictIdFor(firstInput))
      expect(winner).not.toBeNull()
      for (const result of recorded) {
        if (result.kind === "verdict_recorded") expect(result.verdict).toEqual(winner)
      }
      if (variant === "same") expect(recorded.map((result) => result.kind === "verdict_recorded" && result.reused).sort()).toEqual([false, true])
      expect(readdirSync(join(root, "verdicts"))).toEqual([winner!.verdictId + ".json"])
    } finally { read.mockRestore(); rmSync(root, { recursive: true, force: true }) }
  })

  it("create-once 发布失败保持无裁定且清理临时文件", async () => {
    const { store, root } = makeVerdictStore()
    const publish = vi.spyOn(fs, "link").mockRejectedValueOnce(Object.assign(new Error("synthetic-publish-failure"), { code: "EIO" }))
    try {
      const result = await createReviewAuthorityService({ verdicts: store }).recordVerdict(reviewerVerdictInput())
      expect(result.kind).toBe("store_unavailable")
      expect(await store.listByTicket("TASK-R-1")).toEqual([])
      expect(readdirSync(join(root, "verdicts"))).toEqual([])
    } finally { publish.mockRestore(); rmSync(root, { recursive: true, force: true }) }
  })

  it("已有裁定损坏时失败关闭，不以新候选覆盖原始字节", async () => {
    const { store, root } = makeVerdictStore()
    try {
      const service = createReviewAuthorityService({ verdicts: store })
      const first = await service.recordVerdict(reviewerVerdictInput())
      expect(first.kind).toBe("verdict_recorded")
      if (first.kind !== "verdict_recorded") return
      const file = join(root, "verdicts", first.verdict.verdictId + ".json")
      writeFileSync(file, JSON.stringify({ ...first.verdict, unknown: "synthetic-corruption" }))
      const corruptBytes = readFileSync(file)
      expect((await service.recordVerdict(reviewerVerdictInput())).kind).toBe("store_unavailable")
      expect(readFileSync(file)).toEqual(corruptBytes)
      expect(readdirSync(join(root, "verdicts"))).toEqual([first.verdict.verdictId + ".json"])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
