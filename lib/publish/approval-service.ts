import "server-only"

import { randomUUID } from "node:crypto"

import type { ExternalActionAdmissionService } from "@/lib/external-bridge/action-admission-types"
import { getExternalActionAdmissionService } from "@/lib/external-bridge/action-admission-runtime"

import {
  AUTHORIZATION_TTL_MS,
  constantTimeEqual,
  createOneTimeAuthorizationToken,
  hashAuthorizationToken,
} from "@/lib/publish/approval-auth"
import type { PublishApprovalStoreRepository } from "@/lib/publish/approval-store"
import type {
  PublicPublishAuthorization,
  PublishApproval,
  PublishApprovalStoreFile,
  PublishApprovalView,
  PublishAuthorization,
  PublishGateEvent,
  PublishGatePass,
  SauPublishSnapshot,
} from "@/lib/publish/approval-types"
import {
  buildSauUploadArgs,
  createPublishFingerprint,
  normalizePublishDraft,
  type NormalizedPublishDraft,
} from "@/lib/publish/draft"
import {
  ImageInspectionError,
  inspectImagePaths,
} from "@/lib/publish/image-inspection"
import { SauExecutorError, type SauExecutor } from "@/lib/publish/sau-executor"

export const PUBLISH_CONFIRMATION_PHRASE = "确认进入执行准备"
export const IMPERIAL_EXECUTION_PHRASE = "朱批：准予真实发布"

const REJECTION_REASON_MAX_LENGTH = 500
const SENSITIVE_REJECTION_REASON_PATTERNS = [
  /\bbearer\s+[A-Za-z0-9._~+/-]+=*/i,
  /\b(?:api[-_]?key|access[-_]?key|client[-_]?secret|private[-_]?key|password|secret|token|cookie|authorization)\s*[:=]\s*\S+/i,
  /\bdcos_[a-z0-9_]*\s*[:=]\s*\S+/i,
  /\bsk-[a-z0-9_-]{8,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /(?:密钥|密码|口令|令牌|凭证|授权码)\s*(?:[：:=]|为|是)\s*\S+/,
  /(?:^|[^a-f0-9])[a-f0-9]{32,}(?:$|[^a-f0-9])/i,
] as const

type ServiceErrorStatus = 400 | 403 | 404 | 409 | 410 | 422 | 502 | 503
type IdPrefix = "PUB-APP" | "PUB-AUTH" | "PUB-EVT"

export class PublishGateServiceError extends Error {
  readonly status: ServiceErrorStatus
  readonly code: string
  readonly errors?: string[]

  constructor(
    status: ServiceErrorStatus,
    code: string,
    message: string,
    errors?: string[],
  ) {
    super(message)
    this.name = "PublishGateServiceError"
    this.status = status
    this.code = code
    this.errors = errors
  }
}

export type PublishApprovalServiceDependencies = {
  store: PublishApprovalStoreRepository
  now?: () => Date
  inspectImages?: typeof inspectImagePaths
  issueToken?: typeof createOneTimeAuthorizationToken
  createId?: (prefix: IdPrefix) => string
  executeSau?: SauExecutor["execute"]
  isSauExecutionEnabled?: () => boolean
  externalActionAdmission?: ExternalActionAdmissionService
}

type PublishApprovalService = {
  list(taskId?: string): Promise<PublishApprovalView[]>
  create(input: unknown): Promise<{ approval: PublishApproval; reused: boolean }>
  review(approvalId: string, input: unknown): Promise<PublishApproval>
  authorize(approvalId: string, input: unknown): Promise<{
    approval: PublishApproval
    authorization: PublicPublishAuthorization
    token: string
  }>
  redeem(input: unknown): Promise<PublishGatePass>
}

type PersistedResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: PublishGateServiceError }

function asExactObject(
  input: unknown,
  allowedKeys: readonly string[],
): Record<string, unknown> | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined
  const value = input as Record<string, unknown>
  if (Object.keys(value).some((key) => !allowedKeys.includes(key))) return undefined
  return value
}

function activeApproval(approval: PublishApproval): boolean {
  return approval.status === "pending_review" || approval.status === "approved"
}

function isSafeRejectionReason(reason: string | undefined): reason is string {
  const encodedCandidates = reason?.match(/[A-Za-z0-9+/_=-]{32,}/g) ?? []
  const hasBase64LikeSecret = encodedCandidates.some((candidate) => {
    const characterClasses = [/[A-Z]/, /[a-z]/, /[0-9]/]
      .filter((pattern) => pattern.test(candidate)).length
    return characterClasses === 3
      || (characterClasses >= 2 && /[+/_=-]/.test(candidate))
  })

  return reason !== undefined
    && reason.length > 0
    && reason.length <= REJECTION_REASON_MAX_LENGTH
    && !SENSITIVE_REJECTION_REASON_PATTERNS.some((pattern) => pattern.test(reason))
    && !hasBase64LikeSecret
}

function inSameScope(left: PublishApproval, right: NormalizedPublishDraft): boolean {
  return left.taskId === right.taskId
    && left.platform === right.platform
    && left.accountAlias === right.accountAlias
}

function draftFromApproval(approval: PublishApproval): NormalizedPublishDraft {
  return {
    taskId: approval.taskId,
    platform: approval.platform,
    contentType: approval.contentType,
    accountAlias: approval.accountAlias,
    title: approval.snapshot.title,
    note: approval.snapshot.note,
    images: [...approval.snapshot.images],
    tags: [...approval.snapshot.tags],
  }
}

function publicAuthorization(
  authorization: PublishAuthorization,
  derivedStatus?: PublicPublishAuthorization["status"],
): PublicPublishAuthorization {
  return {
    id: authorization.id,
    approvalId: authorization.approvalId,
    fingerprint: authorization.fingerprint,
    platform: authorization.platform,
    accountAlias: authorization.accountAlias,
    action: authorization.action,
    status: derivedStatus ?? authorization.status,
    issuedAt: authorization.issuedAt,
    expiresAt: authorization.expiresAt,
    consumedAt: authorization.consumedAt,
    revokedAt: authorization.revokedAt,
    revokeReason: authorization.revokeReason,
  }
}

function isExpired(authorization: PublishAuthorization, now: Date): boolean {
  return authorization.status === "issued"
    && new Date(authorization.expiresAt).getTime() <= now.getTime()
}

function revokeIssuedAuthorizations(
  store: PublishApprovalStoreFile,
  approvalId: string,
  at: string,
  reason: string,
  createId: (prefix: IdPrefix) => string,
): void {
  for (const authorization of store.authorizations) {
    if (authorization.approvalId !== approvalId || authorization.status !== "issued") continue
    authorization.status = "revoked"
    authorization.revokedAt = at
    authorization.revokeReason = reason
    store.events.push({
      id: createId("PUB-EVT"),
      approvalId,
      authorizationId: authorization.id,
      type: "authorization.revoked",
      actor: "system",
      at,
      detail: reason,
    })
  }
}

function supersedeApproval(
  store: PublishApprovalStoreFile,
  approval: PublishApproval,
  at: string,
  detail: string,
  createId: (prefix: IdPrefix) => string,
): void {
  if (!activeApproval(approval)) return
  approval.status = "superseded"
  approval.supersededAt = at
  store.events.push({
    id: createId("PUB-EVT"),
    approvalId: approval.id,
    type: "approval.superseded",
    actor: "system",
    at,
    detail,
  })
  revokeIssuedAuthorizations(store, approval.id, at, detail, createId)
}

function invalidatedByDrift<T>(
  store: PublishApprovalStoreFile,
  approval: PublishApproval,
  at: string,
  createId: (prefix: IdPrefix) => string,
): { next: PublishApprovalStoreFile; result: PersistedResult<T> } {
  supersedeApproval(store, approval, at, "content-fingerprint-drift", createId)
  return {
    next: store,
    result: {
      ok: false,
      error: new PublishGateServiceError(
        422,
        "content-drift",
        "审批内容或图片元数据已变化。",
      ),
    },
  }
}

function makeEvent(
  createId: (prefix: IdPrefix) => string,
  values: Omit<PublishGateEvent, "id">,
): PublishGateEvent {
  return { id: createId("PUB-EVT"), ...values }
}

export function createPublishApprovalService(
  deps: PublishApprovalServiceDependencies,
): PublishApprovalService {
  const now = deps.now ?? (() => new Date())
  const inspectImages = deps.inspectImages ?? inspectImagePaths
  const issueToken = deps.issueToken ?? createOneTimeAuthorizationToken
  const createId = deps.createId ?? ((prefix: IdPrefix) => `${prefix}-${randomUUID()}`)
  const executeSau = deps.executeSau
  const isSauExecutionEnabled = deps.isSauExecutionEnabled
    ?? (() => process.env.DCOS_ALLOW_SAU_EXECUTE === "true")
  const externalActionAdmission = deps.externalActionAdmission ?? getExternalActionAdmissionService()

  async function list(taskId?: string): Promise<PublishApprovalView[]> {
    const store = await deps.store.read()
    const currentTime = now()
    return store.approvals
      .filter((approval) => taskId === undefined || approval.taskId === taskId)
      .map((approval) => ({
        approval,
        authorizations: store.authorizations
          .filter((authorization) => authorization.approvalId === approval.id)
          .map((authorization) => publicAuthorization(
            authorization,
            isExpired(authorization, currentTime) ? "expired" : undefined,
          )),
      }))
  }

  async function create(
    input: unknown,
  ): Promise<{ approval: PublishApproval; reused: boolean }> {
    const normalized = normalizePublishDraft(input)
    if (!normalized.draft) {
      throw new PublishGateServiceError(
        400,
        "invalid-draft",
        "发布审批草稿校验失败。",
        normalized.errors,
      )
    }

    let imageChecks
    try {
      imageChecks = await inspectImages(normalized.draft.images)
    } catch (error) {
      if (error instanceof ImageInspectionError) {
        throw new PublishGateServiceError(
          422,
          "invalid-images",
          "发布图片校验失败。",
          error.errors,
        )
      }
      throw error
    }

    const draft = normalized.draft
    const fingerprint = createPublishFingerprint(draft, imageChecks)
    const timestamp = now().toISOString()

    return deps.store.update<{ approval: PublishApproval; reused: boolean }>((store) => {
      const rejectedMatch = store.approvals.find((approval) =>
        inSameScope(approval, draft)
        && approval.status === "rejected"
        && approval.fingerprint === fingerprint)
      if (rejectedMatch) {
        throw new PublishGateServiceError(
          409,
          "unchanged-after-rejection",
          "被驳回的内容必须修改后才能重新送审。",
        )
      }

      const activeMatch = store.approvals.find((approval) =>
        inSameScope(approval, draft)
        && activeApproval(approval)
        && approval.fingerprint === fingerprint)
      if (activeMatch) return { result: { approval: activeMatch, reused: true } }

      for (const approval of store.approvals) {
        if (inSameScope(approval, draft) && activeApproval(approval)) {
          supersedeApproval(store, approval, timestamp, "new-content-version", createId)
        }
      }

      const approval: PublishApproval = {
        id: createId("PUB-APP"),
        taskId: draft.taskId,
        status: "pending_review",
        platform: draft.platform,
        contentType: draft.contentType,
        accountAlias: draft.accountAlias,
        fingerprint,
        snapshot: {
          title: draft.title,
          note: draft.note,
          images: [...draft.images],
          tags: [...draft.tags],
          imageChecks: structuredClone(imageChecks),
        },
        requestedBy: "dcos-operator",
        requestedAt: timestamp,
      }
      store.approvals.push(approval)
      store.events.push(makeEvent(createId, {
        approvalId: approval.id,
        type: "approval.requested",
        actor: "dcos-operator",
        at: timestamp,
      }))
      return { next: store, result: { approval, reused: false } }
    })
  }

  async function review(approvalId: string, input: unknown): Promise<PublishApproval> {
    const value = asExactObject(input, ["action", "reason"])
    const action = value?.action
    const reason = typeof value?.reason === "string" ? value.reason.trim() : undefined
    const validApprove = action === "approve" && value !== undefined && !("reason" in value)
    const validReject = action === "reject" && isSafeRejectionReason(reason)
    if (!validApprove && !validReject) {
      throw new PublishGateServiceError(400, "invalid-review", "审核请求格式不正确。")
    }

    const timestamp = now().toISOString()
    return deps.store.update((store) => {
      const approval = store.approvals.find(({ id }) => id === approvalId)
      if (!approval) {
        throw new PublishGateServiceError(404, "approval-not-found", "发布审批不存在。")
      }
      if (approval.status !== "pending_review") {
        throw new PublishGateServiceError(
          409,
          "approval-not-pending",
          "只有待审核记录可以执行审核。",
        )
      }

      approval.status = action === "approve" ? "approved" : "rejected"
      approval.reviewedBy = "censorate"
      approval.reviewedAt = timestamp
      if (action === "reject") approval.rejectionReason = reason
      store.events.push(makeEvent(createId, {
        approvalId,
        type: action === "approve" ? "approval.approved" : "approval.rejected",
        actor: "censorate",
        at: timestamp,
        detail: action === "reject" ? "review-rejected" : undefined,
      }))
      return { next: store, result: approval }
    })
  }

  async function authorize(
    approvalId: string,
    input: unknown,
  ): Promise<{
    approval: PublishApproval
    authorization: PublicPublishAuthorization
    token: string
  }> {
    const value = asExactObject(input, ["confirmation"])
    if (value?.confirmation !== PUBLISH_CONFIRMATION_PHRASE) {
      throw new PublishGateServiceError(
        400,
        "confirmation-mismatch",
        "人工确认语句不匹配。",
      )
    }

    const mutation = await deps.store.update<PersistedResult<{
      approval: PublishApproval
      authorization: PublicPublishAuthorization
      token: string
    }>>(async (store) => {
      const approval = store.approvals.find(({ id }) => id === approvalId)
      if (!approval) {
        throw new PublishGateServiceError(404, "approval-not-found", "发布审批不存在。")
      }
      if (approval.status !== "approved") {
        throw new PublishGateServiceError(
          409,
          "approval-not-approved",
          "只有已通过审批的内容可以签发授权。",
        )
      }

      let currentChecks
      try {
        currentChecks = await inspectImages(approval.snapshot.images)
      } catch (error) {
        if (error instanceof ImageInspectionError) {
          return invalidatedByDrift(store, approval, now().toISOString(), createId)
        }
        throw error
      }
      const currentFingerprint = createPublishFingerprint(
        draftFromApproval(approval),
        currentChecks,
      )
      if (currentFingerprint !== approval.fingerprint) {
        return invalidatedByDrift(store, approval, now().toISOString(), createId)
      }

      const currentTime = now()
      const timestamp = currentTime.toISOString()

      for (const previous of store.authorizations) {
        if (previous.approvalId !== approvalId || previous.status !== "issued") continue
        if (isExpired(previous, currentTime)) {
          previous.status = "expired"
          store.events.push(makeEvent(createId, {
            approvalId,
            authorizationId: previous.id,
            type: "authorization.expired",
            actor: "system",
            at: timestamp,
          }))
        } else {
          previous.status = "revoked"
          previous.revokedAt = timestamp
          previous.revokeReason = "reissued"
          store.events.push(makeEvent(createId, {
            approvalId,
            authorizationId: previous.id,
            type: "authorization.revoked",
            actor: "system",
            at: timestamp,
            detail: "reissued",
          }))
        }
      }

      const issued = issueToken()
      const authorization: PublishAuthorization = {
        id: createId("PUB-AUTH"),
        approvalId,
        fingerprint: approval.fingerprint,
        platform: approval.platform,
        accountAlias: approval.accountAlias,
        action: "gate-noop-consume",
        tokenHash: issued.tokenHash,
        status: "issued",
        issuedAt: timestamp,
        expiresAt: new Date(currentTime.getTime() + AUTHORIZATION_TTL_MS).toISOString(),
      }
      store.authorizations.push(authorization)
      store.events.push(makeEvent(createId, {
        approvalId,
        authorizationId: authorization.id,
        type: "authorization.issued",
        actor: "dcos-operator",
        at: timestamp,
      }))
      return {
        next: store,
        result: {
          ok: true,
          value: {
            approval,
            authorization: publicAuthorization(authorization),
            token: issued.token,
          },
        },
      }
    })

    if (!mutation.ok) throw mutation.error
    return mutation.value
  }

  async function redeem(input: unknown): Promise<PublishGatePass> {
    const value = asExactObject(input, ["token", "imperialApproval", "governanceTicketId", "externalActionPolicyRef"])
    const token = typeof value?.token === "string" ? value.token : ""
    const governanceTicketId = typeof value?.governanceTicketId === "string" ? value.governanceTicketId.trim() : ""
    const externalActionPolicyRef = typeof value?.externalActionPolicyRef === "string" ? value.externalActionPolicyRef.trim() : ""
    if (!token || token.trim().length === 0) {
      throw new PublishGateServiceError(400, "invalid-token", "一次性授权 Token 不能为空。")
    }

    const submittedTokenHash = hashAuthorizationToken(token)
    const mutation = await deps.store.update<PersistedResult<PublishGatePass>>(async (store) => {
      let authorization: PublishAuthorization | undefined
      for (const candidate of store.authorizations) {
        const matches = constantTimeEqual(submittedTokenHash, candidate.tokenHash)
        if (matches && authorization === undefined) authorization = candidate
      }
      if (!authorization) {
        throw new PublishGateServiceError(
          404,
          "authorization-not-found",
          "一次性授权不存在。",
        )
      }

      if (authorization.status === "consumed") {
        throw new PublishGateServiceError(
          409,
          "authorization-already-used",
          "一次性授权已使用。",
        )
      }
      if (authorization.status === "revoked") {
        throw new PublishGateServiceError(
          409,
          "authorization-revoked",
          "一次性授权已撤销。",
        )
      }
      if (authorization.status === "expired") {
        throw new PublishGateServiceError(
          410,
          "authorization-expired",
          "一次性授权已过期。",
        )
      }
      const beforeInspectionTime = now()
      if (isExpired(authorization, beforeInspectionTime)) {
        const timestamp = beforeInspectionTime.toISOString()
        authorization.status = "expired"
        store.events.push(makeEvent(createId, {
          approvalId: authorization.approvalId,
          authorizationId: authorization.id,
          type: "authorization.expired",
          actor: "system",
          at: timestamp,
        }))
        return {
          next: store,
          result: {
            ok: false,
            error: new PublishGateServiceError(
              410,
              "authorization-expired",
              "一次性授权已过期。",
            ),
          },
        }
      }

      const approval = store.approvals.find(({ id }) => id === authorization.approvalId)
      if (!approval) {
        throw new PublishGateServiceError(404, "approval-not-found", "发布审批不存在。")
      }
      if (approval.status !== "approved") {
        throw new PublishGateServiceError(
          409,
          "approval-not-approved",
          "审批记录当前不可消费。",
        )
      }
      if (
        authorization.fingerprint !== approval.fingerprint
        || authorization.platform !== approval.platform
        || authorization.accountAlias !== approval.accountAlias
        || authorization.action !== "gate-noop-consume"
      ) {
        throw new PublishGateServiceError(
          409,
          "authorization-binding-mismatch",
          "一次性授权与审批快照不匹配。",
        )
      }

      let currentChecks
      try {
        currentChecks = await inspectImages(approval.snapshot.images)
      } catch (error) {
        if (error instanceof ImageInspectionError) {
          return invalidatedByDrift(store, approval, now().toISOString(), createId)
        }
        throw error
      }
      const currentFingerprint = createPublishFingerprint(
        draftFromApproval(approval),
        currentChecks,
      )
      const afterInspectionTime = now()
      const timestamp = afterInspectionTime.toISOString()
      if (currentFingerprint !== approval.fingerprint) {
        return invalidatedByDrift(store, approval, timestamp, createId)
      }

      if (isExpired(authorization, afterInspectionTime)) {
        authorization.status = "expired"
        store.events.push(makeEvent(createId, {
          approvalId: authorization.approvalId,
          authorizationId: authorization.id,
          type: "authorization.expired",
          actor: "system",
          at: timestamp,
        }))
        return {
          next: store,
          result: {
            ok: false,
            error: new PublishGateServiceError(
              410,
              "authorization-expired",
              "一次性授权已过期。",
            ),
          },
        }
      }

      const wantsExecution = value?.imperialApproval === IMPERIAL_EXECUTION_PHRASE
      const executionEnabled = isSauExecutionEnabled()

      let executionSnapshot: SauPublishSnapshot | undefined
      let externalActionAdmissionRef: string | undefined
      if (wantsExecution && executionEnabled && executeSau) {
        const admissionDecision = await externalActionAdmission.admit({
          requestId: `sau:${authorization.id}`,
          ticketId: governanceTicketId,
          actorId: "dcos-operator",
          bridgeId: "sau-publish",
          effect: "external_publish",
          resourceRef: `publish://${approval.platform}/${approval.accountAlias}/${approval.fingerprint}`,
          approvedPolicyRef: externalActionPolicyRef,
        })
        if (!admissionDecision.allowed) {
          throw new PublishGateServiceError(
            403,
            "external-action-admission-denied",
            `P4 external-action admission denied: ${admissionDecision.code}`,
          )
        }
        externalActionAdmissionRef = admissionDecision.admissionRef
        try {
          executionSnapshot = await executeSau(
            buildSauUploadArgs(draftFromApproval(approval)),
          )
        } catch (error) {
          if (error instanceof SauExecutorError) {
            throw new PublishGateServiceError(
              503,
              "sau-executor-unavailable",
              error.message,
            )
          }
          throw error
        }
      }

      authorization.status = "consumed"
      authorization.consumedAt = timestamp

      if (executionSnapshot) {
        authorization.execution = executionSnapshot
        store.events.push(makeEvent(createId, {
          approvalId: approval.id,
          authorizationId: authorization.id,
          type: "authorization.consumed-executed",
          actor: "dcos-operator",
          at: executionSnapshot.completedAt,
          detail: executionSnapshot.exitCode === 0
            ? "sau-executed-success"
            : `sau-execution-failed-exit-${executionSnapshot.exitCode}`,
        }))

        if (executionSnapshot.exitCode !== 0) {
          return {
            next: store,
            result: {
              ok: false,
              error: new PublishGateServiceError(
                502,
                "sau-execution-failed",
                "sau 真实发布进程非零退出。",
              ),
            },
          }
        }

        return {
          next: store,
          result: {
            ok: true,
            value: {
              status: "published",
              approvalId: approval.id,
              authorizationId: authorization.id,
              consumedAt: timestamp,
              executed: true,
              externalActionAdmissionRef: externalActionAdmissionRef!,
              publishResult: executionSnapshot,
            },
          },
        }
      }

      store.events.push(makeEvent(createId, {
        approvalId: approval.id,
        authorizationId: authorization.id,
        type: "authorization.consumed-noop",
        actor: "dcos-operator",
        at: timestamp,
      }))
      return {
        next: store,
        result: {
          ok: true,
          value: {
            status: "gate-passed-no-execution",
            approvalId: approval.id,
            authorizationId: authorization.id,
            consumedAt: timestamp,
            executed: false,
          },
        },
      }
    })

    if (!mutation.ok) throw mutation.error
    return mutation.value
  }

  return { list, create, review, authorize, redeem }
}
