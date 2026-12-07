import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { promises as fs } from "node:fs"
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
  issuedAt?: number | Date
  expiresAt?: number | Date
  ttlMs?: number
}

export interface AgentTokenRevocationTarget {
  tokenId?: string
  actorId?: string
  reason?: string
}

export interface RevokedIdentityRecord {
  revokedTokens: string[]
  revokedActors: string[]
  updatedAt: string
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

// Process-local revocation sets (work immediately without filesystem setup, and combine with optional persistent revocation file).
const inMemoryRevokedTokenIds = new Set<string>()
const inMemoryRevokedActorIds = new Set<string>()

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

async function readRevocationFileUnlocked(filePath: string): Promise<RevokedIdentityRecord> {
  try {
    const raw = await fs.readFile(filePath, "utf8")
    const parsed = JSON.parse(raw) as Partial<RevokedIdentityRecord>
    return {
      revokedTokens: Array.isArray(parsed.revokedTokens)
        ? parsed.revokedTokens.filter((x): x is string => typeof x === "string")
        : [],
      revokedActors: Array.isArray(parsed.revokedActors)
        ? parsed.revokedActors.filter((x): x is string => typeof x === "string")
        : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { revokedTokens: [], revokedActors: [], updatedAt: new Date().toISOString() }
    }
    throw error
  }
}

/**
 * Revokes an agent credential immediately by `tokenId`, `actorId`, or raw identifier string.
 * Updates both the in-memory revocation table and (when `revocationsPath` is supplied) an atomic lock-protected file.
 */
export async function revokeAgentToken(
  target: string | AgentTokenRevocationTarget,
  options?: { revocationsPath?: string },
): Promise<{ revokedTokenId?: string; revokedActorId?: string }> {
  let revokedTokenId: string | undefined
  let revokedActorId: string | undefined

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
    if (!revokedTokenId && !revokedActorId) {
      throw new Error("revokeAgentToken requires at least a non-empty tokenId or actorId.")
    }
  } else {
    throw new Error("Invalid revocation target.")
  }

  if (options?.revocationsPath) {
    const resolvedPath = path.resolve(options.revocationsPath)
    await withFileLock(resolvedPath, async () => {
      const current = await readRevocationFileUnlocked(resolvedPath)
      const tokens = new Set(current.revokedTokens)
      const actors = new Set(current.revokedActors.map((a) => a.toLowerCase()))
      if (revokedTokenId) tokens.add(revokedTokenId)
      if (revokedActorId) actors.add(revokedActorId)
      const next: RevokedIdentityRecord = {
        revokedTokens: [...tokens],
        revokedActors: [...actors],
        updatedAt: new Date().toISOString(),
      }
      await fs.mkdir(path.dirname(resolvedPath), { recursive: true })
      const tmp = path.join(path.dirname(resolvedPath), `.${path.basename(resolvedPath)}.${randomUUID()}.tmp`)
      try {
        await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
        await fs.rename(tmp, resolvedPath)
      } finally {
        await fs.unlink(tmp).catch(() => undefined)
      }
    })
  }

  return { revokedTokenId, revokedActorId }
}

export function clearRevokedAgentTokens(): void {
  inMemoryRevokedTokenIds.clear()
  inMemoryRevokedActorIds.clear()
}

export async function isAgentIdentityRevoked(
  claims: Pick<ScopedAgentIdentityClaims, "tokenId" | "actorId">,
  options?: { revocationsPath?: string },
): Promise<{ revoked: boolean; by?: "tokenId" | "actorId" }> {
  const normalizedActor = claims.actorId.trim().toLowerCase()
  if (inMemoryRevokedTokenIds.has(claims.tokenId)) {
    return { revoked: true, by: "tokenId" }
  }
  if (inMemoryRevokedActorIds.has(normalizedActor)) {
    return { revoked: true, by: "actorId" }
  }

  if (options?.revocationsPath) {
    const record = await readRevocationFileUnlocked(path.resolve(options.revocationsPath))
    if (record.revokedTokens.includes(claims.tokenId)) {
      return { revoked: true, by: "tokenId" }
    }
    if (record.revokedActors.some((actor) => actor.trim().toLowerCase() === normalizedActor)) {
      return { revoked: true, by: "actorId" }
    }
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
      reasonCode: "AUTH_DENIED" | "TOKEN_EXPIRED" | "TOKEN_REVOKED" | "CAPABILITY_FORBIDDEN"
      message: string
    }

export async function verifyAgentIdentityToken(
  rawToken: unknown,
  options: {
    signingSecret: string
    expectedActorId?: string
    expectedRole?: string
    requiredTool?: BridgeToolCapabilityName
    now?: () => Date
    revocationsPath?: string
  },
): Promise<VerifyAgentIdentityResult> {
  const secret = options.signingSecret?.trim()
  if (!secret) {
    return {
      ok: false,
      reasonCode: "AUTH_DENIED",
      message: "未配置有效身份签名密钥（DCOS_IDENTITY_SIGNING_SECRET），Fail-Closed 拒绝认证。",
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

  const revStatus = await isAgentIdentityRevoked(claims, {
    revocationsPath: options.revocationsPath,
  })
  if (revStatus.revoked) {
    return {
      ok: false,
      reasonCode: "TOKEN_REVOKED",
      message: `身份令牌已被吊销（by=${revStatus.by}, tokenId=${claims.tokenId}, actorId=${claims.actorId}）。`,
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
