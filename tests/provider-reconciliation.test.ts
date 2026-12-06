/**
 * DCOS-PROVIDER-RECONCILIATION-1 单元验证(TEST-1..8 + 状态机/注册幂等/确定性补充)。
 * 验证:operationId 生命周期、provider truth vs attestation 分离、append-only、timeout≠failed、
 * 无 adapter → UNSUPPORTED_PROVIDER_RECONCILIATION、幂等重对账。
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { ProviderOperationStore, ProviderReconciliationStore } from "@/lib/provider-reconciliation/store"
import { createProviderReconciliationService } from "@/lib/provider-reconciliation/apply"
import { operationIdFor, canTransitionProviderState, providerReconciliationDigest, isReconcilableProviderState } from "@/lib/provider-reconciliation/policy"
import { TestControlledProviderReconciler, UnsupportedProviderReconciler, createProviderReconciler } from "@/lib/provider-reconciliation/adapters"
import { UNSUPPORTED_PROVIDER_RECONCILIATION } from "@/lib/provider-reconciliation/types"
import type { ProviderOperationRef, ProviderTruth } from "@/lib/provider-reconciliation/types"

const NOW = () => new Date("2026-08-17T00:00:00.000Z")

function makeStore<K>(ctor: new (root: string) => K): { store: K; root: string } {
  const root = mkdtempSync(join(tmpdir(), "dcos-provider-reconcil-unit-"))
  return { store: new ctor(root), root }
}

describe("DCOS-PROVIDER-RECONCILIATION-1 单元验证", () => {
  it("1. 正常查询 completed:operation → completed,evidence 含 provider/queriedAt/operationRef/responseDigest", async () => {
    const { store: ops, root: oroot } = makeStore(ProviderOperationStore)
    const { store: rec, root: rroot } = makeStore(ProviderReconciliationStore)
    try {
      const reconciler = new TestControlledProviderReconciler("rakazo-internal", () => ({ status: "completed", detail: "provider says done" }))
      const svc = createProviderReconciliationService({ operations: ops, reconciliation: rec, now: NOW, resolveReconciler: () => reconciler })
      const op = await svc.registerOperation({ executionId: "exec-1", ticketId: "TASK-1", provider: "rakazo-internal", providerExecutionRef: "run-xyz", state: "admitted" })
      await svc.startOperation(op.operationId)
      await svc.transitionOperation(op.operationId, "provider_unknown")
      const result = await svc.reconcileProviderOperation({ operationId: op.operationId })
      expect(result.kind).toBe("reconciled")
      if (result.kind !== "reconciled") return
      expect(result.operation.state).toBe("completed")
      expect(result.truth.status).toBe("completed")
      const stored = await ops.loadRecord(op.operationId)
      expect(stored?.state).toBe("completed")
      const records = await rec.loadRecords(op.operationId)
      expect(records).toHaveLength(1)
      const rec0 = records[0]!
      expect(rec0.previousState).toBe("provider_unknown")
      expect(rec0.reconciliationResult.status).toBe("completed")
      expect(rec0.evidence.provider).toBe("rakazo-internal")
      expect(rec0.evidence.queriedAt).toBe("2026-08-17T00:00:00.000Z")
      expect(rec0.evidence.operationRef.operationId).toBe(op.operationId)
      expect(rec0.evidence.operationRef.providerExecutionRef).toBe("run-xyz")
      expect(rec0.evidence.responseDigest).toMatch(/^[0-9a-f]{64}$/)
      expect(rec0.evidence.rawEvidenceRef).toBeUndefined()
    } finally { rmSync(oroot, { recursive: true, force: true }); rmSync(rroot, { recursive: true, force: true }) }
  })

  it("2. 查询超时 → provider_unknown,绝不 failed(RULE-RECON-001)", async () => {
    const { store: ops, root: oroot } = makeStore(ProviderOperationStore)
    const { store: rec, root: rroot } = makeStore(ProviderReconciliationStore)
    try {
      const svc = createProviderReconciliationService({
        operations: ops, reconciliation: rec, now: NOW,
        resolveReconciler: () => new TestControlledProviderReconciler("rakazo-internal", () => new Promise<ProviderTruth>(() => { /* never resolves */ })),
        queryTimeoutMs: 30,
      })
      const op = await svc.registerOperation({ executionId: "exec-t", ticketId: "TASK-T", provider: "rakazo-internal", state: "admitted" })
      await svc.startOperation(op.operationId)
      await svc.transitionOperation(op.operationId, "provider_unknown")
      const result = await svc.reconcileProviderOperation({ operationId: op.operationId })
      expect(result.kind).toBe("query_failed")
      if (result.kind !== "query_failed") return
      expect(result.nextState).toBe("provider_unknown") // timeout → provider_unknown, NOT failed
      const stored = await ops.loadRecord(op.operationId)
      expect(stored?.state).toBe("provider_unknown")
      const records = await rec.loadRecords(op.operationId)
      expect(records).toHaveLength(1)
      expect(records[0]!.reconciliationResult.status).toBe("unknown")
      expect(records[0]!.reconciliationResult.detail).toContain("超时")
    } finally { rmSync(oroot, { recursive: true, force: true }); rmSync(rroot, { recursive: true, force: true }) }
  })

  it("3. actor 断言 ≠ provider truth:fixture 返回 unknown → 保持 provider_unknown,绝不因人为断言完成", async () => {
    const { store: ops, root: oroot } = makeStore(ProviderOperationStore)
    const { store: rec, root: rroot } = makeStore(ProviderReconciliationStore)
    try {
      const svc = createProviderReconciliationService({
        operations: ops, reconciliation: rec, now: NOW,
        resolveReconciler: () => new TestControlledProviderReconciler("rakazo-internal", () => ({ status: "unknown", detail: "no provider evidence" })),
      })
      const op = await svc.registerOperation({ executionId: "exec-a", ticketId: "TASK-A", provider: "rakazo-internal", state: "admitted" })
      await svc.startOperation(op.operationId)
      await svc.transitionOperation(op.operationId, "provider_unknown")
      // 即便 operator 声称 done(reconciliation 服务不接受 actor 断言;只有 provider query 输出能成为 result)
      const result = await svc.reconcileProviderOperation({ operationId: op.operationId })
      expect(result.kind).toBe("reconciled")
      if (result.kind !== "reconciled") return
      expect(result.truth.status).toBe("unknown")
      expect(result.operation.state).toBe("provider_unknown") // remain_unknown
      const records = await rec.loadRecords(op.operationId)
      expect(records[0]!.reconciliationResult.status).toBe("unknown")
    } finally { rmSync(oroot, { recursive: true, force: true }); rmSync(rroot, { recursive: true, force: true }) }
  })

  it("4. 查询失败(非超时)→ reconciliation_pending(可重试,不伪造终态)", async () => {
    const { store: ops, root: oroot } = makeStore(ProviderOperationStore)
    const { store: rec, root: rroot } = makeStore(ProviderReconciliationStore)
    try {
      const svc = createProviderReconciliationService({
        operations: ops, reconciliation: rec, now: NOW,
        resolveReconciler: () => new TestControlledProviderReconciler("rakazo-internal", () => { throw new Error("upstream 500") }),
      })
      const op = await svc.registerOperation({ executionId: "exec-q", ticketId: "TASK-Q", provider: "rakazo-internal", state: "admitted" })
      await svc.startOperation(op.operationId)
      await svc.transitionOperation(op.operationId, "provider_unknown")
      const result = await svc.reconcileProviderOperation({ operationId: op.operationId })
      expect(result.kind).toBe("query_failed")
      if (result.kind !== "query_failed") return
      expect(result.nextState).toBe("reconciliation_pending")
      const stored = await ops.loadRecord(op.operationId)
      expect(stored?.state).toBe("reconciliation_pending")
      const records = await rec.loadRecords(op.operationId)
      expect(records).toHaveLength(1)
      expect(records[0]!.reconciliationResult.status).toBe("unknown")
      expect(records[0]!.reconciliationResult.detail).toContain("upstream 500")
    } finally { rmSync(oroot, { recursive: true, force: true }); rmSync(rroot, { recursive: true, force: true }) }
  })

  it("5. 历史不改写:两次对账 append-only,首条记录原样保留", async () => {
    const { store: ops, root: oroot } = makeStore(ProviderOperationStore)
    const { store: rec, root: rroot } = makeStore(ProviderReconciliationStore)
    try {
      let fixture = (): ProviderTruth => ({ status: "running", detail: "still working" })
      const svc = createProviderReconciliationService({
        operations: ops, reconciliation: rec, now: NOW,
        resolveReconciler: () => new TestControlledProviderReconciler("rakazo-internal", fixture),
      })
      const op = await svc.registerOperation({ executionId: "exec-h", ticketId: "TASK-H", provider: "rakazo-internal", state: "admitted" })
      await svc.startOperation(op.operationId)
      await svc.transitionOperation(op.operationId, "provider_unknown")
      await svc.reconcileProviderOperation({ operationId: op.operationId }) // running → provider_unknown
      expect((await ops.loadRecord(op.operationId))?.state).toBe("provider_unknown")
      fixture = () => ({ status: "completed", detail: "done now" })
      const second = await svc.reconcileProviderOperation({ operationId: op.operationId })
      expect(second.kind).toBe("reconciled")
      const records = await rec.loadRecords(op.operationId)
      expect(records).toHaveLength(2)
      expect(records[0]!.reconciliationResult.status).toBe("running")
      expect(records[0]!.previousState).toBe("provider_unknown")
      expect(records[1]!.reconciliationResult.status).toBe("completed")
      expect(records[1]!.previousState).toBe("provider_unknown")
      expect(records[0]!.seq).toBe(1)
      expect(records[1]!.seq).toBe(2)
      // 首条记录未被改写
      expect(records[0]!.evidence.responseDigest).toMatch(/^[0-9a-f]{64}$/)
    } finally { rmSync(oroot, { recursive: true, force: true }); rmSync(rroot, { recursive: true, force: true }) }
  })

  it("6. operationId 可溯源:ticket → execution → operation → providerExecutionRef → evidence", async () => {
    const { store: ops, root: oroot } = makeStore(ProviderOperationStore)
    const { store: rec, root: rroot } = makeStore(ProviderReconciliationStore)
    try {
      const expected = operationIdFor({ ticketId: "TASK-6", executionId: "exec-6", provider: "rakazo-internal" })
      const svc = createProviderReconciliationService({
        operations: ops, reconciliation: rec, now: NOW,
        resolveReconciler: () => new TestControlledProviderReconciler("rakazo-internal", () => ({ status: "completed", providerExecutionRef: "run-6" })),
      })
      const op = await svc.registerOperation({ executionId: "exec-6", ticketId: "TASK-6", provider: "rakazo-internal", providerExecutionRef: "run-6", state: "admitted" })
      expect(op.operationId).toBe(expected) // 确定性:同一 ticket+execution+provider 唯一
      await svc.startOperation(op.operationId)
      await svc.transitionOperation(op.operationId, "provider_unknown")
      const result = await svc.reconcileProviderOperation({ operationId: op.operationId })
      expect(result.kind).toBe("reconciled")
      const chain = await svc.getOperationChain(op.operationId)
      expect(chain?.operation.ticketId).toBe("TASK-6")
      expect(chain?.operation.executionId).toBe("exec-6")
      expect(chain?.operation.operationId).toBe(expected)
      expect(chain?.operation.providerExecutionRef).toBe("run-6")
      expect(chain?.records[0]!.evidence.operationRef.providerExecutionRef).toBe("run-6")
      // 不同 ticket → 不同 operationId
      expect(operationIdFor({ ticketId: "TASK-6B", executionId: "exec-6", provider: "rakazo-internal" })).not.toBe(expected)
    } finally { rmSync(oroot, { recursive: true, force: true }); rmSync(rroot, { recursive: true, force: true }) }
  })

  it("7. 幂等重对账:终态 operation → already_terminal,不追加记录", async () => {
    const { store: ops, root: oroot } = makeStore(ProviderOperationStore)
    const { store: rec, root: rroot } = makeStore(ProviderReconciliationStore)
    try {
      const svc = createProviderReconciliationService({
        operations: ops, reconciliation: rec, now: NOW,
        resolveReconciler: () => new TestControlledProviderReconciler("rakazo-internal", () => ({ status: "completed" })),
      })
      const op = await svc.registerOperation({ executionId: "exec-i", ticketId: "TASK-I", provider: "rakazo-internal", state: "admitted" })
      await svc.startOperation(op.operationId)
      await svc.transitionOperation(op.operationId, "provider_unknown")
      const first = await svc.reconcileProviderOperation({ operationId: op.operationId })
      expect(first.kind).toBe("reconciled")
      const second = await svc.reconcileProviderOperation({ operationId: op.operationId })
      expect(second.kind).toBe("already_terminal")
      const records = await rec.loadRecords(op.operationId)
      expect(records).toHaveLength(1) // 未追加
    } finally { rmSync(oroot, { recursive: true, force: true }); rmSync(rroot, { recursive: true, force: true }) }
  })

  it("8. 无 adapter provider → UNSUPPORTED_PROVIDER_RECONCILIATION,不伪造查询", async () => {
    const { store: ops, root: oroot } = makeStore(ProviderOperationStore)
    const { store: rec, root: rroot } = makeStore(ProviderReconciliationStore)
    try {
      const svc = createProviderReconciliationService({ operations: ops, reconciliation: rec, now: NOW })
      const op = await svc.registerOperation({ executionId: "exec-u", ticketId: "TASK-U", provider: "deepseek", state: "admitted" })
      await svc.startOperation(op.operationId)
      await svc.transitionOperation(op.operationId, "provider_unknown")
      const result = await svc.reconcileProviderOperation({ operationId: op.operationId })
      expect(result.kind).toBe("unsupported_provider")
      if (result.kind !== "unsupported_provider") return
      expect(result.code).toBe(UNSUPPORTED_PROVIDER_RECONCILIATION)
      // 未追加任何对账记录(没有伪造查询)
      expect(await rec.loadRecords(op.operationId)).toHaveLength(0)
      // 注册表:deepseek/hermes/openrouter 全部 unsupported;rakazo 是 test-controlled(诚实 MOCK)
      expect(createProviderReconciler("deepseek")).toBeInstanceOf(UnsupportedProviderReconciler)
      expect(createProviderReconciler("openrouter")).toBeInstanceOf(UnsupportedProviderReconciler)
      expect(createProviderReconciler("hermes-agent")).toBeInstanceOf(UnsupportedProviderReconciler)
      const rakazo = createProviderReconciler("rakazo-internal")
      expect(rakazo).not.toBeInstanceOf(UnsupportedProviderReconciler)
      expect((rakazo as unknown as { mock?: boolean }).mock).toBe(true) // MOCK 标注,绝不冒充 REAL
    } finally { rmSync(oroot, { recursive: true, force: true }); rmSync(rroot, { recursive: true, force: true }) }
  })

  it("9. 状态机严格:非法迁移 fail closed;仅 provider_unknown/reconciliation_pending 可对账", async () => {
    expect(canTransitionProviderState("requested", "admitted")).toBe(true)
    expect(canTransitionProviderState("admitted", "started")).toBe(true)
    expect(canTransitionProviderState("started", "provider_unknown")).toBe(true)
    expect(canTransitionProviderState("provider_unknown", "reconciliation_pending")).toBe(true)
    expect(canTransitionProviderState("reconciliation_pending", "provider_unknown")).toBe(true)
    expect(canTransitionProviderState("completed", "started")).toBe(false)
    expect(canTransitionProviderState("requested", "started")).toBe(false)
    expect(canTransitionProviderState("provider_unknown", "requested")).toBe(false)
    expect(isReconcilableProviderState("provider_unknown")).toBe(true)
    expect(isReconcilableProviderState("reconciliation_pending")).toBe(true)
    expect(isReconcilableProviderState("started")).toBe(false)
    expect(isReconcilableProviderState("completed")).toBe(false)
  })

  it("10. 注册幂等 + evidence digest 确定性", async () => {
    const { store: ops, root: oroot } = makeStore(ProviderOperationStore)
    const { store: rec, root: rroot } = makeStore(ProviderReconciliationStore)
    try {
      const svc = createProviderReconciliationService({ operations: ops, reconciliation: rec, now: NOW })
      const a = await svc.registerOperation({ executionId: "exec-d", ticketId: "TASK-D", provider: "rakazo-internal", state: "admitted" })
      const b = await svc.registerOperation({ executionId: "exec-d", ticketId: "TASK-D", provider: "rakazo-internal", state: "admitted" })
      expect(a.operationId).toBe(b.operationId)
      expect(await ops.listRecords()).toHaveLength(1) // 幂等:不重复注册
      const ref: ProviderOperationRef = { operationId: a.operationId, executionId: "exec-d", ticketId: "TASK-D", provider: "rakazo-internal", providerExecutionRef: "run-d" }
      const truth: ProviderTruth = { status: "completed", detail: "x" }
      const d1 = providerReconciliationDigest({ provider: "rakazo-internal", queriedAt: "2026-08-17T00:00:00.000Z", operationRef: ref, truth })
      const d2 = providerReconciliationDigest({ provider: "rakazo-internal", queriedAt: "2026-08-17T00:00:00.000Z", operationRef: ref, truth })
      expect(d1).toBe(d2)
      expect(d1).toMatch(/^[0-9a-f]{64}$/)
      const d3 = providerReconciliationDigest({ provider: "rakazo-internal", queriedAt: "2026-08-17T00:00:01.000Z", operationRef: ref, truth })
      expect(d3).not.toBe(d1)
    } finally { rmSync(oroot, { recursive: true, force: true }); rmSync(rroot, { recursive: true, force: true }) }
  })
})