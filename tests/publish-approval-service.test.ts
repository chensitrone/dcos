import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  IMPERIAL_EXECUTION_PHRASE,
  PUBLISH_CONFIRMATION_PHRASE,
  type PublishApprovalServiceDependencies,
  createPublishApprovalService,
} from "@/lib/publish/approval-service"
import { createPublishApprovalStore } from "@/lib/publish/approval-store"
import type { PublishApprovalStoreFile } from "@/lib/publish/approval-types"
import { hashAuthorizationToken } from "@/lib/publish/approval-auth"
import { createPublishFingerprint } from "@/lib/publish/draft"
import { SauExecutorError } from "@/lib/publish/sau-executor"
import type { PublishImageCheck } from "@/lib/publish/types"
import type { ExternalActionAdmissionDecision, ExternalActionAdmissionService } from "@/lib/external-bridge/action-admission-types"

const IMAGE = path.resolve("public/icon-512.png")
const START = new Date("2026-08-03T01:00:00.000Z")
const EMPTY_STORE: PublishApprovalStoreFile = {
  schemaVersion: 1,
  approvals: [],
  authorizations: [],
  events: [],
}

const temporaryDirectories = new Set<string>()

afterEach(async () => {
  await Promise.all(
    [...temporaryDirectories].map((directory) => rm(directory, { recursive: true, force: true })),
  )
  temporaryDirectories.clear()
})

function validDraft(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "Z-DC-001",
    platform: "xiaohongshu",
    contentType: "note",
    accountAlias: "meichengfang_test",
    title: "标题",
    note: "今日上新。",
    images: [IMAGE],
    tags: ["咖啡", "门店活动"],
    ...overrides,
  }
}


function allowExternalActionAdmission(): ExternalActionAdmissionService {
  return {
    admit: vi.fn(async (request: Parameters<ExternalActionAdmissionService["admit"]>[0]): Promise<ExternalActionAdmissionDecision> => ({
      allowed: true,
      admissionRef: `P4-EAA-${"a".repeat(64)}`,
      policyDigest: "b".repeat(64),
      policyRef: request.approvedPolicyRef,
      ticketId: request.ticketId,
      actorId: request.actorId,
      bridgeId: request.bridgeId,
      effect: request.effect,
      resourceRef: request.resourceRef,
      authority: {
        canPerformRequestedEffect: true,
        canCreateExecution: false,
        canChangeBoardStatus: false,
        canFinalize: false,
        canInvokeProvider: false,
        canRunReviewer: false,
        canMutateScheduler: false,
        finalTruthAuthority: false,
      },
    })),
  }
}
async function makeHarness(
  overrides: Pick<PublishApprovalServiceDependencies, "executeSau" | "isSauExecutionEnabled" | "externalActionAdmission"> = {},
) {
  const directory = await mkdtemp(path.join(tmpdir(), "dcos-publish-service-"))
  temporaryDirectories.add(directory)
  const filePath = path.join(directory, "publish_approvals.json")
  const backupDir = path.join(directory, "backups")
  await writeFile(filePath, `${JSON.stringify(EMPTY_STORE, null, 2)}\n`, "utf8")

  let currentTime = new Date(START)
  let imageChecks: PublishImageCheck[] = [{ path: IMAGE, size: 512, modifiedAtMs: 1000 }]
  let inspectAdvanceMs = 0
  let tokenSequence = 0
  const idSequences = new Map<string, number>()
  const store = createPublishApprovalStore({ filePath, backupDir })
  const service = createPublishApprovalService({
    store,
    now: () => new Date(currentTime),
    inspectImages: async () => {
      currentTime = new Date(currentTime.getTime() + inspectAdvanceMs)
      return structuredClone(imageChecks)
    },
    issueToken: () => {
      tokenSequence += 1
      const token = `plain-token-${tokenSequence}`
      return { token, tokenHash: hashAuthorizationToken(token) }
    },
    createId: (prefix) => {
      const sequence = (idSequences.get(prefix) ?? 0) + 1
      idSequences.set(prefix, sequence)
      return `${prefix}-${sequence}`
    },
    ...overrides,
  })

  return {
    filePath,
    service,
    setNow: (value: string) => {
      currentTime = new Date(value)
    },
    setImageChecks: (value: PublishImageCheck[]) => {
      imageChecks = structuredClone(value)
    },
    setInspectAdvanceMs: (value: number) => {
      inspectAdvanceMs = value
    },
    readStore: () => store.read(),
    readRaw: () => readFile(filePath, "utf8"),
    readMtime: async () => (await stat(filePath)).mtimeMs,
  }
}

async function approve(
  harness: Awaited<ReturnType<typeof makeHarness>>,
  draft: Record<string, unknown> = validDraft(),
) {
  const created = await harness.service.create(draft)
  await harness.service.review(created.approval.id, { action: "approve" })
  return created.approval.id
}

async function authorize(harness: Awaited<ReturnType<typeof makeHarness>>) {
  const approvalId = await approve(harness)
  const issued = await harness.service.authorize(approvalId, {
    confirmation: PUBLISH_CONFIRMATION_PHRASE,
  })
  return { approvalId, ...issued }
}

describe("publish approval service", () => {
  it("owns normalization and fingerprint generation on the server", async () => {
    const harness = await makeHarness()

    const result = await harness.service.create({
      ...validDraft({ title: " 标题 " }),
      fingerprint: "CLIENT",
    })
    const stored = (await harness.readStore()).approvals[0]
    const storedDraft = {
      taskId: stored.taskId,
      platform: stored.platform,
      contentType: stored.contentType,
      accountAlias: stored.accountAlias,
      title: stored.snapshot.title,
      note: stored.snapshot.note,
      images: stored.snapshot.images,
      tags: stored.snapshot.tags,
    }

    expect(result.approval.snapshot.title).toBe("标题")
    expect(stored.fingerprint).toMatch(/^PUB-XHS-NOTE-/)
    expect(stored.fingerprint).not.toBe("CLIENT")
    expect(stored.fingerprint).toBe(
      createPublishFingerprint(storedDraft, stored.snapshot.imageChecks),
    )
  })

  it("reuses an identical active request without another event or write", async () => {
    const harness = await makeHarness()

    const first = await harness.service.create(validDraft())
    const second = await harness.service.create(validDraft())
    const stored = await harness.readStore()

    expect(second).toMatchObject({ reused: true })
    expect(second.approval.id).toBe(first.approval.id)
    expect(stored.approvals).toHaveLength(1)
    expect(stored.events.filter(({ type }) => type === "approval.requested")).toHaveLength(1)
  })

  it("serializes concurrent identical creates into one approval and one event", async () => {
    const harness = await makeHarness()

    const [first, second] = await Promise.all([
      harness.service.create(validDraft()),
      harness.service.create(validDraft()),
    ])
    const stored = await harness.readStore()

    expect(first.approval.id).toBe(second.approval.id)
    expect([first.reused, second.reused].sort()).toEqual([false, true])
    expect(stored.approvals).toHaveLength(1)
    expect(stored.events.filter(({ type }) => type === "approval.requested")).toHaveLength(1)
  })

  it("blocks unchanged content after rejection", async () => {
    const harness = await makeHarness()
    const created = await harness.service.create(validDraft())
    await harness.service.review(created.approval.id, {
      action: "reject",
      reason: "需要调整标题",
    })

    await expect(harness.service.create(validDraft())).rejects.toMatchObject({
      status: 409,
      code: "unchanged-after-rejection",
    })
    expect((await harness.readStore()).approvals).toHaveLength(1)
  })

  it("allows changed content after rejection", async () => {
    const harness = await makeHarness()
    const first = await harness.service.create(validDraft())
    await harness.service.review(first.approval.id, {
      action: "reject",
      reason: "需要调整标题",
    })

    const second = await harness.service.create(validDraft({ title: "修改后标题" }))
    const stored = await harness.readStore()

    expect(second.approval).toMatchObject({ status: "pending_review" })
    expect(second.approval.id).not.toBe(first.approval.id)
    expect(second.approval.fingerprint).not.toBe(first.approval.fingerprint)
    expect(stored.approvals).toHaveLength(2)
    expect(stored.events.filter(({ type }) => type === "approval.requested")).toHaveLength(2)
  })

  it("validates review state and rejection reason", async () => {
    const harness = await makeHarness()
    const created = await harness.service.create(validDraft())

    await expect(harness.service.review(created.approval.id, {
      action: "reject",
      reason: "   ",
    })).rejects.toMatchObject({ status: 400, code: "invalid-review" })

    const approved = await harness.service.review(created.approval.id, { action: "approve" })
    expect(approved).toMatchObject({
      status: "approved",
      reviewedBy: "censorate",
      reviewedAt: START.toISOString(),
    })
    await expect(
      harness.service.review(created.approval.id, { action: "approve" }),
    ).rejects.toMatchObject({ status: 409, code: "approval-not-pending" })
  })

  it("keeps a valid rejection reason only on the approval and uses a fixed audit detail", async () => {
    const harness = await makeHarness()
    const created = await harness.service.create(validDraft())
    const reason = "图片说明需要修改"

    const rejected = await harness.service.review(created.approval.id, {
      action: "reject",
      reason,
    })
    const stored = await harness.readStore()

    expect(rejected.rejectionReason).toBe(reason)
    expect(stored.events.find(({ type }) => type === "approval.rejected")?.detail).toBe(
      "review-rejected",
    )
    expect(stored.events.find(({ type }) => type === "approval.rejected")?.detail).not.toBe(reason)
  })

  it.each([
    ["sensitive", "Bearer CREDENTIAL-DO-NOT-PERSIST"],
    ["dcos token value", "DCOS_WRITE_TOKEN=super-secret-value"],
    ["api key bypass", "API_KEY=sk-proj-DO-NOT-PERSIST"],
    ["Chinese secret bypass", "御史密钥：abc123"],
    ["access key", "access-key=AKIAEXAMPLEVALUE"],
    ["client secret", "client_secret=client-value"],
    ["private key", "private_key=private-value"],
    ["Chinese password value", "平台密码：reset12345"],
    ["Chinese passphrase", "审核口令为 123456"],
    ["Chinese authorization code", "授权码：123456"],
    ["long hex secret", "0123456789abcdef0123456789abcdef"],
    ["long base64-like secret", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-"],
    ["too long", "原".repeat(501)],
  ])("rejects %s rejection reasons without writing them", async (_caseName, reason) => {
    const harness = await makeHarness()
    const created = await harness.service.create(validDraft())
    const rawBefore = await harness.readRaw()

    await expect(harness.service.review(created.approval.id, {
      action: "reject",
      reason,
    })).rejects.toMatchObject({ status: 400, code: "invalid-review" })

    const rawAfter = await harness.readRaw()
    expect(rawAfter).toBe(rawBefore)
    expect(rawAfter).not.toContain(reason)
    expect((await harness.readStore()).approvals[0].status).toBe("pending_review")
  })

  it.each([
    "图片说明需要修改",
    "标题需要补充门店名称",
    "请调整第二张图片的亮度",
    "正文中的活动日期有误",
    "请不要在示例里硬编码密钥或 cookie",
    "平台密码重置提示文案需补充",
    "请检查 DCOS_WRITE_TOKEN 是否已在本地环境配置",
  ])("accepts an ordinary Chinese rejection reason: %s", async (reason) => {
    const harness = await makeHarness()
    const created = await harness.service.create(validDraft())

    const rejected = await harness.service.review(created.approval.id, {
      action: "reject",
      reason,
    })

    expect(rejected).toMatchObject({
      status: "rejected",
      rejectionReason: reason,
    })
  })

  it("supersedes an active approval when the same scope receives changed content", async () => {
    const harness = await makeHarness()
    const first = await harness.service.create(validDraft())

    const second = await harness.service.create(validDraft({ note: "更新后的正文。" }))
    const stored = await harness.readStore()

    expect(stored.approvals.find(({ id }) => id === first.approval.id)?.status).toBe("superseded")
    expect(second.approval.status).toBe("pending_review")
    expect(stored.events.filter(({ type, approvalId }) =>
      type === "approval.superseded" && approvalId === first.approval.id)).toHaveLength(1)
  })

  it("requires an approved record and the exact confirmation phrase", async () => {
    const harness = await makeHarness()
    const created = await harness.service.create(validDraft())

    await expect(harness.service.authorize(created.approval.id, {
      confirmation: PUBLISH_CONFIRMATION_PHRASE,
    })).rejects.toMatchObject({ status: 409, code: "approval-not-approved" })

    await harness.service.review(created.approval.id, { action: "approve" })
    await expect(harness.service.authorize(created.approval.id, {
      confirmation: "确认进入执行",
    })).rejects.toMatchObject({ status: 400, code: "confirmation-mismatch" })

    const issued = await harness.service.authorize(created.approval.id, {
      confirmation: PUBLISH_CONFIRMATION_PHRASE,
    })
    expect(issued.authorization.status).toBe("issued")
  })

  it("revokes an existing issued authorization before reissuing", async () => {
    const harness = await makeHarness()
    const approvalId = await approve(harness)

    const first = await harness.service.authorize(approvalId, {
      confirmation: PUBLISH_CONFIRMATION_PHRASE,
    })
    const second = await harness.service.authorize(approvalId, {
      confirmation: PUBLISH_CONFIRMATION_PHRASE,
    })
    const stored = await harness.readStore()

    expect(stored.authorizations.find(({ id }) => id === first.authorization.id)).toMatchObject({
      status: "revoked",
      revokeReason: "reissued",
    })
    expect(second.authorization.status).toBe("issued")
    expect(stored.events.filter(({ type }) => type === "authorization.revoked")).toHaveLength(1)
    expect(stored.events.filter(({ type }) => type === "authorization.issued")).toHaveLength(2)
  })

  it("starts the full five-minute TTL after a slow authorization image check", async () => {
    const harness = await makeHarness()
    const approvalId = await approve(harness)
    harness.setInspectAdvanceMs(2 * 60 * 1000)

    const issued = await harness.service.authorize(approvalId, {
      confirmation: PUBLISH_CONFIRMATION_PHRASE,
    })

    expect(issued.authorization.issuedAt).toBe("2026-08-03T01:02:00.000Z")
    expect(issued.authorization.expiresAt).toBe("2026-08-03T01:07:00.000Z")
  })

  it("persists only the Token hash", async () => {
    const harness = await makeHarness()
    const result = await authorize(harness)
    const stored = await harness.readStore()
    const persistedAuthorization = stored.authorizations[0]

    expect(result.token).toBe("plain-token-1")
    expect(persistedAuthorization.tokenHash).toMatch(/^[a-f0-9]{64}$/)
    expect(persistedAuthorization.tokenHash).toBe(hashAuthorizationToken("plain-token-1"))
    expect(await harness.readRaw()).not.toContain("plain-token-1")
    expect(result.authorization).not.toHaveProperty("tokenHash")
  })

  it("redeems a valid Token into a no-execution gate pass", async () => {
    const harness = await makeHarness()
    const issued = await authorize(harness)

    const result = await harness.service.redeem({ token: issued.token })
    const stored = await harness.readStore()

    expect(result).toEqual({
      status: "gate-passed-no-execution",
      approvalId: issued.approvalId,
      authorizationId: issued.authorization.id,
      consumedAt: START.toISOString(),
      executed: false,
    })
    expect(stored.authorizations[0].status).toBe("consumed")
    expect(stored.events.filter(({ type }) => type === "authorization.consumed-noop")).toHaveLength(1)
  })

  it("distinguishes replay from expiry and persists the expiry", async () => {
    const replayHarness = await makeHarness()
    const replayIssue = await authorize(replayHarness)
    await replayHarness.service.redeem({ token: replayIssue.token })

    await expect(replayHarness.service.redeem({ token: replayIssue.token })).rejects.toMatchObject({
      status: 409,
      code: "authorization-already-used",
    })

    const expiryHarness = await makeHarness()
    const expiryIssue = await authorize(expiryHarness)
    expiryHarness.setNow(expiryIssue.authorization.expiresAt)

    await expect(expiryHarness.service.redeem({ token: expiryIssue.token })).rejects.toMatchObject({
      status: 410,
      code: "authorization-expired",
    })
    const expiredStore = await expiryHarness.readStore()
    expect(expiredStore.authorizations[0].status).toBe("expired")
    expect(expiredStore.events.filter(({ type }) => type === "authorization.expired")).toHaveLength(1)
  })

  it("expires instead of consuming when image inspection crosses the expiry boundary", async () => {
    const harness = await makeHarness()
    const issued = await authorize(harness)
    harness.setNow("2026-08-03T01:04:59.999Z")
    harness.setInspectAdvanceMs(2)

    await expect(harness.service.redeem({ token: issued.token })).rejects.toMatchObject({
      status: 410,
      code: "authorization-expired",
    })
    const stored = await harness.readStore()
    expect(stored.authorizations[0].status).toBe("expired")
    expect(stored.authorizations[0].consumedAt).toBeUndefined()
    expect(stored.events.filter(({ type }) => type === "authorization.expired")).toHaveLength(1)
    expect(stored.events.filter(({ type }) => type === "authorization.consumed-noop")).toHaveLength(0)
  })

  it("allows only one successful redemption under concurrent replay", async () => {
    const harness = await makeHarness()
    const issued = await authorize(harness)

    const outcomes = await Promise.allSettled([
      harness.service.redeem({ token: issued.token }),
      harness.service.redeem({ token: issued.token }),
    ])
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled")
    const rejected = outcomes.filter((outcome) => outcome.status === "rejected")
    const stored = await harness.readStore()

    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]).toMatchObject({
      reason: { status: 409, code: "authorization-already-used" },
    })
    expect(stored.authorizations[0].status).toBe("consumed")
    expect(stored.events.filter(({ type }) => type === "authorization.consumed-noop")).toHaveLength(1)
  })

  it("invalidates the approval chain when image metadata drifts", async () => {
    const harness = await makeHarness()
    const issued = await authorize(harness)
    harness.setImageChecks([{ path: IMAGE, size: 512, modifiedAtMs: 2000 }])

    await expect(harness.service.redeem({ token: issued.token })).rejects.toMatchObject({
      status: 422,
      code: "content-drift",
    })
    const stored = await harness.readStore()
    expect(stored.approvals[0].status).toBe("superseded")
    expect(stored.authorizations[0].status).toBe("revoked")
    expect(stored.events.some(({ detail }) => detail === "content-fingerprint-drift")).toBe(true)
    expect(stored.authorizations[0]).not.toHaveProperty("token")
  })

  it("derives expiry in list without changing the Store", async () => {
    const harness = await makeHarness()
    const issued = await authorize(harness)
    const rawBefore = await harness.readRaw()
    const mtimeBefore = await harness.readMtime()
    harness.setNow(issued.authorization.expiresAt)

    const result = await harness.service.list("Z-DC-001")

    expect(result[0].authorizations[0].status).toBe("expired")
    expect(await harness.readRaw()).toBe(rawBefore)
    expect(await harness.readMtime()).toBe(mtimeBefore)
    const stored = await harness.readStore()
    expect(stored.authorizations[0].status).toBe("issued")
    expect(stored.events.filter(({ type }) => type === "authorization.expired")).toHaveLength(0)
  })

  it("redacts hashes and plain Tokens from public list results", async () => {
    const harness = await makeHarness()
    await authorize(harness)

    const serialized = JSON.stringify(await harness.service.list())

    expect(serialized).not.toContain("tokenHash")
    expect(serialized).not.toContain("plain-token-1")
  })


  it("denies real publish before execution when no trusted P4 external-action policy resolves", async () => {
    const executeSau = vi.fn(async () => ({
      executable: "sau",
      args: ["xiaohongshu", "upload-note"],
      exitCode: 0,
      stdout: "",
      stderr: "",
      startedAt: "2026-08-03T01:00:01.000Z",
      completedAt: "2026-08-03T01:00:02.000Z",
    }))
    const harness = await makeHarness({
      executeSau,
      isSauExecutionEnabled: () => true,
    })
    const issued = await authorize(harness)

    await expect(harness.service.redeem({
      token: issued.token,
      imperialApproval: IMPERIAL_EXECUTION_PHRASE,
      governanceTicketId: "P4-ACTION-1",
      externalActionPolicyRef: "policy:p4:sau:1",
    })).rejects.toMatchObject({ status: 403, code: "external-action-admission-denied" })

    expect(executeSau).not.toHaveBeenCalled()
    const stored = await harness.readStore()
    expect(stored.authorizations[0].status).toBe("issued")
    expect(stored.events.filter(({ type }) => type === "authorization.consumed-executed")).toHaveLength(0)
  })
  it("executes a real publish when the session switch and imperial approval match", async () => {
    const executeSau = vi.fn(async (args: string[]) => ({
      executable: "sau",
      args,
      exitCode: 0,
      stdout: "published-note-url",
      stderr: "",
      startedAt: "2026-08-03T01:00:01.000Z",
      completedAt: "2026-08-03T01:00:02.000Z",
    }))
    const harness = await makeHarness({
      executeSau,
      isSauExecutionEnabled: () => true,
      externalActionAdmission: allowExternalActionAdmission(),
    })
    const issued = await authorize(harness)

    const result = await harness.service.redeem({
      token: issued.token,
      imperialApproval: IMPERIAL_EXECUTION_PHRASE,
      governanceTicketId: "P4-ACTION-1",
      externalActionPolicyRef: "policy:p4:sau:1",
    })
    const stored = await harness.readStore()

    expect(executeSau).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      status: "published",
      approvalId: issued.approvalId,
      authorizationId: issued.authorization.id,
      executed: true,
      publishResult: { exitCode: 0 },
    })
    expect(stored.authorizations[0].status).toBe("consumed")
    expect(stored.authorizations[0].execution).toMatchObject({ exitCode: 0 })
    expect(stored.events.filter(({ type }) => type === "authorization.consumed-executed"))
      .toHaveLength(1)
    expect(stored.events.filter(({ type }) => type === "authorization.consumed-noop"))
      .toHaveLength(0)
  })

  it("keeps no-execution when the session switch is off even with imperial approval", async () => {
    const executeSau = vi.fn(async (args: string[]) => ({
      executable: "sau",
      args,
      exitCode: 0,
      stdout: "",
      stderr: "",
      startedAt: "2026-08-03T01:00:01.000Z",
      completedAt: "2026-08-03T01:00:02.000Z",
    }))
    const harness = await makeHarness({
      executeSau,
      isSauExecutionEnabled: () => false,
    })
    const issued = await authorize(harness)

    const result = await harness.service.redeem({
      token: issued.token,
      imperialApproval: IMPERIAL_EXECUTION_PHRASE,
    })

    expect(executeSau).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: "gate-passed-no-execution", executed: false })
  })

  it("keeps no-execution when the imperial approval phrase is wrong", async () => {
    const executeSau = vi.fn(async (args: string[]) => ({
      executable: "sau",
      args,
      exitCode: 0,
      stdout: "",
      stderr: "",
      startedAt: "2026-08-03T01:00:01.000Z",
      completedAt: "2026-08-03T01:00:02.000Z",
    }))
    const harness = await makeHarness({
      executeSau,
      isSauExecutionEnabled: () => true,
    })
    const issued = await authorize(harness)

    const result = await harness.service.redeem({
      token: issued.token,
      imperialApproval: "错误的朱批",
    })

    expect(executeSau).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: "gate-passed-no-execution", executed: false })
  })

  it("records a failed execution and rejects with 502 on non-zero exit", async () => {
    const executeSau = vi.fn(async () => ({
      executable: "sau",
      args: ["xiaohongshu", "upload-note"],
      exitCode: 1,
      stdout: "",
      stderr: "upload failed",
      startedAt: "2026-08-03T01:00:01.000Z",
      completedAt: "2026-08-03T01:00:02.000Z",
    }))
    const harness = await makeHarness({
      executeSau,
      isSauExecutionEnabled: () => true,
      externalActionAdmission: allowExternalActionAdmission(),
    })
    const issued = await authorize(harness)

    await expect(harness.service.redeem({
      token: issued.token,
      imperialApproval: IMPERIAL_EXECUTION_PHRASE,
      governanceTicketId: "P4-ACTION-1",
      externalActionPolicyRef: "policy:p4:sau:1",
    })).rejects.toMatchObject({ status: 502, code: "sau-execution-failed" })

    const stored = await harness.readStore()
    expect(stored.authorizations[0].status).toBe("consumed")
    expect(stored.authorizations[0].execution).toMatchObject({ exitCode: 1 })
    expect(stored.events.filter(({ type }) => type === "authorization.consumed-executed"))
      .toHaveLength(1)
  })

  it("keeps the authorization issued when sau cannot start", async () => {
    const executeSau = vi.fn(async () => {
      throw new SauExecutorError("sau 子进程启动失败：ENOENT")
    })
    const harness = await makeHarness({
      executeSau,
      isSauExecutionEnabled: () => true,
      externalActionAdmission: allowExternalActionAdmission(),
    })
    const issued = await authorize(harness)

    await expect(harness.service.redeem({
      token: issued.token,
      imperialApproval: IMPERIAL_EXECUTION_PHRASE,
      governanceTicketId: "P4-ACTION-1",
      externalActionPolicyRef: "policy:p4:sau:1",
    })).rejects.toMatchObject({ status: 503, code: "sau-executor-unavailable" })

    const stored = await harness.readStore()
    expect(stored.authorizations[0].status).toBe("issued")
    expect(stored.events.filter(({ type }) => type === "authorization.consumed-executed"))
      .toHaveLength(0)
  })
})
