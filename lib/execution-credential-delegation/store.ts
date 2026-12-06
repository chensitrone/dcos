import { createHash, timingSafeEqual } from "node:crypto"
import { join, resolve } from "node:path"
import { TaskBudgetLock } from "@/lib/budget/budget-lock"
import {
  DurableStoreError,
  atomicWriteJson,
  readJsonFile,
} from "@/lib/harness/callback/durable/atomic-write"
import {
  createCredentialDelegationLifecycle,
  transitionCredentialDelegationLifecycle,
  validateCredentialDelegationLifecycle,
  validateExecutionCredentialDelegation,
} from "./primitives"
import type {
  CredentialDelegationLifecycleV1,
  ExecutionCredentialDelegationV1,
} from "./types"

export const CREDENTIAL_DELEGATION_STORE_VERSION = 1 as const
export const CREDENTIAL_DELEGATION_STORE_RECORD_VERSION = 1 as const
export const CREDENTIAL_DELEGATION_STORE_FILE = "credential-delegations-v1.json"
export const CREDENTIAL_DELEGATION_STORE_LOCK_KEY = "execution-credential-delegation-store/v1"

const HEX_64 = /^[a-f0-9]{64}$/
const CAPABILITY_PREFIX = "dcos-cred-redemption-v1."
const CAPABILITY_BODY = /^[A-Za-z0-9_-]{43,128}$/
const STATE_KEYS = new Set(["version", "revision", "records"])
const RECORD_KEYS = new Set([
  "version",
  "delegation",
  "lifecycle",
  "redemptionCapabilityHash",
  "revision",
  "createdAt",
  "updatedAt",
])

export type CredentialDelegationStoreErrorCode =
  | "INVALID_CAPABILITY"
  | "CAPABILITY_MISMATCH"
  | "INVALID_EXISTING_STATE"
  | "PERSISTENCE_FAILURE"
  | "LOCK_TIMEOUT"
  | "DELEGATION_NOT_FOUND"
  | "DELEGATION_ALREADY_EXISTS"
  | "REVISION_CONFLICT"
  | "CLAIM_ID_CONFLICT"
  | "ALREADY_CLAIMED"
  | "ALREADY_REDEEMED"
  | "REDEMPTION_UNCERTAIN"
  | "NOT_REDEEMABLE"
  | "CLAIM_OWNER_MISMATCH"
  | "UNSUPPORTED_TRUSTED_RECOVERY"

export class CredentialDelegationStoreError extends Error {
  constructor(
    readonly code: CredentialDelegationStoreErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "CredentialDelegationStoreError"
  }
}

export interface DurableCredentialDelegationRecordV1 {
  version: 1
  delegation: ExecutionCredentialDelegationV1
  lifecycle: CredentialDelegationLifecycleV1
  redemptionCapabilityHash: string
  revision: number
  createdAt: string
  updatedAt: string
}

export interface CredentialDelegationStoreStateV1 {
  version: 1
  revision: number
  records: DurableCredentialDelegationRecordV1[]
}

const processTails = new Map<string, Promise<void>>()

async function withProcessSerial<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = processTails.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate
  })
  const tail = previous.then(() => gate)
  processTails.set(key, tail)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (processTails.get(key) === tail) processTails.delete(key)
  }
}

function fail(code: CredentialDelegationStoreErrorCode, message: string): never {
  throw new CredentialDelegationStoreError(code, message)
}

function exactPlainRecord(value: unknown, allowed: Set<string>, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("INVALID_EXISTING_STATE", `${label} must be a plain object`)
  if (Object.getPrototypeOf(value) !== Object.prototype) fail("INVALID_EXISTING_STATE", `${label} must use Object.prototype exactly`)
  const record = value as Record<string, unknown>
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string") fail("INVALID_EXISTING_STATE", `${label} contains symbol field`)
    if (!allowed.has(key)) fail("INVALID_EXISTING_STATE", `${label} contains unknown field ${key}`)
    const descriptor = Object.getOwnPropertyDescriptor(record, key)
    if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) {
      fail("INVALID_EXISTING_STATE", `${label} field ${key} must be an enumerable own data property`)
    }
  }
  return record
}

function exactDenseArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) fail("INVALID_EXISTING_STATE", `${label} must be an array`)
  if (Object.getPrototypeOf(value) !== Array.prototype) fail("INVALID_EXISTING_STATE", `${label} must use Array.prototype exactly`)
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue
    if (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key)) fail("INVALID_EXISTING_STATE", `${label} contains decorated field`)
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || descriptor.enumerable !== true || !("value" in descriptor)) {
      fail("INVALID_EXISTING_STATE", `${label}[${key}] must be an enumerable own data property`)
    }
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) fail("INVALID_EXISTING_STATE", `${label} must be dense`)
  }
  return value
}

function safeInteger(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    fail("INVALID_EXISTING_STATE", `${label} must be a safe integer >= ${minimum}`)
  }
  return value as number
}

function canonicalTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !value) fail("INVALID_EXISTING_STATE", `${label} must be a timestamp`)
  const milliseconds = Date.parse(value)
  if (Number.isNaN(milliseconds)) fail("INVALID_EXISTING_STATE", `${label} must be a timestamp`)
  const canonical = new Date(milliseconds).toISOString()
  if (canonical !== value) fail("INVALID_EXISTING_STATE", `${label} must be canonical ISO-8601 UTC`)
  return canonical
}

function validateCapability(capability: unknown): string {
  if (typeof capability !== "string" || !capability.startsWith(CAPABILITY_PREFIX)) {
    fail("INVALID_CAPABILITY", "redemption capability format is invalid")
  }
  const encoded = capability.slice(CAPABILITY_PREFIX.length)
  if (!CAPABILITY_BODY.test(encoded)) fail("INVALID_CAPABILITY", "redemption capability format is invalid")
  let bytes: Buffer
  try {
    bytes = Buffer.from(encoded, "base64url")
  } catch {
    fail("INVALID_CAPABILITY", "redemption capability format is invalid")
  }
  if (bytes.byteLength < 32 || bytes.byteLength > 96 || bytes.toString("base64url") !== encoded) {
    fail("INVALID_CAPABILITY", "redemption capability format is invalid")
  }
  return capability
}

export function credentialDelegationRedemptionCapabilityHash(
  delegationValue: ExecutionCredentialDelegationV1,
  capabilityValue: string,
): string {
  const delegation = validateExecutionCredentialDelegation(delegationValue)
  const capability = validateCapability(capabilityValue)
  return createHash("sha256")
    .update("dcos-execution-credential-delegation-redemption/v1\0", "utf8")
    .update(delegation.delegationId, "utf8")
    .update("\0", "utf8")
    .update(delegation.delegationDigest, "utf8")
    .update("\0", "utf8")
    .update(capability, "utf8")
    .digest("hex")
}

function capabilityMatches(
  delegation: ExecutionCredentialDelegationV1,
  capabilityValue: string,
  expectedHash: string,
): boolean {
  const actualHash = credentialDelegationRedemptionCapabilityHash(delegation, capabilityValue)
  const expected = Buffer.from(expectedHash, "hex")
  const actual = Buffer.from(actualHash, "hex")
  return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual)
}

function validateRecord(value: unknown): DurableCredentialDelegationRecordV1 {
  const record = exactPlainRecord(value, RECORD_KEYS, "credential delegation store record")
  if (record.version !== CREDENTIAL_DELEGATION_STORE_RECORD_VERSION) {
    fail("INVALID_EXISTING_STATE", "credential delegation store record version mismatch")
  }
  let delegation: ExecutionCredentialDelegationV1
  let lifecycle: CredentialDelegationLifecycleV1
  try {
    delegation = validateExecutionCredentialDelegation(record.delegation)
    lifecycle = validateCredentialDelegationLifecycle(record.lifecycle)
  } catch {
    fail("INVALID_EXISTING_STATE", "credential delegation store record contains invalid delegation/lifecycle")
  }
  if (lifecycle.delegationId !== delegation.delegationId || lifecycle.delegationDigest !== delegation.delegationDigest) {
    fail("INVALID_EXISTING_STATE", "credential delegation store delegation/lifecycle identity mismatch")
  }
  if (lifecycle.redeemedAt !== undefined && lifecycle.state !== "redeemed") {
    fail("INVALID_EXISTING_STATE", "credential delegation store redeemed history is only released while state is redeemed")
  }
  if (typeof record.redemptionCapabilityHash !== "string" || !HEX_64.test(record.redemptionCapabilityHash)) {
    fail("INVALID_EXISTING_STATE", "credential delegation store capability hash is invalid")
  }
  const revision = safeInteger(record.revision, "credential delegation store record revision", 1)
  if (revision !== lifecycle.revision + 1) {
    fail("INVALID_EXISTING_STATE", "credential delegation store record/lifecycle revision mismatch")
  }
  const createdAt = canonicalTimestamp(record.createdAt, "credential delegation store record createdAt")
  const updatedAt = canonicalTimestamp(record.updatedAt, "credential delegation store record updatedAt")
  if (createdAt !== delegation.issuedAt) {
    fail("INVALID_EXISTING_STATE", "credential delegation store createdAt must equal delegation issuedAt")
  }
  if (updatedAt !== lifecycle.stateChangedAt) {
    fail("INVALID_EXISTING_STATE", "credential delegation store updatedAt must equal lifecycle stateChangedAt")
  }
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    fail("INVALID_EXISTING_STATE", "credential delegation store updatedAt precedes createdAt")
  }
  return {
    version: CREDENTIAL_DELEGATION_STORE_RECORD_VERSION,
    delegation,
    lifecycle,
    redemptionCapabilityHash: record.redemptionCapabilityHash,
    revision,
    createdAt,
    updatedAt,
  }
}

export function validateCredentialDelegationStoreState(value: unknown): CredentialDelegationStoreStateV1 {
  const state = exactPlainRecord(value, STATE_KEYS, "credential delegation store state")
  if (state.version !== CREDENTIAL_DELEGATION_STORE_VERSION) {
    fail("INVALID_EXISTING_STATE", "credential delegation store state version mismatch")
  }
  const revision = safeInteger(state.revision, "credential delegation store state revision")
  const records = exactDenseArray(state.records, "credential delegation store records").map(validateRecord)
  const delegationIds = new Set<string>()
  const claimIds = new Set<string>()
  for (const record of records) {
    if (delegationIds.has(record.delegation.delegationId)) {
      fail("INVALID_EXISTING_STATE", "credential delegation store contains duplicate delegationId")
    }
    delegationIds.add(record.delegation.delegationId)
    if (record.lifecycle.claimId !== undefined) {
      if (claimIds.has(record.lifecycle.claimId)) {
        fail("INVALID_EXISTING_STATE", "credential delegation store contains duplicate claimId")
      }
      claimIds.add(record.lifecycle.claimId)
    }
    if (record.revision > revision) {
      fail("INVALID_EXISTING_STATE", "credential delegation store record revision exceeds state revision")
    }
  }
  if (records.length === 0 && revision !== 0) {
    fail("INVALID_EXISTING_STATE", "empty credential delegation store must have revision 0")
  }
  if (records.length > 0 && revision < 1) {
    fail("INVALID_EXISTING_STATE", "non-empty credential delegation store must have positive revision")
  }
  return { version: CREDENTIAL_DELEGATION_STORE_VERSION, revision, records }
}

function emptyState(): CredentialDelegationStoreStateV1 {
  return { version: CREDENTIAL_DELEGATION_STORE_VERSION, revision: 0, records: [] }
}

function cloneRecord(record: DurableCredentialDelegationRecordV1): DurableCredentialDelegationRecordV1 {
  return {
    ...record,
    delegation: validateExecutionCredentialDelegation(record.delegation),
    lifecycle: validateCredentialDelegationLifecycle(record.lifecycle),
  }
}

export class CredentialDelegationStore {
  private readonly filePath: string
  private readonly lock: TaskBudgetLock
  private readonly processKey: string

  /**
   * Structural persistence only. A caller-selected root does not establish a
   * trusted broker evidence root; future WIRING must bind canonical trusted sources separately.
   */
  constructor(
    root: string,
    private readonly options: { lockTimeoutMs?: number } = {},
  ) {
    const absoluteRoot = resolve(root)
    this.filePath = join(absoluteRoot, CREDENTIAL_DELEGATION_STORE_FILE)
    this.lock = new TaskBudgetLock(join(absoluteRoot, "locks"))
    this.processKey = absoluteRoot
  }

  async loadState(): Promise<CredentialDelegationStoreStateV1> {
    let value: unknown
    try {
      value = await readJsonFile<unknown>(this.filePath)
    } catch (error) {
      if (error instanceof DurableStoreError && error.code === "store-corrupt") {
        fail("INVALID_EXISTING_STATE", "credential delegation store state is corrupt")
      }
      fail("PERSISTENCE_FAILURE", "credential delegation store state read failed")
    }
    if (value === null) return emptyState()
    return validateCredentialDelegationStoreState(value)
  }

  async loadRecord(delegationId: string): Promise<DurableCredentialDelegationRecordV1 | null> {
    const state = await this.loadState()
    const record = state.records.find((candidate) => candidate.delegation.delegationId === delegationId)
    return record ? cloneRecord(record) : null
  }

  private async transaction<T>(
    mutate: (state: CredentialDelegationStoreStateV1) => { value: T; nextState?: CredentialDelegationStoreStateV1 },
  ): Promise<T> {
    return withProcessSerial(this.processKey, async () => {
      const lock = this.lock.acquire(CREDENTIAL_DELEGATION_STORE_LOCK_KEY, { timeoutMs: this.options.lockTimeoutMs })
      if (!lock.ok) {
        fail(
          lock.reason === "budget_reservation_busy" ? "LOCK_TIMEOUT" : "PERSISTENCE_FAILURE",
          "credential delegation store lock acquisition failed",
        )
      }
      try {
        const current = await this.loadState()
        const mutation = mutate(current)
        if (mutation.nextState !== undefined) {
          if (mutation.nextState.revision !== current.revision + 1) {
            fail("INVALID_EXISTING_STATE", "credential delegation store state revision must increase by exactly one")
          }
          const nextState = validateCredentialDelegationStoreState(mutation.nextState)
          try {
            await atomicWriteJson(this.filePath, nextState)
          } catch {
            fail("PERSISTENCE_FAILURE", "credential delegation store atomic write failed")
          }
        }
        return mutation.value
      } finally {
        lock.release()
      }
    })
  }

  async createIssued(input: {
    delegation: ExecutionCredentialDelegationV1
    redemptionCapability: string
  }): Promise<DurableCredentialDelegationRecordV1> {
    const delegation = validateExecutionCredentialDelegation(input.delegation)
    const redemptionCapabilityHash = credentialDelegationRedemptionCapabilityHash(delegation, input.redemptionCapability)
    const lifecycle = createCredentialDelegationLifecycle(delegation)
    return this.transaction((state) => {
      if (state.records.some((record) => record.delegation.delegationId === delegation.delegationId)) {
        fail("DELEGATION_ALREADY_EXISTS", "credential delegation already exists")
      }
      const record: DurableCredentialDelegationRecordV1 = {
        version: CREDENTIAL_DELEGATION_STORE_RECORD_VERSION,
        delegation,
        lifecycle,
        redemptionCapabilityHash,
        revision: 1,
        createdAt: delegation.issuedAt,
        updatedAt: lifecycle.stateChangedAt,
      }
      const nextState: CredentialDelegationStoreStateV1 = {
        version: CREDENTIAL_DELEGATION_STORE_VERSION,
        revision: state.revision + 1,
        records: [...state.records, record],
      }
      return { value: record, nextState }
    })
  }

  async claim(input: {
    delegationId: string
    delegationDigest: string
    redemptionCapability: string
    expectedRevision: number
    claimId: string
    claimOwnerRef: string
    claimedAt: string
  }): Promise<DurableCredentialDelegationRecordV1> {
    return this.transaction((state) => {
      const index = state.records.findIndex((record) => record.delegation.delegationId === input.delegationId)
      if (index < 0) fail("DELEGATION_NOT_FOUND", "credential delegation was not found")
      const record = state.records[index]
      if (record.delegation.delegationDigest !== input.delegationDigest) {
        fail("NOT_REDEEMABLE", "credential delegation digest mismatch")
      }
      if (!capabilityMatches(record.delegation, input.redemptionCapability, record.redemptionCapabilityHash)) {
        fail("CAPABILITY_MISMATCH", "redemption capability mismatch")
      }
      if (input.expectedRevision !== record.lifecycle.revision) {
        fail("REVISION_CONFLICT", "credential delegation lifecycle revision conflict")
      }
      if (record.lifecycle.state === "redemption_claimed") fail("ALREADY_CLAIMED", "credential delegation is already claimed")
      if (record.lifecycle.state === "redemption_uncertain") fail("REDEMPTION_UNCERTAIN", "credential delegation redemption is uncertain")
      if (record.lifecycle.state === "redeemed") fail("ALREADY_REDEEMED", "credential delegation is already redeemed")
      if (record.lifecycle.state !== "issued") fail("NOT_REDEEMABLE", "credential delegation is not redeemable")
      if (state.records.some((candidate, candidateIndex) => candidateIndex !== index && candidate.lifecycle.claimId === input.claimId)) {
        fail("CLAIM_ID_CONFLICT", "credential delegation claimId is already in use")
      }

      const lifecycle = transitionCredentialDelegationLifecycle(record.lifecycle, {
        expectedRevision: input.expectedRevision,
        toState: "redemption_claimed",
        stateChangedAt: input.claimedAt,
        claimId: input.claimId,
        claimOwnerRef: input.claimOwnerRef,
        claimedAt: input.claimedAt,
      })
      const nextRecord: DurableCredentialDelegationRecordV1 = {
        ...record,
        lifecycle,
        revision: record.revision + 1,
        updatedAt: lifecycle.stateChangedAt,
      }
      const records = [...state.records]
      records[index] = nextRecord
      return {
        value: nextRecord,
        nextState: { version: CREDENTIAL_DELEGATION_STORE_VERSION, revision: state.revision + 1, records },
      }
    })
  }

  async confirmRedeemed(input: {
    delegationId: string
    expectedRevision: number
    claimId: string
    claimOwnerRef: string
    redeemedAt: string
  }): Promise<DurableCredentialDelegationRecordV1> {
    return this.transaction((state) => {
      const index = state.records.findIndex((record) => record.delegation.delegationId === input.delegationId)
      if (index < 0) fail("DELEGATION_NOT_FOUND", "credential delegation was not found")
      const record = state.records[index]
      if (input.expectedRevision !== record.lifecycle.revision) {
        fail("REVISION_CONFLICT", "credential delegation lifecycle revision conflict")
      }
      if (record.lifecycle.state === "redemption_uncertain") {
        fail("UNSUPPORTED_TRUSTED_RECOVERY", "uncertain to redeemed trusted recovery is not released by proxy pilot")
      }
      if (record.lifecycle.state === "redeemed") fail("ALREADY_REDEEMED", "credential delegation is already redeemed")
      if (record.lifecycle.state !== "redemption_claimed") {
        fail("NOT_REDEEMABLE", "only a durable claimed delegation can be confirmed redeemed")
      }
      if (record.lifecycle.claimId !== input.claimId || record.lifecycle.claimOwnerRef !== input.claimOwnerRef) {
        fail("CLAIM_OWNER_MISMATCH", "credential delegation claim owner mismatch")
      }
      const lifecycle = transitionCredentialDelegationLifecycle(record.lifecycle, {
        expectedRevision: input.expectedRevision,
        toState: "redeemed",
        stateChangedAt: input.redeemedAt,
        redeemedAt: input.redeemedAt,
      })
      const nextRecord: DurableCredentialDelegationRecordV1 = {
        ...record,
        lifecycle,
        revision: record.revision + 1,
        updatedAt: lifecycle.stateChangedAt,
      }
      const records = [...state.records]
      records[index] = nextRecord
      return {
        value: nextRecord,
        nextState: { version: CREDENTIAL_DELEGATION_STORE_VERSION, revision: state.revision + 1, records },
      }
    })
  }

  async markClaimUncertain(input: {
    delegationId: string
    expectedRevision: number
    claimId: string
    claimOwnerRef: string
    stateChangedAt: string
  }): Promise<DurableCredentialDelegationRecordV1> {
    return this.transaction((state) => {
      const index = state.records.findIndex((record) => record.delegation.delegationId === input.delegationId)
      if (index < 0) fail("DELEGATION_NOT_FOUND", "credential delegation was not found")
      const record = state.records[index]
      if (input.expectedRevision !== record.lifecycle.revision) {
        fail("REVISION_CONFLICT", "credential delegation lifecycle revision conflict")
      }
      if (record.lifecycle.state === "redemption_uncertain") fail("REDEMPTION_UNCERTAIN", "credential delegation redemption is already uncertain")
      if (record.lifecycle.state !== "redemption_claimed") fail("NOT_REDEEMABLE", "only a durable claimed delegation can become uncertain")
      if (record.lifecycle.claimId !== input.claimId || record.lifecycle.claimOwnerRef !== input.claimOwnerRef) {
        fail("CLAIM_OWNER_MISMATCH", "credential delegation claim owner mismatch")
      }
      const lifecycle = transitionCredentialDelegationLifecycle(record.lifecycle, {
        expectedRevision: input.expectedRevision,
        toState: "redemption_uncertain",
        stateChangedAt: input.stateChangedAt,
      })
      const nextRecord: DurableCredentialDelegationRecordV1 = {
        ...record,
        lifecycle,
        revision: record.revision + 1,
        updatedAt: lifecycle.stateChangedAt,
      }
      const records = [...state.records]
      records[index] = nextRecord
      return {
        value: nextRecord,
        nextState: { version: CREDENTIAL_DELEGATION_STORE_VERSION, revision: state.revision + 1, records },
      }
    })
  }

  async transitionTerminal(input: {
    delegationId: string
    expectedRevision: number
    toState: "expired" | "revoked" | "invalidated"
    stateChangedAt: string
  }): Promise<DurableCredentialDelegationRecordV1> {
    return this.transaction((state) => {
      const index = state.records.findIndex((record) => record.delegation.delegationId === input.delegationId)
      if (index < 0) fail("DELEGATION_NOT_FOUND", "credential delegation was not found")
      const record = state.records[index]
      if (input.expectedRevision !== record.lifecycle.revision) {
        fail("REVISION_CONFLICT", "credential delegation lifecycle revision conflict")
      }
      if (record.lifecycle.state === "redeemed") fail("UNSUPPORTED_TRUSTED_RECOVERY", "redeemed persistence is outside STORE-1")
      const lifecycle = transitionCredentialDelegationLifecycle(record.lifecycle, {
        expectedRevision: input.expectedRevision,
        toState: input.toState,
        stateChangedAt: input.stateChangedAt,
      })
      const nextRecord: DurableCredentialDelegationRecordV1 = {
        ...record,
        lifecycle,
        revision: record.revision + 1,
        updatedAt: lifecycle.stateChangedAt,
      }
      const records = [...state.records]
      records[index] = nextRecord
      return {
        value: nextRecord,
        nextState: { version: CREDENTIAL_DELEGATION_STORE_VERSION, revision: state.revision + 1, records },
      }
    })
  }
}
