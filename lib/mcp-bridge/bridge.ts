import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

import { isReadyToClaim, toIsoSecondsBeijing } from "@/lib/court-board"
import {
  buildThinContextIndex,
  type BridgeContextMode,
  type ThinContextIndex,
} from "@/lib/context-index"
import { validateTransition } from "@/lib/court-board-state"
import {
  appendBridgeHold,
  computeBoardResourceHash,
  computeFileContentHash,
  computeTaskResourceHash,
  evaluateWritePolicy,
  matchProtectedGovernancePath,
  PROTECTED_GOVERNANCE_PATHS,
  readBridgeHolds,
  resolveHoldsPath,
  updateBridgeHold,
  withFileLock,
  type BridgeHoldRecord,
} from "@/lib/mcp-bridge/governance"
import {
  clearRevokedAgentTokens,
  defaultCapabilitiesForRole,
  hasCapabilityForTool,
  isAgentIdentityRevoked,
  issueAgentIdentityToken,
  resolveRevocationsPath,
  RevocationStoreError,
  revokeAgentInstance,
  revokeAgentToken,
  verifyAgentIdentityToken,
  type AgentCapability,
  type AgentTokenRevocationTarget,
  type BridgeToolCapabilityName,
  type IssueAgentIdentityTokenInput,
  type RevocationPathOptions,
  type ScopedAgentIdentityClaims,
} from "@/lib/mcp-bridge/identity"
import {
  formatRejectionReason,
  REJECTION_REASON_OPTIONS,
  type RejectionReasonCode,
} from "@/lib/review/rejection-taxonomy"
import {
  buildReworkMeter,
  countPriorReturnRounds,
  formatReworkMeterLine,
  resolveMaxReviewRounds,
  type ReworkMeterReading,
} from "@/lib/review/rework-meter"
import type {
  Comment,
  CourtBoardItem,
  CourtBoardReviewFinding,
  CourtBoardReviewSummary,
  CourtBoardStatus,
} from "@/lib/types"

export {
  clearRevokedAgentTokens,
  defaultCapabilitiesForRole,
  hasCapabilityForTool,
  isAgentIdentityRevoked,
  issueAgentIdentityToken,
  matchProtectedGovernancePath,
  PROTECTED_GOVERNANCE_PATHS,
  resolveRevocationsPath,
  RevocationStoreError,
  revokeAgentInstance,
  revokeAgentToken,
  verifyAgentIdentityToken,
  type AgentCapability,
  type AgentTokenRevocationTarget,
  type BridgeToolCapabilityName,
  type IssueAgentIdentityTokenInput,
  type RevocationPathOptions,
  type ScopedAgentIdentityClaims,
}

export type DcosBridgeErrorCode =
  | "IDENTITY_CONFIG_INVALID"
  | "IDENTITY_CONFIG_MISSING"
  | "REVOCATION_STORE_UNAVAILABLE"
  | "AUTH_DENIED"
  | "TOKEN_EXPIRED"
  | "TOKEN_REVOKED"
  | "INSTANCE_MISMATCH"
  | "CAPABILITY_FORBIDDEN"
  | "ROLE_FORBIDDEN"
  | "SELF_REVIEW_FORBIDDEN"
  | "PATH_FORBIDDEN"
  | "GOVERNANCE_SELF_PROTECTION"
  | "INVALID_ARGUMENT"
  | "TASK_NOT_FOUND"
  | "TASK_NOT_CLAIMABLE"
  | "INVALID_REVIEW_PAYLOAD"
  | "STATE_CONFLICT"
  | "RESOURCE_DRIFT_CONFLICT"
  | "HOLD_NOT_FOUND"
  | "HOLD_ALREADY_RESOLVED"
  | "HUMAN_APPROVAL_REQUIRED"
  | "REWORK_LIMIT_EXCEEDED"

export class DcosBridgeError extends Error {
  readonly code: DcosBridgeErrorCode

  constructor(code: DcosBridgeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "DcosBridgeError"
    this.code = code
  }
}

export interface DcosBridgeConfig {
  repoRoot?: string
  boardPath?: string
  backupDir?: string
  memoryInboxDir?: string
  holdsPath?: string
  escalateTools?: readonly string[]
  pinnedRole?: string
  pinnedActorId?: string
  identitySigningSecret?: string
  requireVerifiedIdentity?: boolean
  allowInsecureLegacyIdentity?: boolean
  isOfficialBridgeEntrypoint?: boolean
  demoMode?: boolean
  multiInstanceMode?: boolean
  expectedInstanceId?: string
  sessionIdentityToken?: string
  revocationsPath?: string
  maxReviewRounds?: number
  defaultContextMode?: BridgeContextMode
  now?: () => Date
}

export interface ResolvedBridgeConfig {
  repoRoot: string
  boardPath: string
  backupDir: string
  memoryInboxDir: string
  holdsPath: string
  escalateTools?: readonly string[]
  pinnedRole?: string
  pinnedActorId?: string
  identitySigningSecret?: string
  requireVerifiedIdentity: boolean
  allowInsecureLegacyIdentity: boolean
  isOfficialBridgeEntrypoint: boolean
  isDemoWorkspace: boolean
  multiInstanceMode: boolean
  expectedInstanceId?: string
  sessionIdentityToken?: string
  revocationsPath: string
  maxReviewRounds: number
  defaultContextMode: BridgeContextMode
  now: () => Date
}

function parseEnvBoolean(raw: string | undefined): boolean {
  if (!raw) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === "true" || normalized === "1" || normalized === "yes"
}

function isPathInsideDemoSandbox(candidatePath: string, repoRoot: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath)
  const resolvedRepo = path.resolve(repoRoot)
  // Explicitly forbid treating real `<repoRoot>/data` or `<repoRoot>/.data` as demo sandbox!
  for (const protectedRuntimeDir of [
    path.join(resolvedRepo, "data"),
    path.join(resolvedRepo, ".data"),
  ]) {
    if (
      resolvedCandidate === protectedRuntimeDir ||
      resolvedCandidate.startsWith(`${protectedRuntimeDir}${path.sep}`)
    ) {
      return false
    }
  }
  const segments = resolvedCandidate.split(path.sep)
  return segments.some((seg) => seg.toLowerCase() === ".demo-data")
}

export function resolveBridgeConfig(config: DcosBridgeConfig = {}): ResolvedBridgeConfig {
  const isProduction = process.env.NODE_ENV === "production"
  const repoRoot = path.resolve(config.repoRoot ?? process.env.DCOS_REPO_ROOT ?? process.cwd())
  const boardPath = path.resolve(
    config.boardPath ?? process.env.DCOS_BOARD_PATH ?? path.join(repoRoot, "data", "court_board.json"),
  )
  const boardInDemoSandbox = isPathInsideDemoSandbox(boardPath, repoRoot)
  const backupDir = path.resolve(
    config.backupDir ?? path.join(path.dirname(boardPath), "backups"),
  )
  const memoryInboxDir = path.resolve(
    config.memoryInboxDir ??
      process.env.DCOS_MEMORY_INBOX_DIR ??
      (boardInDemoSandbox
        ? path.join(path.dirname(boardPath), "memory-inbox")
        : path.join(repoRoot, "memory", "inbox")),
  )
  const holdsPath = resolveHoldsPath(boardPath, config.holdsPath)
  const pinnedRole = (config.pinnedRole ?? process.env.DCOS_BRIDGE_PINNED_ROLE)?.trim() || undefined
  const pinnedActorId = (config.pinnedActorId ?? process.env.DCOS_BRIDGE_PINNED_ACTOR_ID)?.trim() || undefined
  const identitySigningSecret =
    (config.identitySigningSecret ?? process.env.DCOS_IDENTITY_SIGNING_SECRET)?.trim() || undefined
  const allowInsecureLegacyIdentity =
    config.allowInsecureLegacyIdentity ?? parseEnvBoolean(process.env.DCOS_ALLOW_INSECURE_LEGACY_IDENTITY)
  const isOfficialBridgeEntrypoint = Boolean(config.isOfficialBridgeEntrypoint)

  const demoFlagRequested = config.demoMode === true || parseEnvBoolean(process.env.DCOS_DEMO_MODE)
  const hasAnyDemoMarker = demoFlagRequested || boardInDemoSandbox
  const explicitRequireVerified =
    config.requireVerifiedIdentity ??
    (process.env.DCOS_REQUIRE_VERIFIED_IDENTITY !== undefined &&
    process.env.DCOS_REQUIRE_VERIFIED_IDENTITY.trim() !== ""
      ? parseEnvBoolean(process.env.DCOS_REQUIRE_VERIFIED_IDENTITY)
      : undefined)

  // P1 Production Non-Downgrade Gate:
  // In `NODE_ENV === "production"`, unconditionally forbid `allowInsecureLegacyIdentity: true`,
  // `requireVerifiedIdentity: false`, and any Demo mode / `.demo-data` bypass attempt.
  if (isProduction) {
    if (allowInsecureLegacyIdentity) {
      throw new DcosBridgeError(
        "IDENTITY_CONFIG_INVALID",
        "生产环境（NODE_ENV=production）严禁启用 DCOS_ALLOW_INSECURE_LEGACY_IDENTITY，拒绝降级严格身份校验。",
      )
    }
    if (explicitRequireVerified === false) {
      throw new DcosBridgeError(
        "IDENTITY_CONFIG_INVALID",
        "生产环境（NODE_ENV=production）严禁关闭严格身份校验（DCOS_REQUIRE_VERIFIED_IDENTITY=false）。",
      )
    }
    if (hasAnyDemoMarker) {
      throw new DcosBridgeError(
        "IDENTITY_CONFIG_INVALID",
        "生产环境（NODE_ENV=production）严禁通过 DCOS_DEMO_MODE 或 .demo-data 沙箱标记绕过生产写保护。",
      )
    }
  }

  // Non-production Demo Sandbox Isolation Gate:
  // `DCOS_DEMO_MODE` is strictly confined to `.demo-data/` paths and may NEVER target real `data/` or `.data/`.
  if (demoFlagRequested) {
    const holdsInDemoSandbox = isPathInsideDemoSandbox(holdsPath, repoRoot)
    const inboxInDemoSandbox = isPathInsideDemoSandbox(memoryInboxDir, repoRoot)
    if (!boardInDemoSandbox || !holdsInDemoSandbox || !inboxInDemoSandbox) {
      throw new DcosBridgeError(
        "IDENTITY_CONFIG_INVALID",
        "DCOS_DEMO_MODE 仅允许在隔离的 .demo-data/ 沙箱目录内生效，严禁指向正式 data/ 或 .data/ 运行态路径。",
      )
    }
  }

  const isDemoWorkspace = !isProduction && boardInDemoSandbox

  // L2.2 Multi-Instance Boundary Gate:
  // When `DCOS_MULTI_INSTANCE=true`, `DCOS_BRIDGE_INSTANCE_ID` (`expectedInstanceId`) is mandatory.
  const multiInstanceMode =
    config.multiInstanceMode ?? parseEnvBoolean(process.env.DCOS_MULTI_INSTANCE)
  const expectedInstanceId =
    (config.expectedInstanceId ?? process.env.DCOS_BRIDGE_INSTANCE_ID)?.trim() || undefined
  if (multiInstanceMode && !expectedInstanceId) {
    throw new DcosBridgeError(
      "IDENTITY_CONFIG_INVALID",
      "多实例模式已启用（DCOS_MULTI_INSTANCE=true），必须显式配置唯一的 DCOS_BRIDGE_INSTANCE_ID；拒绝无实例绑定的启动或写入。",
    )
  }

  // L2.1 default strict enforcement:
  const defaultStrictByEnvironment =
    isProduction ||
    (!isDemoWorkspace &&
      !allowInsecureLegacyIdentity &&
      (isOfficialBridgeEntrypoint || process.env.NODE_ENV !== "test"))

  const requireVerifiedIdentity = isProduction
    ? true
    : (explicitRequireVerified ?? defaultStrictByEnvironment)
  const sessionIdentityToken =
    (config.sessionIdentityToken ?? process.env.DCOS_AGENT_IDENTITY_TOKEN)?.trim() || undefined
  const revocationsPath = resolveRevocationsPath({
    revocationsPath: config.revocationsPath,
    boardPath,
    repoRoot,
  })
  return {
    repoRoot,
    boardPath,
    backupDir,
    memoryInboxDir,
    holdsPath,
    escalateTools: config.escalateTools,
    pinnedRole,
    pinnedActorId,
    identitySigningSecret,
    requireVerifiedIdentity,
    allowInsecureLegacyIdentity,
    isOfficialBridgeEntrypoint,
    isDemoWorkspace,
    multiInstanceMode,
    expectedInstanceId,
    sessionIdentityToken,
    revocationsPath,
    maxReviewRounds: resolveMaxReviewRounds(config.maxReviewRounds),
    defaultContextMode:
      config.defaultContextMode ??
      (process.env.DCOS_HARNESS_MODE?.trim().toLowerCase() === "thin" ? "thin" : "full"),
    now: config.now ?? (() => new Date()),
  }
}

const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/
const MAX_ACTOR_LENGTH = 80
const MAX_TASK_ID_LENGTH = 100
const MAX_CONTENT_LENGTH = 50_000
const BACKUP_KEEP = 10

export const EXECUTOR_ROLES = new Set(["executor", "gongbu", "works", "工部"])
export const REVIEWER_ROLES = new Set(["yushitai", "reviewer", "censorate", "御史台"])
const OTHER_ALLOWED_ROLES = new Set([
  "ops",
  "chancellor",
  "zhongshu",
  "secretariat",
  "中书令",
  "hanlin",
  "翰林院",
  "strategist",
  "军机处",
])
const ALL_ALLOWED_ROLES = new Set([...EXECUTOR_ROLES, ...REVIEWER_ROLES, ...OTHER_ALLOWED_ROLES])

const VALID_REASON_CODES = new Set<RejectionReasonCode>(REJECTION_REASON_OPTIONS.map((opt) => opt.code))
const VALID_SEVERITIES = new Set<CourtBoardReviewFinding["severity"]>(["critical", "high", "medium", "low"])

export interface ActorContext {
  role: string
  normalizedRole: string
  actorId: string
  verifiedClaims?: ScopedAgentIdentityClaims
}

interface InternalExecutionContext {
  bypassHold?: boolean
  humanApprovedHold?: {
    actor: { role: string; actorId: string }
    verifiedIdentity?: { tokenId: string; instanceId: string }
  }
}

function assertCleanString(value: unknown, fieldName: string, maxLen: number, code: DcosBridgeErrorCode): string {
  if (typeof value !== "string") {
    throw new DcosBridgeError(code, `缺少或非法字段 ${fieldName}：必须为非空字符串。`)
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new DcosBridgeError(code, `字段 ${fieldName} 不能为空。`)
  }
  if (trimmed.length > maxLen) {
    throw new DcosBridgeError(code, `字段 ${fieldName} 超过长度上限（${maxLen}）。`)
  }
  if (FORBIDDEN_CHARS.test(trimmed)) {
    throw new DcosBridgeError(code, `字段 ${fieldName} 包含非法控制字符或替换字符。`)
  }
  return trimmed
}

export function assertActorContext(
  input: { role?: unknown; actorId?: unknown },
  resolved?: Pick<ResolvedBridgeConfig, "pinnedRole" | "pinnedActorId">,
): ActorContext {
  const role = assertCleanString(input.role, "role", MAX_ACTOR_LENGTH, "AUTH_DENIED")
  const actorId = assertCleanString(input.actorId, "actorId", MAX_ACTOR_LENGTH, "AUTH_DENIED")
  const normalizedRole = role.toLowerCase()
  if (!ALL_ALLOWED_ROLES.has(normalizedRole)) {
    throw new DcosBridgeError(
      "AUTH_DENIED",
      `未授权的 role「${role}」；Fail-Closed 默认拒绝。`,
    )
  }
  const pinnedRole = resolved?.pinnedRole?.trim().toLowerCase()
  if (pinnedRole && normalizedRole !== pinnedRole) {
    throw new DcosBridgeError(
      "AUTH_DENIED",
      `会话已锁定角色「${resolved?.pinnedRole}」，拒绝冒用 role「${role}」。`,
    )
  }
  const pinnedActorId = resolved?.pinnedActorId?.trim().toLowerCase()
  if (pinnedActorId && actorId.toLowerCase() !== pinnedActorId) {
    throw new DcosBridgeError(
      "AUTH_DENIED",
      `会话已锁定执行主体「${resolved?.pinnedActorId}」，拒绝冒用 actorId「${actorId}」。`,
    )
  }
  return { role, normalizedRole, actorId }
}

async function verifyBridgeActorContext(
  input: { role?: unknown; actorId?: unknown; instanceId?: unknown; identityToken?: unknown },
  resolved: ResolvedBridgeConfig,
  requiredTool: BridgeToolCapabilityName,
  internal?: InternalExecutionContext,
): Promise<ActorContext> {
  if (resolved.requireVerifiedIdentity && !resolved.identitySigningSecret) {
    throw new DcosBridgeError(
      "IDENTITY_CONFIG_MISSING",
      "严格身份校验已启用，但缺少签名密钥 DCOS_IDENTITY_SIGNING_SECRET；禁止回退到自报 role/actorId，拒绝执行操作。",
    )
  }

  const actor = assertActorContext(input, resolved)

  if (internal?.humanApprovedHold) {
    const heldActor = internal.humanApprovedHold.actor
    if (
      actor.role.toLowerCase() !== heldActor.role.trim().toLowerCase() ||
      actor.actorId.toLowerCase() !== heldActor.actorId.trim().toLowerCase()
    ) {
      throw new DcosBridgeError(
        "AUTH_DENIED",
        "Hold 放行执行时禁止篡改原始调用主体（role / actorId）。",
      )
    }
    let revCheck: { revoked: boolean; by?: "tokenId" | "actorId" | "instanceId" }
    try {
      revCheck = await isAgentIdentityRevoked(
        {
          tokenId: internal.humanApprovedHold.verifiedIdentity?.tokenId,
          actorId: actor.actorId,
          instanceId: internal.humanApprovedHold.verifiedIdentity?.instanceId,
        },
        {
          revocationsPath: resolved.revocationsPath,
          boardPath: resolved.boardPath,
          repoRoot: resolved.repoRoot,
        },
      )
    } catch (error) {
      if (error instanceof RevocationStoreError) {
        throw new DcosBridgeError("REVOCATION_STORE_UNAVAILABLE", error.message, { cause: error })
      }
      throw error
    }
    if (revCheck.revoked) {
      throw new DcosBridgeError(
        "TOKEN_REVOKED",
        `原始调用主体凭据已被吊销（by=${revCheck.by}, actorId=${actor.actorId}），拒绝放行该 Hold 操作。`,
      )
    }
    return actor
  }

  const suppliedToken =
    input.identityToken !== undefined && input.identityToken !== null && input.identityToken !== ""
      ? input.identityToken
      : resolved.sessionIdentityToken

  const strictMode =
    resolved.requireVerifiedIdentity ||
    Boolean(resolved.identitySigningSecret) ||
    suppliedToken !== undefined

  if (!strictMode) {
    return actor
  }

  if (!resolved.identitySigningSecret) {
    throw new DcosBridgeError(
      "IDENTITY_CONFIG_MISSING",
      "严格身份校验已默认启用，但缺少签名密钥 DCOS_IDENTITY_SIGNING_SECRET；禁止回退到自报 role/actorId，拒绝执行操作。",
    )
  }

  const claimedInstanceId =
    typeof input.instanceId === "string" && input.instanceId.trim() !== ""
      ? assertCleanString(input.instanceId, "instanceId", 120, "AUTH_DENIED")
      : undefined

  const verified = await verifyAgentIdentityToken(suppliedToken, {
    signingSecret: resolved.identitySigningSecret,
    expectedActorId: actor.actorId,
    expectedRole: actor.role,
    expectedInstanceId: resolved.expectedInstanceId,
    claimedInstanceId,
    requiredTool,
    now: resolved.now,
    revocationsPath: resolved.revocationsPath,
    boardPath: resolved.boardPath,
    repoRoot: resolved.repoRoot,
  })

  if (!verified.ok) {
    throw new DcosBridgeError(verified.reasonCode, verified.message)
  }

  return {
    ...actor,
    verifiedClaims: verified.claims,
  }
}

/**
 * Governance Self-Protection hard gate:
 * Blocks any ordinary agent (`executor`, `reviewer`, `ops`, `strategist`, etc.) from modifying,
 * overwriting, or redirecting Bridge writes onto protected governance files (`lib/mcp-bridge/**`,
 * `SECURITY.md`, `.github/workflows/**`, `data/rules.json`, `data/principles.json`, etc.).
 * Only an explicit call carrying `VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF` (backed by isolated
 * `DCOS_HUMAN_SIGNOFF_TOKEN`) may pass this boundary.
 */
export function assertGovernanceSelfProtection(
  candidatePath: string,
  options: {
    repoRoot: string
    baseDir?: string
    actor?: { role: string; actorId: string }
    humanApproval?: VerifiedBridgeHumanApprovalAuth | null
  },
): void {
  const match = matchProtectedGovernancePath(candidatePath, {
    repoRoot: options.repoRoot,
    baseDir: options.baseDir,
  })
  if (!match.protected) return

  if (options.humanApproval && options.humanApproval.proof === VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF) {
    return
  }

  const actorTag = options.actor ? `${options.actor.role}/${options.actor.actorId}` : "agent"
  throw new DcosBridgeError(
    "GOVERNANCE_SELF_PROTECTION",
    `治理规则自保护硬拦截：主体「${actorTag}」无权修改或覆盖受保护治理资源「${match.normalizedRepoPath}」（命中规则 ${match.matchedPattern}）。普通 Agent 一律禁止自改治理内核或 CI 门禁。`,
  )
}

export async function dcosGuardProtectedMutation(
  input: {
    role?: unknown
    actorId?: unknown
    identityToken?: unknown
    targetPath?: unknown
  },
  config: DcosBridgeConfig = {},
  humanApproval?: VerifiedBridgeHumanApprovalAuth | null,
): Promise<{ decision: "allow"; normalizedTarget: string }> {
  const resolved = resolveBridgeConfig(config)
  const targetPath = assertCleanString(input.targetPath, "targetPath", 300, "INVALID_ARGUMENT")
  const actor = humanApproval
    ? undefined
    : await verifyBridgeActorContext(input, resolved, "dcos_write_memory_inbox")
  assertGovernanceSelfProtection(targetPath, {
    repoRoot: resolved.repoRoot,
    baseDir: resolved.memoryInboxDir,
    actor,
    humanApproval,
  })
  const resolvedCandidate = path.resolve(resolved.repoRoot, targetPath)
  const relToRepo = path.relative(resolved.repoRoot, resolvedCandidate).replace(/\\/g, "/")
  if (!relToRepo || relToRepo === ".." || relToRepo.startsWith("../") || path.isAbsolute(relToRepo)) {
    throw new DcosBridgeError("PATH_FORBIDDEN", `目标路径越出仓库根目录，拒绝写入：${targetPath}`)
  }
  return {
    decision: "allow",
    normalizedTarget: relToRepo,
  }
}

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i

function assertExpectedResourceHash(
  expectedRaw: unknown,
  actualHash: string | null,
  resourceLabel: string,
): void {
  if (expectedRaw === undefined || expectedRaw === null || expectedRaw === "") return
  if (typeof expectedRaw !== "string") {
    throw new DcosBridgeError("INVALID_ARGUMENT", "expectedResourceHash 必须是 64 位 SHA-256 字符串或 NEW。")
  }
  const expected = expectedRaw.trim()
  if (expected === "NEW") {
    if (actualHash !== null) {
      throw new DcosBridgeError(
        "RESOURCE_DRIFT_CONFLICT",
        `资源漂移冲突（${resourceLabel}）：预期新建资源，但目标已存在（actual=${actualHash.slice(0, 12)}）。`,
      )
    }
    return
  }
  if (!SHA256_HEX_PATTERN.test(expected)) {
    throw new DcosBridgeError("INVALID_ARGUMENT", "expectedResourceHash 格式非法（需 64 位十六进制 SHA-256）。")
  }
  if (actualHash === null || actualHash.toLowerCase() !== expected.toLowerCase()) {
    throw new DcosBridgeError(
      "RESOURCE_DRIFT_CONFLICT",
      `资源漂移冲突（${resourceLabel}）：写入前版本哈希不匹配（expected=${expected.slice(0, 12)}, actual=${actualHash ? actualHash.slice(0, 12) : "missing"}），请重新读取最新状态后再试。`,
    )
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

export async function readBoardItems(boardPath: string): Promise<CourtBoardItem[]> {
  try {
    const raw = await fs.readFile(boardPath, "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      throw new DcosBridgeError("STATE_CONFLICT", "court_board.json 顶层必须是数组。")
    }
    return structuredClone(parsed as CourtBoardItem[])
  } catch (cause) {
    if (cause instanceof DcosBridgeError) throw cause
    if (errorCode(cause) === "ENOENT") return []
    throw new DcosBridgeError("STATE_CONFLICT", "court_board.json 读取或解析失败。", { cause })
  }
}

async function rotateBackup(boardPath: string, backupDir: string): Promise<void> {
  try {
    await fs.access(boardPath)
    await fs.mkdir(backupDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const backupName = `court_board-${stamp}-${randomUUID()}.json`
    await fs.copyFile(boardPath, path.join(backupDir, backupName))
    const entries = (await fs.readdir(backupDir))
      .filter((name) => name.startsWith("court_board-") && name.endsWith(".json"))
      .sort()
    for (const stale of entries.slice(0, Math.max(0, entries.length - BACKUP_KEEP))) {
      await fs.unlink(path.join(backupDir, stale))
    }
  } catch {
    // Backup rotation is best-effort; atomic temp-rename is the primary integrity guarantee.
  }
}

export async function writeBoardItemsAtomic(
  boardPath: string,
  items: CourtBoardItem[],
  backupDir: string,
): Promise<void> {
  if (!Array.isArray(items)) {
    throw new DcosBridgeError("STATE_CONFLICT", "写入 court_board.json 的数据必须是数组。")
  }
  await fs.mkdir(path.dirname(boardPath), { recursive: true })
  await rotateBackup(boardPath, backupDir)
  const tempPath = path.join(path.dirname(boardPath), `.${path.basename(boardPath)}.${randomUUID()}.tmp`)
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(items, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
    await fs.rename(tempPath, boardPath)
  } finally {
    await fs.unlink(tempPath).catch(() => undefined)
  }
}

function resolveRequestedContextMode(
  raw: unknown,
  fallback: BridgeContextMode,
): BridgeContextMode {
  if (raw === undefined || raw === null || raw === "") return fallback
  if (raw === "thin" || raw === "full") return raw
  throw new DcosBridgeError(
    "INVALID_ARGUMENT",
    `非法的 contextMode「${String(raw)}」；仅允许 thin 或 full。`,
  )
}

function repoRelativeLabel(repoRoot: string, targetPath: string, fallback: string): string {
  const rel = path.relative(repoRoot, targetPath)
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return fallback
  return rel.replace(/\\/g, "/")
}

export interface ListUnblockedTasksInput {
  role?: unknown
  actorId?: unknown
  instanceId?: unknown
  identityToken?: unknown
  projectId?: unknown
  contextMode?: unknown
}

export interface UnblockedTaskSummary {
  id: string
  title: string
  projectId: string
  project?: CourtBoardItem["project"]
  convoyId?: string
  status: CourtBoardStatus
  toOfficialId: string
  blockedBy: string[]
  acceptanceCriteria: string
  nextAction?: string
  createdAt: string
  updatedAt: string
  resourceHash: string
  contextIndex?: ThinContextIndex
}

export async function dcosListUnblockedTasks(
  input: ListUnblockedTasksInput,
  config: DcosBridgeConfig = {},
): Promise<{
  decision: "allow"
  count: number
  boardHash: string
  contextMode: BridgeContextMode
  tasks: UnblockedTaskSummary[]
}> {
  const resolved = resolveBridgeConfig(config)
  await verifyBridgeActorContext(input, resolved, "dcos_list_unblocked_tasks")
  const contextMode = resolveRequestedContextMode(input.contextMode, resolved.defaultContextMode)
  const projectFilter =
    input.projectId !== undefined && input.projectId !== null && input.projectId !== ""
      ? assertCleanString(input.projectId, "projectId", MAX_TASK_ID_LENGTH, "INVALID_ARGUMENT")
      : null

  // Read-only zero-latency pass-through: no Hold queue, no write lock.
  const items = await readBoardItems(resolved.boardPath)
  const boardHash = computeBoardResourceHash(items)
  const boardFileLabel = repoRelativeLabel(resolved.repoRoot, resolved.boardPath, "data/court_board.json")
  const memoryInboxLabel = repoRelativeLabel(resolved.repoRoot, resolved.memoryInboxDir, "memory/inbox")
  const unblocked = items
    .filter((item) => isReadyToClaim(item, items) && !item.claimedBy)
    .filter((item) => !projectFilter || item.projectId === projectFilter)
    .map((item): UnblockedTaskSummary => {
      if (contextMode === "thin") {
        const contextIndex = buildThinContextIndex({
          taskId: item.id,
          projectId: item.projectId,
          boardFile: boardFileLabel,
          memoryInboxDir: memoryInboxLabel,
          commentsCount: item.comments?.length ?? 0,
          body: item.body,
        })
        return {
          id: item.id,
          title: item.title,
          projectId: item.projectId,
          project: item.project,
          convoyId: item.convoyId,
          status: item.status,
          toOfficialId: item.toOfficialId,
          blockedBy: item.blockedBy ?? [],
          acceptanceCriteria: contextIndex.summaryExcerpt ?? "",
          nextAction: item.nextAction,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          resourceHash: computeTaskResourceHash(item),
          contextIndex,
        }
      }
      return {
        id: item.id,
        title: item.title,
        projectId: item.projectId,
        project: item.project,
        convoyId: item.convoyId,
        status: item.status,
        toOfficialId: item.toOfficialId,
        blockedBy: item.blockedBy ?? [],
        acceptanceCriteria: item.body,
        nextAction: item.nextAction,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        resourceHash: computeTaskResourceHash(item),
      }
    })

  return { decision: "allow", count: unblocked.length, boardHash, contextMode, tasks: unblocked }
}

export interface ClaimTaskInput {
  role?: unknown
  actorId?: unknown
  instanceId?: unknown
  identityToken?: unknown
  taskId?: unknown
  expectedResourceHash?: unknown
  contextMode?: unknown
}

export interface ClaimTaskResult {
  decision: "allow" | "escalate"
  status?: "held"
  hold?: BridgeHoldRecord
  reason?: string
  task: CourtBoardItem
  claimedBy: string
  claimedAt: string
  resourceHash: string
  boardHash?: string
  meter?: ReworkMeterReading
  contextMode?: BridgeContextMode
  contextIndex?: ThinContextIndex
}

export async function dcosClaimTask(
  input: ClaimTaskInput,
  config: DcosBridgeConfig = {},
  internal?: InternalExecutionContext,
): Promise<ClaimTaskResult> {
  const resolved = resolveBridgeConfig(config)
  const actor = await verifyBridgeActorContext(input, resolved, "dcos_claim_task", internal)
  assertGovernanceSelfProtection(resolved.boardPath, { repoRoot: resolved.repoRoot, actor })
  assertGovernanceSelfProtection(resolved.holdsPath, { repoRoot: resolved.repoRoot, actor })
  if (!EXECUTOR_ROLES.has(actor.normalizedRole)) {
    throw new DcosBridgeError(
      "ROLE_FORBIDDEN",
      `角色「${actor.role}」无权领取执行任务；仅允许执行角色（工部 / executor）调用 dcos_claim_task。`,
    )
  }

  const taskId = assertCleanString(input.taskId, "taskId", MAX_TASK_ID_LENGTH, "INVALID_ARGUMENT")
  const contextMode = resolveRequestedContextMode(input.contextMode, resolved.defaultContextMode)

  return withFileLock(resolved.boardPath, async () => {
    const items = await readBoardItems(resolved.boardPath)
    const index = items.findIndex((candidate) => candidate.id === taskId)
    if (index < 0) {
      throw new DcosBridgeError("TASK_NOT_FOUND", `未找到任务「${taskId}」。`)
    }

    const current = items[index]
    if (current.claimedBy) {
      throw new DcosBridgeError(
        "TASK_NOT_CLAIMABLE",
        `任务「${taskId}」已被 ${current.claimedBy} 领取，禁止重复领单。`,
      )
    }
    if (!isReadyToClaim(current, items)) {
      throw new DcosBridgeError(
        "TASK_NOT_CLAIMABLE",
        `任务「${taskId}」当前不可领取（status=${current.status}，或存在未完成的 blockedBy 前置依赖）。`,
      )
    }

    const transitionError = validateTransition(current.status, "in_progress", current.comments)
    if (transitionError) {
      throw new DcosBridgeError("STATE_CONFLICT", transitionError)
    }

    const currentHash = computeTaskResourceHash(current)
    assertExpectedResourceHash(input.expectedResourceHash, currentHash, `task:${taskId}`)

    if (!internal?.bypassHold) {
      const policy = evaluateWritePolicy({
        toolName: "dcos_claim_task",
        escalateTools: resolved.escalateTools,
      })
      if (policy.decision === "escalate") {
        const hold = await appendBridgeHold(
          resolved.holdsPath,
          {
            toolName: "dcos_claim_task",
            actor: { role: actor.role, actorId: actor.actorId },
            ...(actor.verifiedClaims
              ? {
                  verifiedIdentity: {
                    tokenId: actor.verifiedClaims.tokenId,
                    instanceId: actor.verifiedClaims.instanceId,
                  },
                }
              : {}),
            args: { role: actor.role, actorId: actor.actorId, taskId },
            reason: policy.reason,
            resourceTarget: `court_board:${taskId}`,
            expectedResourceHash: currentHash,
          },
          resolved.now,
        )
        return {
          decision: "escalate",
          status: "held",
          hold,
          reason: policy.reason,
          task: current,
          claimedBy: "",
          claimedAt: "",
          resourceHash: currentHash,
        }
      }
    }

    const ts = toIsoSecondsBeijing(resolved.now())
    const claimComment: Comment = {
      ts,
      role: `${actor.role}/${actor.actorId}`,
      type: "汇报",
      body: `[MCP 领单] 执行者 ${actor.actorId}（${actor.role}）已领取任务「${current.title}」，进入执行阶段。`,
    }

    const updated: CourtBoardItem = {
      ...current,
      status: "in_progress",
      claimedBy: actor.actorId,
      claimedAt: ts,
      updatedAt: ts,
      comments: [...(current.comments ?? []), claimComment],
    }

    const nextItems = items.map((item, idx) => (idx === index ? updated : item))
    await writeBoardItemsAtomic(resolved.boardPath, nextItems, resolved.backupDir)

    const meter = buildReworkMeter({
      item: updated,
      now: resolved.now(),
      maxReviewRounds: resolved.maxReviewRounds,
    })

    const resourceHash = computeTaskResourceHash(updated)
    const boardHash = computeBoardResourceHash(nextItems)

    if (contextMode === "thin") {
      const contextIndex = buildThinContextIndex({
        taskId: updated.id,
        projectId: updated.projectId,
        boardFile: repoRelativeLabel(resolved.repoRoot, resolved.boardPath, "data/court_board.json"),
        memoryInboxDir: repoRelativeLabel(resolved.repoRoot, resolved.memoryInboxDir, "memory/inbox"),
        commentsCount: updated.comments?.length ?? 0,
        body: updated.body,
      })
      return {
        decision: "allow",
        task: {
          ...updated,
          body: contextIndex.summaryExcerpt ?? "",
          comments: updated.comments ? updated.comments.slice(-1) : [],
        },
        claimedBy: actor.actorId,
        claimedAt: ts,
        resourceHash,
        boardHash,
        meter,
        contextMode: "thin",
        contextIndex,
      }
    }

    return {
      decision: "allow",
      task: updated,
      claimedBy: actor.actorId,
      claimedAt: ts,
      resourceHash,
      boardHash,
      meter,
      contextMode: "full",
    }
  })
}

export interface WriteMemoryInboxInput {
  role?: unknown
  actorId?: unknown
  instanceId?: unknown
  identityToken?: unknown
  fileName?: unknown
  targetPath?: unknown
  title?: unknown
  content?: unknown
  source?: unknown
  recurrenceCount?: unknown
  suggestedApprovedFile?: unknown
  expectedResourceHash?: unknown
}

export interface WriteMemoryInboxResult {
  decision: "allow" | "escalate"
  status?: "held"
  hold?: BridgeHoldRecord
  reason?: string
  writtenPath: string
  fileName: string
  byteLength: number
  resourceHash: string
}

function assertSafeInboxFileName(rawPath: string, inboxDir: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes("\0") || FORBIDDEN_CHARS.test(trimmed)) {
    throw new DcosBridgeError("PATH_FORBIDDEN", "记忆草稿文件名非法或包含控制字符。")
  }

  const normalizedSlashes = trimmed.replace(/\\/g, "/")
  if (
    path.isAbsolute(trimmed) ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    normalizedSlashes.startsWith("/")
  ) {
    throw new DcosBridgeError("PATH_FORBIDDEN", `禁止使用绝对路径写入记忆：${trimmed}`)
  }

  const segments = normalizedSlashes.split("/").filter(Boolean)
  if (segments.some((seg) => seg === ".." || seg === ".")) {
    throw new DcosBridgeError("PATH_FORBIDDEN", `检测到路径穿越，拒绝写入：${trimmed}`)
  }
  if (segments.some((seg) => seg.toLowerCase() === "approved")) {
    throw new DcosBridgeError("PATH_FORBIDDEN", `严禁向 memory/approved/ 写入：${trimmed}`)
  }

  // Only allow flat markdown file names inside memory/inbox/ (no nested directories).
  if (segments.length !== 1 || normalizedSlashes.includes("/")) {
    throw new DcosBridgeError(
      "PATH_FORBIDDEN",
      `记忆草稿仅允许直接写入 memory/inbox/ 下的单层 .md 文件名，拒绝路径：${trimmed}`,
    )
  }

  const baseName = segments[0]
  if (!baseName.toLowerCase().endsWith(".md")) {
    throw new DcosBridgeError("PATH_FORBIDDEN", `记忆草稿必须为 .md 文件：${baseName}`)
  }

  const resolvedInbox = path.resolve(inboxDir)
  if (path.basename(resolvedInbox).toLowerCase() === "approved") {
    throw new DcosBridgeError("PATH_FORBIDDEN", "memoryInboxDir 配置指向 approved 目录，Fail-Closed 拒绝写入。")
  }

  const resolvedTarget = path.resolve(resolvedInbox, baseName)
  const relative = path.relative(resolvedInbox, resolvedTarget)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || relative.includes(path.sep)) {
    throw new DcosBridgeError("PATH_FORBIDDEN", `目标路径越界，拒绝写入：${trimmed}`)
  }

  const resolvedApproved = path.resolve(resolvedInbox, "..", "approved")
  const relToApproved = path.relative(resolvedApproved, resolvedTarget)
  if (relToApproved === "" || (!relToApproved.startsWith("..") && !path.isAbsolute(relToApproved))) {
    throw new DcosBridgeError("PATH_FORBIDDEN", "目标路径落入 memory/approved/，拒绝写入。")
  }

  return resolvedTarget
}

export async function dcosWriteMemoryInbox(
  input: WriteMemoryInboxInput,
  config: DcosBridgeConfig = {},
  internal?: InternalExecutionContext,
): Promise<WriteMemoryInboxResult> {
  const resolved = resolveBridgeConfig(config)
  const actor = await verifyBridgeActorContext(input, resolved, "dcos_write_memory_inbox", internal)
  assertGovernanceSelfProtection(resolved.memoryInboxDir, { repoRoot: resolved.repoRoot, actor })
  assertGovernanceSelfProtection(resolved.holdsPath, { repoRoot: resolved.repoRoot, actor })

  // If caller explicitly supplied targetPath (e.g. attempting memory/approved/x.md or protected governance files), validate and fail-closed.
  const rawName =
    input.targetPath !== undefined && input.targetPath !== null && input.targetPath !== ""
      ? assertCleanString(input.targetPath, "targetPath", 260, "PATH_FORBIDDEN")
      : assertCleanString(input.fileName, "fileName", 200, "INVALID_ARGUMENT")

  // Enforce Governance Self-Protection BEFORE generic inbox filename checks so attempts to overwrite
  // `SECURITY.md`, `lib/mcp-bridge/**`, `.github/workflows/**`, `data/rules.json`, etc. are explicitly flagged.
  assertGovernanceSelfProtection(rawName, {
    repoRoot: resolved.repoRoot,
    baseDir: resolved.memoryInboxDir,
    actor,
    humanApproval: null,
  })
  if (typeof input.fileName === "string" && input.fileName.trim() !== "") {
    assertGovernanceSelfProtection(input.fileName, {
      repoRoot: resolved.repoRoot,
      baseDir: resolved.memoryInboxDir,
      actor,
      humanApproval: null,
    })
  }

  const targetPath = assertSafeInboxFileName(rawName, resolved.memoryInboxDir)
  const content = assertCleanString(input.content, "content", MAX_CONTENT_LENGTH, "INVALID_ARGUMENT")
  const title =
    input.title !== undefined && input.title !== null && input.title !== ""
      ? assertCleanString(input.title, "title", 200, "INVALID_ARGUMENT")
      : path.basename(targetPath, ".md")
  const source =
    input.source !== undefined && input.source !== null && input.source !== ""
      ? assertCleanString(input.source, "source", 200, "INVALID_ARGUMENT")
      : `MCP (${actor.role}/${actor.actorId})`
  const suggestedApprovedFile =
    input.suggestedApprovedFile !== undefined &&
    input.suggestedApprovedFile !== null &&
    input.suggestedApprovedFile !== ""
      ? assertCleanString(input.suggestedApprovedFile, "suggestedApprovedFile", 120, "INVALID_ARGUMENT")
      : "待中书令裁定"

  const recurrenceCount =
    input.recurrenceCount === undefined
      ? 1
      : typeof input.recurrenceCount === "number" &&
          Number.isInteger(input.recurrenceCount) &&
          input.recurrenceCount >= 1
        ? input.recurrenceCount
        : (() => {
            throw new DcosBridgeError("INVALID_ARGUMENT", "recurrenceCount 必须是正整数。")
          })()

  await fs.mkdir(resolved.memoryInboxDir, { recursive: true })
  const realInbox = await fs.realpath(resolved.memoryInboxDir)
  if (path.basename(realInbox).toLowerCase() === "approved") {
    throw new DcosBridgeError("PATH_FORBIDDEN", "memory/inbox/ 真实路径指向 approved 目录，拒绝写入。")
  }

  return withFileLock(targetPath, async () => {
    const existingHash = await computeFileContentHash(targetPath)
    assertExpectedResourceHash(input.expectedResourceHash, existingHash, `memory_inbox:${path.basename(targetPath)}`)

    const isOverwrite = existingHash !== null
    if (!internal?.bypassHold) {
      const policy = evaluateWritePolicy({
        toolName: "dcos_write_memory_inbox",
        isOverwrite,
        reasonDetail: isOverwrite
          ? `目标记忆草稿 ${path.basename(targetPath)} 已存在，覆写操作进入 Hold 队列等待人工确认或改参。`
          : undefined,
        escalateTools: resolved.escalateTools,
      })
      if (policy.decision === "escalate") {
        const hold = await appendBridgeHold(
          resolved.holdsPath,
          {
            toolName: "dcos_write_memory_inbox",
            actor: { role: actor.role, actorId: actor.actorId },
            ...(actor.verifiedClaims
              ? {
                  verifiedIdentity: {
                    tokenId: actor.verifiedClaims.tokenId,
                    instanceId: actor.verifiedClaims.instanceId,
                  },
                }
              : {}),
            args: {
              role: actor.role,
              actorId: actor.actorId,
              fileName: path.basename(targetPath),
              title,
              content,
              source,
              recurrenceCount,
              suggestedApprovedFile,
            },
            reason: policy.reason,
            resourceTarget: `memory/inbox/${path.basename(targetPath)}`,
            expectedResourceHash: existingHash,
          },
          resolved.now,
        )
        return {
          decision: "escalate",
          status: "held",
          hold,
          reason: policy.reason,
          writtenPath: targetPath,
          fileName: path.basename(targetPath),
          byteLength: 0,
          resourceHash: existingHash ?? "",
        }
      }
    }

    const ts = toIsoSecondsBeijing(resolved.now())
    const dateOnly = ts.slice(0, 10)
    const markdown = [
      "---",
      `来源: ${JSON.stringify(source)}`,
      `复现次数: ${recurrenceCount}`,
      `建议归入: ${JSON.stringify(suggestedApprovedFile)}`,
      `写入角色: ${JSON.stringify(actor.role)}`,
      `写入者: ${JSON.stringify(actor.actorId)}`,
      `生成日期: ${dateOnly}`,
      "---",
      "",
      `# ${title}`,
      "",
      content.trimEnd(),
      "",
    ].join("\n")

    if (isOverwrite && internal?.bypassHold) {
      const tempPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`)
      try {
        await fs.writeFile(tempPath, markdown, { encoding: "utf8", flag: "wx" })
        await fs.rename(tempPath, targetPath)
      } finally {
        await fs.unlink(tempPath).catch(() => undefined)
      }
    } else {
      try {
        await fs.writeFile(targetPath, markdown, { encoding: "utf8", flag: "wx" })
      } catch (cause) {
        if (errorCode(cause) === "EEXIST") {
          throw new DcosBridgeError("STATE_CONFLICT", `目标记忆草稿已存在，拒绝覆盖：${path.basename(targetPath)}`)
        }
        throw new DcosBridgeError("STATE_CONFLICT", "写入 memory/inbox/ 草稿失败。", { cause })
      }
    }

    const nextHash = (await computeFileContentHash(targetPath)) ?? ""
    return {
      decision: "allow",
      writtenPath: targetPath,
      fileName: path.basename(targetPath),
      byteLength: Buffer.byteLength(markdown, "utf8"),
      resourceHash: nextHash,
    }
  })
}

export interface SubmitReviewInput {
  role?: unknown
  actorId?: unknown
  instanceId?: unknown
  identityToken?: unknown
  reviewerId?: unknown
  taskId?: unknown
  verdict?: unknown
  reasonCodes?: unknown
  findings?: unknown
  summary?: unknown
  expectedResourceHash?: unknown
}

export interface ValidatedReviewPayload {
  verdict: "PASS" | "REJECT"
  reasonCodes: RejectionReasonCode[]
  findings: CourtBoardReviewFinding[]
  summary?: string
}

export function validateReviewPayload(input: {
  verdict?: unknown
  reasonCodes?: unknown
  findings?: unknown
  summary?: unknown
}): ValidatedReviewPayload {
  if (input.verdict !== "PASS" && input.verdict !== "REJECT") {
    throw new DcosBridgeError("INVALID_REVIEW_PAYLOAD", "verdict 必须是 PASS 或 REJECT。")
  }

  const rawReasonCodes = input.reasonCodes ?? []
  if (!Array.isArray(rawReasonCodes)) {
    throw new DcosBridgeError("INVALID_REVIEW_PAYLOAD", "reasonCodes 必须是字符串数组。")
  }
  const reasonCodes: RejectionReasonCode[] = []
  for (const rawCode of rawReasonCodes) {
    if (typeof rawCode !== "string" || !VALID_REASON_CODES.has(rawCode as RejectionReasonCode)) {
      throw new DcosBridgeError(
        "INVALID_REVIEW_PAYLOAD",
        `非法驳回分类编码「${String(rawCode)}」；合法编码：${[...VALID_REASON_CODES].join(", ")}。`,
      )
    }
    const typed = rawCode as RejectionReasonCode
    if (!reasonCodes.includes(typed)) reasonCodes.push(typed)
  }

  if (input.verdict === "REJECT" && reasonCodes.length === 0) {
    throw new DcosBridgeError(
      "INVALID_REVIEW_PAYLOAD",
      "verdict 为 REJECT 时，reasonCodes 至少包含一个 rejection-taxonomy 编码。",
    )
  }
  if (input.verdict === "PASS" && reasonCodes.length > 0) {
    throw new DcosBridgeError(
      "INVALID_REVIEW_PAYLOAD",
      "verdict 为 PASS 时，reasonCodes 必须为空数组。",
    )
  }

  const rawFindings = input.findings ?? []
  if (!Array.isArray(rawFindings)) {
    throw new DcosBridgeError("INVALID_REVIEW_PAYLOAD", "findings 必须是数组。")
  }
  const findings: CourtBoardReviewFinding[] = rawFindings.map((entry, idx) => {
    if (!entry || typeof entry !== "object") {
      throw new DcosBridgeError("INVALID_REVIEW_PAYLOAD", `findings[${idx}] 必须是对象。`)
    }
    const record = entry as Record<string, unknown>
    const file = assertCleanString(record.file, `findings[${idx}].file`, 300, "INVALID_REVIEW_PAYLOAD")
    const issue = assertCleanString(record.issue, `findings[${idx}].issue`, 2000, "INVALID_REVIEW_PAYLOAD")
    const severity = record.severity
    if (typeof severity !== "string" || !VALID_SEVERITIES.has(severity as CourtBoardReviewFinding["severity"])) {
      throw new DcosBridgeError(
        "INVALID_REVIEW_PAYLOAD",
        `findings[${idx}].severity 非法；允许 critical/high/medium/low。`,
      )
    }
    let line: number | null = null
    if (record.line !== null && record.line !== undefined) {
      if (typeof record.line !== "number" || !Number.isInteger(record.line) || record.line < 1) {
        throw new DcosBridgeError(
          "INVALID_REVIEW_PAYLOAD",
          `findings[${idx}].line 必须是正整数或 null。`,
        )
      }
      line = record.line
    }
    return {
      file,
      line,
      severity: severity as CourtBoardReviewFinding["severity"],
      issue,
    }
  })

  const summary =
    input.summary !== undefined && input.summary !== null && input.summary !== ""
      ? assertCleanString(input.summary, "summary", 2000, "INVALID_REVIEW_PAYLOAD")
      : undefined

  return {
    verdict: input.verdict,
    reasonCodes,
    findings,
    summary,
  }
}

function buildReviewCommentBody(
  reviewerId: string,
  payload: ValidatedReviewPayload,
  meter?: ReworkMeterReading,
): string {
  const lines: string[] = []
  if (payload.verdict === "PASS") {
    lines.push(`【御史台只读审查：PASS（待人工最终确认）】`)
    lines.push(`审查人：${reviewerId}`)
    if (payload.summary) {
      lines.push(`摘要：${payload.summary}`)
    }
    lines.push("结案闸门：本结论仅完成御史台独立审查，任务已置为 needs_human 等待人工最终确认，未自动标为 DONE。")
  } else {
    lines.push(`【御史台只读审查：REJECT】`)
    lines.push(`审查人：${reviewerId}`)
    const primaryCode = payload.reasonCodes[0]
    const detail =
      payload.summary ??
      (payload.findings.length > 0
        ? payload.findings.map((f) => `${f.file}${f.line ? `:${f.line}` : ""} ${f.issue}`).join("；")
        : "存在未通过验收的问题")
    lines.push(formatRejectionReason(primaryCode, detail))
    lines.push(`驳回编码：${payload.reasonCodes.join(", ")}`)
    if (meter) {
      lines.push(formatReworkMeterLine(meter))
    }
  }

  if (payload.findings.length > 0) {
    lines.push("")
    lines.push("问题清单：")
    for (const finding of payload.findings) {
      const location = finding.line ? `${finding.file}:${finding.line}` : finding.file
      lines.push(`- [${finding.severity}] ${location} — ${finding.issue}`)
    }
  }

  return lines.join("\n")
}

export interface SubmitReviewResult {
  decision: "allow" | "escalate"
  status?: "held"
  hold?: BridgeHoldRecord
  reason?: string
  task: CourtBoardItem
  review: CourtBoardReviewSummary
  requiresHumanConfirmation: true
  resourceHash: string
  boardHash?: string
  meter?: ReworkMeterReading
}

export async function dcosSubmitReview(
  input: SubmitReviewInput,
  config: DcosBridgeConfig = {},
  internal?: InternalExecutionContext,
): Promise<SubmitReviewResult> {
  const resolved = resolveBridgeConfig(config)
  const actor = await verifyBridgeActorContext(input, resolved, "dcos_submit_review", internal)
  assertGovernanceSelfProtection(resolved.boardPath, { repoRoot: resolved.repoRoot, actor })
  assertGovernanceSelfProtection(resolved.holdsPath, { repoRoot: resolved.repoRoot, actor })
  if (!REVIEWER_ROLES.has(actor.normalizedRole)) {
    throw new DcosBridgeError(
      "ROLE_FORBIDDEN",
      `角色「${actor.role}」无权提交审查结论；仅允许御史台/审查角色（yushitai / reviewer）调用 dcos_submit_review。`,
    )
  }

  const reviewerId =
    input.reviewerId !== undefined && input.reviewerId !== null && input.reviewerId !== ""
      ? assertCleanString(input.reviewerId, "reviewerId", MAX_ACTOR_LENGTH, "AUTH_DENIED")
      : actor.actorId

  if (reviewerId.toLowerCase() !== actor.actorId.toLowerCase()) {
    throw new DcosBridgeError(
      "AUTH_DENIED",
      `reviewerId（${reviewerId}）与 actorId（${actor.actorId}）不一致，拒绝代签审查结论。`,
    )
  }

  const taskId = assertCleanString(input.taskId, "taskId", MAX_TASK_ID_LENGTH, "INVALID_ARGUMENT")
  const payload = validateReviewPayload(input)

  return withFileLock(resolved.boardPath, async () => {
    const items = await readBoardItems(resolved.boardPath)
    const index = items.findIndex((candidate) => candidate.id === taskId)
    if (index < 0) {
      throw new DcosBridgeError("TASK_NOT_FOUND", `未找到任务「${taskId}」。`)
    }

    const current = items[index]
    if (current.status === "done") {
      throw new DcosBridgeError("STATE_CONFLICT", `任务「${taskId}」已结案（done），不可重复写入审查结论。`)
    }
    if (current.status === "blocked") {
      throw new DcosBridgeError("STATE_CONFLICT", `任务「${taskId}」当前处于 blocked 状态，不可提交审查结论。`)
    }

    if (
      current.claimedBy &&
      current.claimedBy.trim().toLowerCase() === reviewerId.trim().toLowerCase()
    ) {
      throw new DcosBridgeError(
        "SELF_REVIEW_FORBIDDEN",
        `禁止自审：reviewerId（${reviewerId}）与任务领取人 claimedBy（${current.claimedBy}）相同（RULE-DONE-001 完成权分离）。`,
      )
    }

    const priorReturnRounds = countPriorReturnRounds(current.comments)
    if (payload.verdict === "REJECT" && priorReturnRounds >= resolved.maxReviewRounds) {
      throw new DcosBridgeError(
        "REWORK_LIMIT_EXCEEDED",
        `工单「${taskId}」已达到最大审校返工轮次上限（${priorReturnRounds}/${resolved.maxReviewRounds}），禁止继续 REJECT 打回返工，请升级人工接管处置。`,
      )
    }

    const nowDate = resolved.now()
    const ts = toIsoSecondsBeijing(nowDate)
    const meter = buildReworkMeter({
      item: current,
      now: nowDate,
      maxReviewRounds: resolved.maxReviewRounds,
      roundOverride: payload.verdict === "REJECT" ? priorReturnRounds + 1 : priorReturnRounds,
      findings: payload.findings,
    })
    const comment: Comment = {
      ts,
      role: "御史台",
      type: "审核",
      body: buildReviewCommentBody(reviewerId, payload, meter),
      verdict: payload.verdict === "PASS" ? "通过" : "打回",
    }

    // Human confirmation gate: PASS transitions to needs_human (NEVER auto-done).
    const nextStatus: CourtBoardStatus =
      payload.verdict === "PASS"
        ? "needs_human"
        : current.status === "needs_human"
          ? "open"
          : "in_progress"

    const nextComments = [...(current.comments ?? []), comment]
    const transitionError = validateTransition(current.status, nextStatus, nextComments)
    if (transitionError) {
      throw new DcosBridgeError("STATE_CONFLICT", transitionError)
    }

    const currentHash = computeTaskResourceHash(current)
    assertExpectedResourceHash(input.expectedResourceHash, currentHash, `task:${taskId}`)

    const review: CourtBoardReviewSummary = {
      verdict: payload.verdict,
      reasonCodes: payload.reasonCodes,
      findings: payload.findings,
      reviewerId,
      reviewedAt: ts,
      requiresHumanConfirmation: true,
    }

    // High-risk state changes: reviewing an unclaimed `open` task or re-reviewing an already `needs_human` item.
    const isHighRiskStateChange = current.status === "open" || current.status === "needs_human"
    if (!internal?.bypassHold) {
      const policy = evaluateWritePolicy({
        toolName: "dcos_submit_review",
        isHighRiskStateChange,
        reasonDetail: isHighRiskStateChange
          ? `工单 ${taskId} 当前状态为 ${current.status}，对其执行审查状态变更属于高危操作，已进入 Hold 队列等待人工确认或改参。`
          : undefined,
        escalateTools: resolved.escalateTools,
      })
      if (policy.decision === "escalate") {
        const hold = await appendBridgeHold(
          resolved.holdsPath,
          {
            toolName: "dcos_submit_review",
            actor: { role: actor.role, actorId: actor.actorId },
            ...(actor.verifiedClaims
              ? {
                  verifiedIdentity: {
                    tokenId: actor.verifiedClaims.tokenId,
                    instanceId: actor.verifiedClaims.instanceId,
                  },
                }
              : {}),
            args: {
              role: actor.role,
              actorId: actor.actorId,
              reviewerId,
              taskId,
              verdict: payload.verdict,
              reasonCodes: payload.reasonCodes,
              findings: payload.findings,
              ...(payload.summary !== undefined ? { summary: payload.summary } : {}),
            },
            reason: policy.reason,
            resourceTarget: `court_board:${taskId}`,
            expectedResourceHash: currentHash,
          },
          resolved.now,
        )
        return {
          decision: "escalate",
          status: "held",
          hold,
          reason: policy.reason,
          task: current,
          review,
          requiresHumanConfirmation: true,
          resourceHash: currentHash,
          meter,
        }
      }
    }

    const updated: CourtBoardItem = {
      ...current,
      status: nextStatus,
      updatedAt: ts,
      nextAction:
        payload.verdict === "PASS"
          ? "御史台只读审查通过，等待人工最终确认结案（DONE）。"
          : `御史台审查打回（${payload.reasonCodes.join(", ")}），请工部整改后重新提审。`,
      lastReview: review,
      comments: nextComments,
    }

    const nextItems = items.map((item, idx) => (idx === index ? updated : item))
    await writeBoardItemsAtomic(resolved.boardPath, nextItems, resolved.backupDir)

    return {
      decision: "allow",
      task: updated,
      review,
      requiresHumanConfirmation: true,
      resourceHash: computeTaskResourceHash(updated),
      boardHash: computeBoardResourceHash(nextItems),
      meter,
    }
  })
}

export const VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF = Symbol("dcos.verified.bridge.human.approval")

export interface VerifiedBridgeHumanApprovalAuth {
  readonly proof: typeof VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF
  readonly operatorLabel?: string
}

export async function listBridgeHolds(config: DcosBridgeConfig = {}): Promise<BridgeHoldRecord[]> {
  const resolved = resolveBridgeConfig(config)
  return readBridgeHolds(resolved.holdsPath)
}

export interface ResolveBridgeHoldInput {
  holdId: string
  action: "approve" | "reject"
  patchedArgs?: Record<string, unknown>
  note?: string
}

export async function resolveBridgeHold(
  input: ResolveBridgeHoldInput,
  auth: VerifiedBridgeHumanApprovalAuth | null | undefined,
  config: DcosBridgeConfig = {},
): Promise<{ hold: BridgeHoldRecord; executionResult?: unknown }> {
  if (!auth || auth.proof !== VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF) {
    throw new DcosBridgeError(
      "HUMAN_APPROVAL_REQUIRED",
      "Hold 队列放行/拒绝必须通过服务端独立的人类终审凭据（DCOS_HUMAN_SIGNOFF_TOKEN）校验。",
    )
  }

  const holdId = assertCleanString(input.holdId, "holdId", MAX_TASK_ID_LENGTH, "INVALID_ARGUMENT")
  if (input.action !== "approve" && input.action !== "reject") {
    throw new DcosBridgeError("INVALID_ARGUMENT", "action 必须是 approve 或 reject。")
  }

  const resolved = resolveBridgeConfig(config)
  const holds = await readBridgeHolds(resolved.holdsPath)
  const targetHold = holds.find((entry) => entry.holdId === holdId)
  if (!targetHold) {
    throw new DcosBridgeError("HOLD_NOT_FOUND", `未找到 Hold 记录「${holdId}」。`)
  }
  if (targetHold.status !== "pending_human") {
    throw new DcosBridgeError(
      "HOLD_ALREADY_RESOLVED",
      `Hold 记录「${holdId}」已处理（status=${targetHold.status}），不可重复执行。`,
    )
  }

  const operatorLabel = (auth.operatorLabel?.trim() || "中书令").slice(0, 60)
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 1000) : undefined
  const ts = toIsoSecondsBeijing(resolved.now())

  if (input.action === "reject") {
    const updatedHold = await updateBridgeHold(resolved.holdsPath, holdId, (current) => ({
      ...current,
      status: "rejected",
      updatedAt: ts,
      resolvedAt: ts,
      resolvedBy: operatorLabel,
      ...(note ? { resolutionNote: note } : {}),
    }))
    if (!updatedHold) {
      throw new DcosBridgeError("HOLD_NOT_FOUND", `未找到 Hold 记录「${holdId}」。`)
    }
    return { hold: updatedHold }
  }

  // Approve: merge optional patchedArgs over original args, force mandatory CAS hash check,
  // and re-run the ENTIRE tool handler (including all hard deny checks!).
  if (
    input.patchedArgs !== undefined &&
    (typeof input.patchedArgs !== "object" || input.patchedArgs === null || Array.isArray(input.patchedArgs))
  ) {
    throw new DcosBridgeError("INVALID_ARGUMENT", "patchedArgs 必须是 JSON 对象。")
  }

  if (input.patchedArgs) {
    const immutableHoldFields = [
      "role",
      "actorId",
      "instanceId",
      "reviewerId",
      "identityToken",
      "expectedResourceHash",
    ]
    const violatedFields = immutableHoldFields.filter((key) => key in input.patchedArgs!)
    if (violatedFields.length > 0) {
      throw new DcosBridgeError(
        "AUTH_DENIED",
        `Hold 改参越权拦截：禁止通过 patchedArgs 篡改不可变身份或版本哈希字段（${violatedFields.join(", ")}）。`,
      )
    }
  }

  const mergedArgs: Record<string, unknown> = {
    ...targetHold.args,
    ...(input.patchedArgs ?? {}),
    role: targetHold.actor.role,
    actorId: targetHold.actor.actorId,
    expectedResourceHash: targetHold.expectedResourceHash ?? "NEW",
  }

  const internalCtx: InternalExecutionContext = {
    bypassHold: true,
    humanApprovedHold: {
      actor: targetHold.actor,
      verifiedIdentity: targetHold.verifiedIdentity,
    },
  }

  let executionResult: unknown
  switch (targetHold.toolName) {
    case "dcos_claim_task":
      executionResult = await dcosClaimTask(mergedArgs, config, internalCtx)
      break
    case "dcos_write_memory_inbox":
      executionResult = await dcosWriteMemoryInbox(mergedArgs, config, internalCtx)
      break
    case "dcos_submit_review":
      executionResult = await dcosSubmitReview(mergedArgs, config, internalCtx)
      break
    default:
      throw new DcosBridgeError("INVALID_ARGUMENT", `不支持的 Hold 工具：${String(targetHold.toolName)}`)
  }

  const updatedHold = await updateBridgeHold(resolved.holdsPath, holdId, (current) => ({
    ...current,
    status: "approved",
    ...(input.patchedArgs ? { patchedArgs: input.patchedArgs } : {}),
    updatedAt: ts,
    resolvedAt: ts,
    resolvedBy: operatorLabel,
    ...(note ? { resolutionNote: note } : {}),
    resultSummary: `已由 ${operatorLabel} 放行执行完成（${targetHold.toolName}）。`,
  }))
  if (!updatedHold) {
    throw new DcosBridgeError("HOLD_NOT_FOUND", `未找到 Hold 记录「${holdId}」。`)
  }

  return { hold: updatedHold, executionResult }
}

