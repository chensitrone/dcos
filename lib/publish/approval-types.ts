import type { NormalizedPublishDraft } from "@/lib/publish/draft"
import type { PublishImageCheck } from "@/lib/publish/types"

export type PublishApprovalStatus = "pending_review" | "approved" | "rejected" | "superseded"
export type PublishAuthorizationStatus = "issued" | "consumed" | "expired" | "revoked"
export type PublishGateEventType =
  | "approval.requested"
  | "approval.approved"
  | "approval.rejected"
  | "approval.superseded"
  | "authorization.issued"
  | "authorization.revoked"
  | "authorization.expired"
  | "authorization.consumed-noop"
  | "authorization.consumed-executed"

export type CreatePublishApprovalRequest = NormalizedPublishDraft
export type PublishApprovalSnapshot = Pick<NormalizedPublishDraft, "title" | "note" | "images" | "tags"> & {
  imageChecks: PublishImageCheck[]
}

export type PublishApproval = {
  id: string
  taskId: string
  status: PublishApprovalStatus
  platform: "xiaohongshu"
  contentType: "note"
  accountAlias: string
  fingerprint: string
  snapshot: PublishApprovalSnapshot
  requestedBy: "dcos-operator"
  requestedAt: string
  reviewedBy?: "censorate"
  reviewedAt?: string
  rejectionReason?: string
  supersededAt?: string
}

export type PublishAuthorization = {
  id: string
  approvalId: string
  fingerprint: string
  platform: "xiaohongshu"
  accountAlias: string
  action: "gate-noop-consume"
  tokenHash: string
  status: PublishAuthorizationStatus
  issuedAt: string
  expiresAt: string
  consumedAt?: string
  revokedAt?: string
  revokeReason?: string
  execution?: SauPublishSnapshot
}

export type PublishGateEvent = {
  id: string
  approvalId: string
  authorizationId?: string
  type: PublishGateEventType
  actor: "dcos-operator" | "censorate" | "system"
  at: string
  detail?: string
}

export type PublishApprovalStoreFile = {
  schemaVersion: 1
  approvals: PublishApproval[]
  authorizations: PublishAuthorization[]
  events: PublishGateEvent[]
}

export type PublicPublishAuthorization = Omit<PublishAuthorization, "tokenHash">
export type PublishApprovalView = {
  approval: PublishApproval
  authorizations: PublicPublishAuthorization[]
}

export type ReviewPublishApprovalRequest =
  | { action: "approve" }
  | { action: "reject"; reason: string }

export type AuthorizePublishApprovalRequest = { confirmation: string }
export type SauPublishSnapshot = {
  executable: string
  args: string[]
  exitCode: number
  stdout: string
  stderr: string
  startedAt: string
  completedAt: string
}

export type RedeemPublishAuthorizationRequest = {
  token: string
  imperialApproval?: string
  governanceTicketId?: string
  externalActionPolicyRef?: string
}

export type PublishGateNoExecutionPass = {
  status: "gate-passed-no-execution"
  approvalId: string
  authorizationId: string
  consumedAt: string
  executed: false
}

export type PublishGateExecutionPass = {
  status: "published"
  approvalId: string
  authorizationId: string
  consumedAt: string
  executed: true
  externalActionAdmissionRef: string
  publishResult: SauPublishSnapshot
}

export type PublishGatePass = PublishGateNoExecutionPass | PublishGateExecutionPass
