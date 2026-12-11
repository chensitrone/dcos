import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { promises as fs, rmSync } from "node:fs"
import path from "node:path"

import { withFileLock } from "@/lib/mcp-bridge/governance"

export const AGENT_IDENTITY_TOKEN_PREFIX = "dcos_id_v1"

export type BridgeToolCapabilityName =
  | "dcos_list_unblocked_tasks"
  | "dcos_claim_task"
  | "dcos_write_memory_inbox"
  | "dcos_submit_review"

export type AgentCapability =
  | "tasks:read"
  | "tasks:claim"
  | "memory:write_inbox"
  | "reviews:submit"
  | BridgeToolCapabilityName
  | "*"

export interface ScopedAgentIdentityClaims {
  tokenId: string
  actorId: string
  role: string
  instanceId: string
  capabilities: string[]
  issuedAt: number
  expiresAt: number
}

export interface IssueAgentIdentityTokenInput {
  tokenId?: string
  actorId: string
  role: string
  instanceId?: string
  capabilities?: readonly string[]
  /**
   * Least-privilege guard: wildcard `"*"` capability is forbidden by default and only
   * permitted when controlled administrative tooling explicitly sets `allowWildcardCapability: true`.
   */
  allowWildcardCapability?: boolean
  issuedAt?: number | Date
  expiresAt?: number | Date
  ttlMs?: number
}

export interface AgentTokenRevocationTarget {
  tokenId?: string
  actorId?: string
  instanceId?: string
  reason?: string
}

export interface RevokedIdentityRecord {
  revokedTokens: string[]
  revokedActors: string[]
  revokedInstances: string[]
  updatedAt: string
}

export interface RevocationPathOptions {
  revocationsPath?: string
  boardPath?: string
  repoRoot?: string
}

const DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000 // 1 hour
const MAX_CLOCK_SKEW_MS = 60 * 1000
const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/

const EXECUTOR_ROLE_ALIASES = new Set(["executor", "gongbu", "works", "工部"])
const REVIEWER_ROLE_ALIASES = new Set(["yushitai", "reviewer", "censorate", "御史台"])

export const TOOL_CAPABILITY_EQUIVALENTS: Record<BridgeToolCapabilityName, readonly string[]> = {
  dcos_list_unblocked_tasks: ["tasks:read", "dcos_list_unblocked_tasks"],
  dcos_claim_task: ["tasks:claim", "dcos_claim_task"],
  dcos_write_memory_inbox: ["memory:write_inbox", "dcos_write_memory_inbox"],
  dcos_submit_review: ["reviews:submit", "dcos_submit_review"],
}

// Process-local fast-path sets combined with a shared persistent revocation file on disk.
const inMemoryRevokedTokenIds = new Set<string>()
const inMemoryRevokedActorIds = new Set<string>()
const inMemoryRevokedInstanceIds = new Set<string>()
const touchedRevocationFiles = new Set<string>()

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function assertNonEmptyClean(value: unknown, field: string, maxLen = 120): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${field}: expected non-empty string.`)
  }
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen || FORBIDDEN_CHARS.test(trimmed)) {
    throw new Error(`Invalid ${field}: empty, too long, or contains control characters.`)
  }
  return trimmed
}

function toEpochMs(value: number | Date | undefined, fallbackMs: number): number {
  if (value === undefined) return fallbackMs
  const ms = value instanceof Date ? value.getTime() : value
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    throw new Error("Invalid timestamp in agent identity claims.")
  }
  return Math.floor(ms)
}

function computeHmacSignature(signingInput: string, signingSecret: string): Buffer {
  return createHmac("sha256", signingSecret).update(signingInput, "utf8").digest()
}

export function defaultCapabilitiesForRole(role: string): string[] {
  const normalized = role.trim().toLowerCase()
  if (EXECUTOR_ROLE_ALIASES.has(normalized)) {
    return ["tasks:read", "tasks:claim", "memory:write_inbox"]
  }
  if (REVIEWER_ROLE_ALIASES.has(normalized)) {
    return ["tasks:read", "reviews:submit", "memory:write_inbox"]
  }
  return ["tasks:read", "memory:write_inbox"]
}

/**
 * Issues an HMAC-SHA256 signed Scoped Agent Identity Token (`dcos_id_v1.<claimsB64Url>.<sigB64Url>`).
 */
export function issueAgentIdentityToken(
  input: IssueAgentIdentityTokenInput,
  signingSecret: string,
): { token: string; claims: ScopedAgentIdentityClaims } {
  const secret = assertNonEmptyClean(signingSecret, "signingSecret", 512)
  const actorId = assertNonEmptyClean(input.actorId, "actorId", 80)
  const role = assertNonEmptyClean(input.role, "role", 80)
  const tokenId =
    input.tokenId !== undefined
      ? assertNonEmptyClean(input.tokenId, "tokenId", 120)
      : `agt_${randomUUID()}`
  const instanceId =
    input.instanceId !== undefined
      ? assertNonEmptyClean(input.instanceId, "instanceId", 120)
      : `inst_${randomUUID().slice(0, 12)}`

  const rawCaps = input.capabilities ?? defaultCapabilitiesForRole(role)
  if (!Array.isArray(rawCaps)) {
    throw new Error("Invalid capabilities: must be an array of capability strings.")
  }
  const capabilities = [
    ...new Set(rawCaps.map((cap, idx) => assertNonEmptyClean(cap, `capabilities[${idx}]`, 80))),
  ]
  if (capabilities.includes("*") && input.allowWildcardCapability !== true) {
    throw new Error(
      "Wildcard capability '*' is forbidden by default under least-privilege policy; pass allowWildcardCapability: true only in controlled administrative scripts.",
    )
  }

  const issuedAt = toEpochMs(input.issuedAt, Date.now())
  const ttlMs = input.ttlMs ?? DEFAULT_TOKEN_TTL_MS
  const expiresAt = toEpochMs(input.expiresAt, issuedAt + ttlMs)
  if (expiresAt <= issuedAt) {
    throw new Error("Invalid token lifetime: expiresAt must be greater than issuedAt.")
  }

  const claims: ScopedAgentIdentityClaims = {
    tokenId,
    actorId,
    role,
    instanceId,
    capabilities,
    issuedAt,
    expiresAt,
  }

  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")
  const signingInput = `${AGENT_IDENTITY_TOKEN_PREFIX}.${payloadB64}`
  const sigB64 = computeHmacSignature(signingInput, secret).toString("base64url")
  return {
    token: `${signingInput}.${sigB64}`,
    claims,
  }
}

/**
 * Resolves the shared cross-process persistent revocation file path.
 * Priority:
 * 1. Explicit `options.revocationsPath`
 * 2. `process.env.DCOS_IDENTITY_REVOCATIONS_PATH`
 * 3. Alongside `boardPath` when `boardPath` is in an isolated workspace/demo/temp directory
 * 4. `<repoRoot>/.data/identity-revocations.json` (gitignored runtime state directory)
 */
export function resolveRevocationsPath(options?: RevocationPathOptions): string {
  if (options?.revocationsPath?.trim()) {
    return path.resolve(options.revocationsPath.trim())
  }
  if (process.env.DCOS_IDENTITY_REVOCATIONS_PATH?.trim()) {
    return path.resolve(process.env.DCOS_IDENTITY_REVOCATIONS_PATH.trim())
  }
  const repoRoot = path.resolve(options?.repoRoot ?? process.env.DCOS_REPO_ROOT ?? process.cwd())
  const rawBoardPath = options?.boardPath?.trim() || process.env.DCOS_BOARD_PATH?.trim()
  if (rawBoardPath) {
    const resolvedBoardDir = path.dirname(path.resolve(rawBoardPath))
    const trackedRepoDataDir = path.resolve(repoRoot, "data")
    if (resolvedBoardDir !== trackedRepoDataDir) {
      return path.join(resolvedBoardDir, "identity-revocations.json")
    }
  }
  return path.join(repoRoot, ".data", "identity-revocations.json")
}

export class RevocationStoreError extends Error {
  readonly code = "REVOCATION_STORE_UNAVAILABLE" as const

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "RevocationStoreError"
  }
}

async function assertValidRevocationParentPath(filePath: string): Promise<void> {
  let current = path.dirname(path.resolve(filePath))
  for (let depth = 0; depth < 32; depth++) {
    try {
      const stat = await fs.stat(current)
      if (!stat.isDirectory()) {
        throw new RevocationStoreError(
          `吊销存储父路径非法（非目录）：${current}；Fail-Closed 拒绝放行。`,
        )
      }
      return
    } catch (error) {
      if (error instanceof RevocationStoreError) throw error
      const code = errorCode(error)
      if (code === "ENOENT") {
        const parent = path.dirname(current)
        if (parent === current) return
        current = parent
        continue
      }
      throw new RevocationStoreError(
        `吊销存储目录不可访问（${code ?? "UNKNOWN"}）：${current}；Fail-Closed 拒绝放行。`,
        { cause: error },
      )
    }
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

async function readRevocationFileUnlocked(filePath: string): Promise<RevokedIdentityRecord> {
  const resolved = path.resolve(filePath)
  let raw: string
  try {
    raw = await fs.readFile(resolved, "utf8")
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") {
      await assertValidRevocationParentPath(resolved)
      return {
        revokedTokens: [],
        revokedActors: [],
        revokedInstances: [],
        updatedAt: new Date().toISOString(),
      }
    }
    throw new RevocationStoreError(
      `读取吊销存储失败（${code ?? "IO_ERROR"}）：${resolved}；Fail-Closed 拒绝放行。`,
      { cause: error },
    )
  }

  if (!raw.trim()) {
    throw new RevocationStoreError(
      `吊销存储文件为空或已损坏：${resolved}；Fail-Closed 拒绝放行。`,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new RevocationStoreError(
      `吊销存储 JSON 解析失败（文件损坏）：${resolved}；Fail-Closed 拒绝放行。`,
      { cause },
    )
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RevocationStoreError(
      `吊销存储顶层结构非法（必须为 JSON 对象）：${resolved}；Fail-Closed 拒绝放行。`,
    )
  }

  const record = parsed as Record<string, unknown>
  const hasAnyList =
    "revokedTokens" in record || "revokedActors" in record || "revokedInstances" in record
  if (!hasAnyList) {
    throw new RevocationStoreError(
      `吊销存储缺少必需吊销列表字段：${resolved}；Fail-Closed 拒绝放行。`,
    )
  }

  if (
    ("revokedTokens" in record && !isStringArray(record.revokedTokens)) ||
    ("revokedActors" in record && !isStringArray(record.revokedActors)) ||
    ("revokedInstances" in record && !isStringArray(record.revokedInstances))
  ) {
    throw new RevocationStoreError(
      `吊销存储列表字段类型损坏（必须为字符串数组）：${resolved}；Fail-Closed 拒绝放行。`,
    )
  }

  return {
    revokedTokens: (record.revokedTokens as string[] | undefined) ?? [],
    revokedActors: (record.revokedActors as string[] | undefined) ?? [],
    revokedInstances: (record.revokedInstances as string[] | undefined) ?? [],
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date().toISOString(),
  }
}

async function persistRevocationDelta(
  resolvedPath: string,
  delta: { tokenId?: string; actorId?: string; instanceId?: string },
): Promise<void> {
  touchedRevocationFiles.add(resolvedPath)
  await withFileLock(resolvedPath, async () => {
    const current = await readRevocationFileUnlocked(resolvedPath)
    const tokens = new Set(current.revokedTokens)
    const actors = new Set(current.revokedActors.map((a) => a.toLowerCase()))
    const instances = new Set(current.revokedInstances)
    if (delta.tokenId) tokens.add(delta.tokenId)
    if (delta.actorId) actors.add(delta.actorId)
    if (delta.instanceId) instances.add(delta.instanceId)
    const next: RevokedIdentityRecord = {
      revokedTokens: [...tokens],
      revokedActors: [...actors],
      revokedInstances: [...instances],
      updatedAt: new Date().toISOString(),
    }
    await fs.mkdir(path.dirname(resolvedPath), { recursive: true })
    const tmp = path.join(
      path.dirname(resolvedPath),
      `.${path.basename(resolvedPath)}.${randomUUID()}.tmp`,
    )
    try {
      await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
      await fs.rename(tmp, resolvedPath)
    } finally {
      await fs.unlink(tmp).catch(() => undefined)
    }
  })
}

/**
 * Revokes an agent credential immediately by `tokenId`, `actorId`, `instanceId`, or raw identifier string.
 * Always writes to the shared lock-protected persistent revocation file so multi-process MCP/HTTP workers
 * observe revocations immediately.
 */
export async function revokeAgentToken(
  target: string | AgentTokenRevocationTarget,
  options?: RevocationPathOptions,
): Promise<{
  revokedTokenId?: string
  revokedActorId?: string
  revokedInstanceId?: string
  revocationsPath: string
}> {
  let revokedTokenId: string | undefined
  let revokedActorId: string | undefined
  let revokedInstanceId: string | undefined

  if (typeof target === "string") {
    const cleaned = assertNonEmptyClean(target, "revocationTarget", 120)
    revokedTokenId = cleaned
    revokedActorId = cleaned.toLowerCase()
    inMemoryRevokedTokenIds.add(cleaned)
    inMemoryRevokedActorIds.add(cleaned.toLowerCase())
  } else if (target && typeof target === "object") {
    if (target.tokenId !== undefined && target.tokenId.trim() !== "") {
      revokedTokenId = assertNonEmptyClean(target.tokenId, "tokenId", 120)
      inMemoryRevokedTokenIds.add(revokedTokenId)
    }
    if (target.actorId !== undefined && target.actorId.trim() !== "") {
      revokedActorId = assertNonEmptyClean(target.actorId, "actorId", 80).toLowerCase()
      inMemoryRevokedActorIds.add(revokedActorId)
    }
    if (target.instanceId !== undefined && target.instanceId.trim() !== "") {
      revokedInstanceId = assertNonEmptyClean(target.instanceId, "instanceId", 120)
      inMemoryRevokedInstanceIds.add(revokedInstanceId)
    }
    if (!revokedTokenId && !revokedActorId && !revokedInstanceId) {
      throw new Error(
        "revokeAgentToken requires at least a non-empty tokenId, actorId, or instanceId.",
      )
    }
  } else {
    throw new Error("Invalid revocation target.")
  }

  const resolvedPath = resolveRevocationsPath(options)
  await persistRevocationDelta(resolvedPath, {
    tokenId: revokedTokenId,
    actorId: revokedActorId,
    instanceId: revokedInstanceId,
  })

  return { revokedTokenId, revokedActorId, revokedInstanceId, revocationsPath: resolvedPath }
}

/**
 * Revokes an entire agent runtime instance (`instanceId`) across all processes via the shared revocation store.
 */
export async function revokeAgentInstance(
  instanceId: string,
  options?: RevocationPathOptions,
): Promise<{ revokedInstanceId: string; revocationsPath: string }> {
  const cleanedInstanceId = assertNonEmptyClean(instanceId, "instanceId", 120)
  inMemoryRevokedInstanceIds.add(cleanedInstanceId)
  const resolvedPath = resolveRevocationsPath(options)
  await persistRevocationDelta(resolvedPath, { instanceId: cleanedInstanceId })
  return { revokedInstanceId: cleanedInstanceId, revocationsPath: resolvedPath }
}

export function clearRevokedAgentTokens(options?: RevocationPathOptions): void {
  inMemoryRevokedTokenIds.clear()
  inMemoryRevokedActorIds.clear()
  inMemoryRevokedInstanceIds.clear()
  for (const file of touchedRevocationFiles) {
    try {
      rmSync(file, { force: true })
    } catch {
      // Ignore cleanup errors on already-removed temp directories.
    }
  }
  touchedRevocationFiles.clear()
  if (options?.revocationsPath) {
    try {
      rmSync(path.resolve(options.revocationsPath), { force: true })
    } catch {
      // Ignore
    }
  }
}

export async function isAgentIdentityRevoked(
  claims: { tokenId?: string; actorId: string; instanceId?: string },
  options?: RevocationPathOptions,
): Promise<{ revoked: boolean; by?: "tokenId" | "actorId" | "instanceId" }> {
  // Always validate and read the shared persistent revocation store first so corrupt or
  // inaccessible revocation storage fails closed consistently across all processes.
  const resolvedPath = resolveRevocationsPath(options)
  const record = await readRevocationFileUnlocked(resolvedPath)

  const normalizedActor = claims.actorId.trim().toLowerCase()
  if (
    claims.tokenId &&
    (inMemoryRevokedTokenIds.has(claims.tokenId) || record.revokedTokens.includes(claims.tokenId))
  ) {
    return { revoked: true, by: "tokenId" }
  }
  if (
    inMemoryRevokedActorIds.has(normalizedActor) ||
    record.revokedActors.some((actor) => actor.trim().toLowerCase() === normalizedActor)
  ) {
    return { revoked: true, by: "actorId" }
  }
  if (
    claims.instanceId &&
    (inMemoryRevokedInstanceIds.has(claims.instanceId) ||
      record.revokedInstances.includes(claims.instanceId))
  ) {
    return { revoked: true, by: "instanceId" }
  }

  return { revoked: false }
}

export function hasCapabilityForTool(
  capabilities: readonly string[],
  toolName: BridgeToolCapabilityName,
): boolean {
  if (capabilities.includes("*")) return true
  const accepted = TOOL_CAPABILITY_EQUIVALENTS[toolName]
  return accepted.some((cap) => capabilities.includes(cap))
}

export type VerifyAgentIdentityResult =
  | { ok: true; claims: ScopedAgentIdentityClaims }
  | {
      ok: false
      reasonCode:
        | "IDENTITY_CONFIG_MISSING"
        | "REVOCATION_STORE_UNAVAILABLE"
        | "AUTH_DENIED"
        | "TOKEN_EXPIRED"
        | "TOKEN_REVOKED"
        | "INSTANCE_MISMATCH"
        | "CAPABILITY_FORBIDDEN"
      message: string
    }

export async function verifyAgentIdentityToken(
  rawToken: unknown,
  options: {
    signingSecret: string
    expectedActorId?: string
    expectedRole?: string
    expectedInstanceId?: string
    claimedInstanceId?: string
    requiredTool?: BridgeToolCapabilityName
    now?: () => Date
    revocationsPath?: string
    boardPath?: string
    repoRoot?: string
  },
): Promise<VerifyAgentIdentityResult> {
  const secret = options.signingSecret?.trim()
  if (!secret) {
    return {
      ok: false,
      reasonCode: "IDENTITY_CONFIG_MISSING",
      message:
        "严格身份校验已生效，但未配置签名密钥 DCOS_IDENTITY_SIGNING_SECRET；禁止静默回退到自报 role/actorId，拒绝执行请求。",
    }
  }

  if (typeof rawToken !== "string" || !rawToken.trim()) {
    return {
      ok: false,
      reasonCode: "AUTH_DENIED",
      message: "严格身份模式已启用：缺少签名身份令牌（identityToken）。",
    }
  }

  const parts = rawToken.trim().split(".")
  if (parts.length !== 3 || parts[0] !== AGENT_IDENTITY_TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return {
      ok: false,
      reasonCode: "AUTH_DENIED",
      message: "身份令牌格式非法（需为 dcos_id_v1.<claims>.<signature>）。",
    }
  }

  const [, payloadB64, sigB64] = parts
  const signingInput = `${AGENT_IDENTITY_TOKEN_PREFIX}.${payloadB64}`
  const expectedSig = computeHmacSignature(signingInput, secret)
  let providedSig: Buffer
  try {
    providedSig = Buffer.from(sigB64, "base64url")
  } catch {
    return { ok: false, reasonCode: "AUTH_DENIED", message: "身份令牌签名编码非法。" }
  }

  if (
    providedSig.length !== expectedSig.length ||
    !timingSafeEqual(providedSig, expectedSig)
  ) {
    return {
      ok: false,
      reasonCode: "AUTH_DENIED",
      message: "身份令牌 HMAC-SHA256 签名校验失败，拒绝伪造或被篡改的凭据。",
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"))
  } catch {
    return { ok: false, reasonCode: "AUTH_DENIED", message: "身份令牌载荷 JSON 解析失败。" }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reasonCode: "AUTH_DENIED", message: "身份令牌载荷结构非法。" }
  }

  const rec = parsed as Record<string, unknown>
  if (
    typeof rec.tokenId !== "string" ||
    !rec.tokenId.trim() ||
    FORBIDDEN_CHARS.test(rec.tokenId) ||
    typeof rec.actorId !== "string" ||
    !rec.actorId.trim() ||
    FORBIDDEN_CHARS.test(rec.actorId) ||
    typeof rec.role !== "string" ||
    !rec.role.trim() ||
    FORBIDDEN_CHARS.test(rec.role) ||
    typeof rec.instanceId !== "string" ||
    !rec.instanceId.trim() ||
    FORBIDDEN_CHARS.test(rec.instanceId) ||
    !Array.isArray(rec.capabilities) ||
    !rec.capabilities.every((c) => typeof c === "string" && c.trim().length > 0) ||
    typeof rec.issuedAt !== "number" ||
    !Number.isFinite(rec.issuedAt) ||
    typeof rec.expiresAt !== "number" ||
    !Number.isFinite(rec.expiresAt) ||
    rec.expiresAt <= rec.issuedAt
  ) {
    return {
      ok: false,
      reasonCode: "AUTH_DENIED",
      message: "身份令牌缺少必需声明字段（tokenId/actorId/role/instanceId/capabilities/issuedAt/expiresAt）。",
    }
  }

  const claims: ScopedAgentIdentityClaims = {
    tokenId: rec.tokenId.trim(),
    actorId: rec.actorId.trim(),
    role: rec.role.trim(),
    instanceId: rec.instanceId.trim(),
    capabilities: (rec.capabilities as string[]).map((c) => c.trim()),
    issuedAt: rec.issuedAt,
    expiresAt: rec.expiresAt,
  }

  const nowMs = (options.now ?? (() => new Date()))().getTime()
  if (claims.issuedAt > nowMs + MAX_CLOCK_SKEW_MS) {
    return {
      ok: false,
      reasonCode: "AUTH_DENIED",
      message: `身份令牌签发时间异常超前（tokenId=${claims.tokenId}）。`,
    }
  }

  if (nowMs >= claims.expiresAt) {
    return {
      ok: false,
      reasonCode: "TOKEN_EXPIRED",
      message: `身份令牌已过期（tokenId=${claims.tokenId}, actorId=${claims.actorId}）。`,
    }
  }

  let revStatus: { revoked: boolean; by?: "tokenId" | "actorId" | "instanceId" }
  try {
    revStatus = await isAgentIdentityRevoked(claims, {
      revocationsPath: options.revocationsPath,
      boardPath: options.boardPath,
      repoRoot: options.repoRoot,
    })
  } catch (error) {
    if (error instanceof RevocationStoreError) {
      return {
        ok: false,
        reasonCode: "REVOCATION_STORE_UNAVAILABLE",
        message: error.message,
      }
    }
    throw error
  }
  if (revStatus.revoked) {
    return {
      ok: false,
      reasonCode: "TOKEN_REVOKED",
      message: `身份令牌已被吊销（by=${revStatus.by}, tokenId=${claims.tokenId}, actorId=${claims.actorId}, instanceId=${claims.instanceId}）。`,
    }
  }

  if (
    options.expectedInstanceId !== undefined &&
    options.expectedInstanceId.trim() !== "" &&
    claims.instanceId !== options.expectedInstanceId.trim()
  ) {
    return {
      ok: false,
      reasonCode: "INSTANCE_MISMATCH",
      message: `令牌绑定实例「${claims.instanceId}」与当前受控实例「${options.expectedInstanceId.trim()}」（DCOS_BRIDGE_INSTANCE_ID）不匹配，拒绝跨实例凭据复用。`,
    }
  }

  if (
    options.claimedInstanceId !== undefined &&
    options.claimedInstanceId.trim() !== "" &&
    claims.instanceId !== options.claimedInstanceId.trim()
  ) {
    return {
      ok: false,
      reasonCode: "INSTANCE_MISMATCH",
      message: `请求声明的 instanceId「${options.claimedInstanceId.trim()}」与签名令牌绑定实例「${claims.instanceId}」不一致。`,
    }
  }

  if (
    options.expectedActorId !== undefined &&
    claims.actorId.toLowerCase() !== options.expectedActorId.trim().toLowerCase()
  ) {
    return {
      ok: false,
      reasonCode: "AUTH_DENIED",
      message: `声明的 actorId「${options.expectedActorId}」与签名令牌绑定主体「${claims.actorId}」不一致，拒绝身份冒用。`,
    }
  }

  if (
    options.expectedRole !== undefined &&
    claims.role.toLowerCase() !== options.expectedRole.trim().toLowerCase()
  ) {
    return {
      ok: false,
      reasonCode: "AUTH_DENIED",
      message: `声明的 role「${options.expectedRole}」与签名令牌绑定角色「${claims.role}」不一致，拒绝越权伪造角色。`,
    }
  }

  if (options.requiredTool && !hasCapabilityForTool(claims.capabilities, options.requiredTool)) {
    return {
      ok: false,
      reasonCode: "CAPABILITY_FORBIDDEN",
      message: `身份令牌（tokenId=${claims.tokenId}, role=${claims.role}）未授予执行 ${options.requiredTool} 所需的 capability。`,
    }
  }

  return { ok: true, claims }
}

export interface StrictIdentityPolicyOptions {
  nodeEnv?: string
  requireVerifiedIdentity?: boolean
  allowInsecureLegacyIdentity?: boolean
  signingSecret?: string
}

export interface StrictIdentityPolicyResolution {
  strict: boolean
  forcedByProduction: boolean
  downgradeIgnored: boolean
  signingSecretConfigured: boolean
}

/**
 * Resolves strict identity verification policy directly at the identity layer.
 * In `NODE_ENV === "production"`, strict verification is unconditionally forced:
 * `DCOS_REQUIRE_VERIFIED_IDENTITY=false` and `DCOS_ALLOW_INSECURE_LEGACY_IDENTITY=true`
 * are ignored (fail-closed).
 */
export function resolveStrictIdentityPolicy(
  options: StrictIdentityPolicyOptions = {},
): StrictIdentityPolicyResolution {
  const nodeEnv = (options.nodeEnv ?? process.env.NODE_ENV ?? "").trim().toLowerCase()
  const isProduction = nodeEnv === "production"
  const envRequireFalse =
    process.env.DCOS_REQUIRE_VERIFIED_IDENTITY?.trim().toLowerCase() === "false"
  const envAllowLegacy =
    process.env.DCOS_ALLOW_INSECURE_LEGACY_IDENTITY?.trim().toLowerCase() === "true"
  const requestedDowngrade =
    options.requireVerifiedIdentity === false ||
    options.allowInsecureLegacyIdentity === true ||
    envRequireFalse ||
    envAllowLegacy
  const secret = (options.signingSecret ?? process.env.DCOS_IDENTITY_SIGNING_SECRET ?? "").trim()

  if (isProduction) {
    return {
      strict: true,
      forcedByProduction: true,
      downgradeIgnored: requestedDowngrade,
      signingSecretConfigured: secret.length > 0,
    }
  }

  const strict =
    options.requireVerifiedIdentity === true ||
    process.env.DCOS_REQUIRE_VERIFIED_IDENTITY?.trim().toLowerCase() === "true" ||
    secret.length > 0
  return {
    strict: requestedDowngrade && options.requireVerifiedIdentity !== true ? false : strict,
    forcedByProduction: false,
    downgradeIgnored: false,
    signingSecretConfigured: secret.length > 0,
  }
}
