import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import { join } from "node:path"
import { atomicWriteJson, readJsonFile } from "@/lib/harness/callback/durable/atomic-write"
import { computeCanonicalProposalDigestV1, validateWorkflowProposalV1 } from "@/lib/human-intent-workflow"
import {
  EXECUTOR_EVIDENCE_DOMAIN_V1,
  isManagedAcceptanceRegistration,
  isManagedCreationRecord,
  isManagedDomainObservation,
  managedIsolationCorrelationVerified,
  managedObservationMatches,
  sameManagedRegistration,
  type ManagedAcceptanceRegistration,
  type ManagedCreationRecord,
  type ManagedDomainObservation,
  LOCAL_MVP_LIFECYCLE_STATES,
  FORBIDDEN_EXTERNAL_SYNC_KEYS,
  LOCAL_MVP_RUN_ALLOWED_KEYS,
  type LocalMvpExternalSyncPatch,
  REVIEWER_EVIDENCE_DOMAIN_V1,
  isValidLifecycleTransition,
  type LocalMvpExecutorEvidence,
  type LocalMvpHumanDecision,
  type LocalMvpLifecycleState,
  type LocalMvpReviewerEvidence,
  type LocalMvpRun,
} from "./types"

export class LocalMvpStoreError extends Error {
  readonly code: string
  constructor(message: string, code: string) {
    super(message)
    this.name = "LocalMvpStoreError"
    this.code = code
  }
}

/**
 * Deterministic canonical JSON serialization with sorted object keys and normalized strings.
 */
export function canonicalJsonStringify(val: unknown): string {
  if (val === null || typeof val !== "object") {
    if (typeof val === "string") {
      return JSON.stringify(val.normalize("NFC").replace(/\r\n/g, "\n"))
    }
    return JSON.stringify(val)
  }
  if (Array.isArray(val)) {
    return "[" + val.map((item) => canonicalJsonStringify(item)).join(",") + "]"
  }
  const keys = Object.keys(val as Record<string, unknown>).sort()
  const entries = keys
    .filter((k) => (val as Record<string, unknown>)[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify((val as Record<string, unknown>)[k])}`)
  return "{" + entries.join(",") + "}"
}

/**
 * Recursively deep freezes an object making it completely immutable in memory.
 */
export function deepFreeze<T>(obj: T): Readonly<T> {
  if (obj === null || typeof obj !== "object") return obj
  Object.freeze(obj)
  for (const key of Object.keys(obj)) {
    const val = (obj as Record<string, unknown>)[key]
    if (val !== null && typeof val === "object" && !Object.isFrozen(val)) {
      deepFreeze(val)
    }
  }
  return obj as Readonly<T>
}

/**
 * Creates an immutable deep copy of an object.
 */
export function deepCloneAndFreeze<T>(obj: T): Readonly<T> {
  const clone = structuredClone(obj)
  return deepFreeze(clone)
}

/**
 * Computes domain-separated canonical digest for executor evidence.
 */
export function computeExecutorEvidenceDigest(
  evidence: Omit<LocalMvpExecutorEvidence, "evidenceDigest">,
): string {
  const payload = {
    schemaVersion: 1 as const,
    sessionId: evidence.sessionId.normalize("NFC"),
    workspaceRoot: evidence.workspaceRoot.normalize("NFC").replace(/\\/g, "/"),
    changedFiles: [...evidence.changedFiles].map((f) => f.normalize("NFC").replace(/\\/g, "/")).sort(),
    diffStat: evidence.diffStat.normalize("NFC").replace(/\r\n/g, "\n"),
    unifiedDiff: evidence.unifiedDiff.normalize("NFC").replace(/\r\n/g, "\n"),
    exitCode: evidence.exitCode,
    outputSummary: evidence.outputSummary.normalize("NFC").replace(/\r\n/g, "\n"),
    frozenAt: evidence.frozenAt,
    agentDockIdentity: evidence.agentDockIdentity
      ? {
          endpoint: evidence.agentDockIdentity.endpoint,
          version: evidence.agentDockIdentity.version,
          commit: evidence.agentDockIdentity.commit,
          status: evidence.agentDockIdentity.status,
          verifiedAt: evidence.agentDockIdentity.verifiedAt,
        }
      : null,
  }
  const canonical = canonicalJsonStringify(payload)
  return createHash("sha256")
    .update(`${EXECUTOR_EVIDENCE_DOMAIN_V1}\n${canonical}`, "utf8")
    .digest("hex")
}

/**
 * Computes domain-separated canonical digest for reviewer evidence.
 */
export function computeReviewerEvidenceDigest(
  evidence: Omit<LocalMvpReviewerEvidence, "evidenceDigest">,
): string {
  const payload = {
    schemaVersion: 1 as const,
    sessionId: evidence.sessionId.normalize("NFC"),
    verdict: evidence.verdict,
    summaryZh: evidence.summaryZh.normalize("NFC").replace(/\r\n/g, "\n"),
    findings: [...evidence.findings]
      .sort((a, b) => a.ruleId.localeCompare(b.ruleId) || (a.fileRef ?? "").localeCompare(b.fileRef ?? ""))
      .map((f) => ({
        ruleId: f.ruleId.normalize("NFC"),
        status: f.status,
        messageZh: f.messageZh.normalize("NFC").replace(/\r\n/g, "\n"),
        fileRef: f.fileRef ? f.fileRef.normalize("NFC").replace(/\\/g, "/") : null,
      })),
    reviewedAt: evidence.reviewedAt,
    agentDockIdentity: evidence.agentDockIdentity
      ? {
          endpoint: evidence.agentDockIdentity.endpoint,
          version: evidence.agentDockIdentity.version,
          commit: evidence.agentDockIdentity.commit,
          status: evidence.agentDockIdentity.status,
          verifiedAt: evidence.agentDockIdentity.verifiedAt,
        }
      : null,
  }
  const canonical = canonicalJsonStringify(payload)
  return createHash("sha256")
    .update(`${REVIEWER_EVIDENCE_DOMAIN_V1}\n${canonical}`, "utf8")
    .digest("hex")
}

/**
 * Validates run structure, allowed keys, and recomputes digests for strict integrity.
 */
export function validateRunIntegrity(run: LocalMvpRun): void {
  if (run.managedCreation !== undefined && (!isManagedCreationRecord(run.managedCreation) ||
      run.managedCreation.registration.runId !== run.runId || run.managedCreation.registration.proposalDigest !== run.proposalDigest)) {
    throw new LocalMvpStoreError("受管创建记录或关联已损坏", "MANAGED_RECORD_CORRUPT")
  }
  // 1. Validate top-level keys
  for (const key of Object.keys(run)) {
    if (!LOCAL_MVP_RUN_ALLOWED_KEYS.has(key)) {
      throw new LocalMvpStoreError(`工单存在未受信任的未知字段: ${key}`, "CORRUPTED_RUN_UNKNOWN_FIELD")
    }
  }

  // 2. Validate mandatory fields
  if (!run.runId || typeof run.runId !== "string") {
    throw new LocalMvpStoreError("工单缺失有效 runId", "INVALID_SCHEMA")
  }
  if (!run.state || !LOCAL_MVP_LIFECYCLE_STATES.includes(run.state)) {
    throw new LocalMvpStoreError(`工单状态无效: ${String(run.state)}`, "INVALID_SCHEMA")
  }
  if (!run.intentInput || typeof run.intentInput !== "string") {
    throw new LocalMvpStoreError("工单缺失有效 intentInput", "INVALID_SCHEMA")
  }
  if (!run.proposalDigest || typeof run.proposalDigest !== "string") {
    throw new LocalMvpStoreError("工单缺失有效 proposalDigest", "INVALID_SCHEMA")
  }

  // 3. Validate exact Human Intent Slice A proposal and canonical digest if present
  if (run.proposal) {
    const validatedProposal = validateWorkflowProposalV1(run.proposal)
    const expectedProposalDigest = computeCanonicalProposalDigestV1(validatedProposal)
    if (validatedProposal.proposalDigest !== expectedProposalDigest || run.proposalDigest !== expectedProposalDigest) {
      throw new LocalMvpStoreError(
        `Slice A 提案指纹校验失败: expected ${expectedProposalDigest}, proposal ${validatedProposal.proposalDigest}, run ${run.proposalDigest}`,
        "PROPOSAL_DIGEST_MISMATCH",
      )
    }
  }

  // 4. Validate executor evidence digest if present
  if (run.executorEvidence) {
    const expected = computeExecutorEvidenceDigest(run.executorEvidence)
    if (expected !== run.executorEvidence.evidenceDigest) {
      throw new LocalMvpStoreError(
        `执行证据指纹校验失败（内容损坏或篡改）: 预期 ${expected}, 实际 ${run.executorEvidence.evidenceDigest}`,
        "EVIDENCE_DIGEST_MISMATCH",
      )
    }
  }

  // 4. Validate reviewer evidence digest if present
  if (run.reviewerEvidence) {
    const expected = computeReviewerEvidenceDigest(run.reviewerEvidence)
    if (expected !== run.reviewerEvidence.evidenceDigest) {
      throw new LocalMvpStoreError(
        `审查证据指纹校验失败（内容损坏或篡改）: 预期 ${expected}, 实际 ${run.reviewerEvidence.evidenceDigest}`,
        "EVIDENCE_DIGEST_MISMATCH",
      )
    }
  }
}

export interface CreateDraftInput {
  intentInput: string
  workspaceRef: string
  workspaceRoot: string
  realWorkspaceRoot: string
  proposalDigest: string
  proposal?: LocalMvpRun["proposal"]
  draft?: LocalMvpRun["draft"]
  clarificationReasons?: readonly string[]
  initialState?: "ready" | "needs_clarification"
}

/**
 * Cross-process locking durable store using atomicWriteJson and fail-closed validation.
 */
export class LocalMvpStore {
  private stateDir: string
  private runsDir: string
  private runs: Map<string, LocalMvpRun> = new Map()

  constructor(options?: { stateDir?: string }) {
    this.stateDir =
      options?.stateDir ??
      join(process.env.DCOS_STATE_ROOT ?? join(process.cwd(), ".data"), "human_intent_local_mvp")
    this.runsDir = join(this.stateDir, "runs")
  }

  getRunsDir(): string {
    return this.runsDir
  }

  private async withLock<T>(work: () => Promise<T>): Promise<T> {
    await fs.mkdir(this.runsDir, { recursive: true })
    const lockPath = join(this.runsDir, ".store.lock")
    let handle: fs.FileHandle | null = null
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        handle = await fs.open(lockPath, "wx")
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "EEXIST" || code === "EPERM") {
          await new Promise((resolve) => setTimeout(resolve, 20))
          continue
        }
        throw error
      }
    }
    if (!handle) {
      throw new LocalMvpStoreError("获取 Local MVP Store 跨进程锁超时", "STORE_LOCK_TIMEOUT")
    }
    try {
      return await work()
    } finally {
      if (handle) {
        await handle.close().catch(() => undefined)
      }
      await fs.unlink(lockPath).catch(() => undefined)
    }
  }

  async reloadFromDisk(): Promise<void> {
    await fs.mkdir(this.runsDir, { recursive: true })
    const files = await fs.readdir(this.runsDir)
    this.runs.clear()
    for (const file of files) {
      if (!file.endsWith(".json") || file.startsWith(".")) continue
      const filePath = join(this.runsDir, file)
      const data = await readJsonFile<unknown>(filePath)
      if (!data) continue
      const run = data as LocalMvpRun
      validateRunIntegrity(run)
      this.runs.set(run.runId, deepCloneAndFreeze(run))
    }
  }

  findActiveRunByDedup(proposalDigest: string, workspaceRef: string): LocalMvpRun | null {
    for (const run of this.runs.values()) {
      if (
        run.proposalDigest === proposalDigest &&
        run.workspaceRef === workspaceRef &&
        run.state !== "human_approved" &&
        run.state !== "human_rejected"
      ) {
        return run
      }
    }
    return null
  }

  findActiveRunByIntent(intentInput: string, workspaceRef: string): LocalMvpRun | null {
    const trimmed = intentInput.trim()
    for (const run of this.runs.values()) {
      if (
        run.intentInput.trim() === trimmed &&
        run.workspaceRef === workspaceRef &&
        run.state !== "human_approved" &&
        run.state !== "human_rejected"
      ) {
        return run
      }
    }
    return null
  }

  /** Claim and read back before the controller is allowed to send one POST. */
  async claimManagedCreation(registration: ManagedAcceptanceRegistration): Promise<LocalMvpRun> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const current = this.requireManagedRun(registration)
      if (!registration.isolationRunId) {
        throw new LocalMvpStoreError("新的创建尝试缺少冻结 isolationRunId；不得从历史或运行时补齐", "MANAGED_ISOLATION_NOT_CONFIGURED")
      }
      if (current.managedCreation || Array.from(this.runs.values()).some((run) =>
        run.managedCreation?.registration.endpoint === registration.endpoint &&
        run.managedCreation.registration.reservationId === registration.reservationId)) {
        throw new LocalMvpStoreError("创建尝试已使用；仅允许查询观察", "MANAGED_CREATE_ALREADY_CLAIMED")
      }
      if (current.state !== "ready" || current.executorSessionId || current.reviewerSessionId ||
          current.executorEvidence || current.reviewerEvidence || current.humanDecision ||
          Date.now() >= Date.parse(registration.expiresAt)) {
        throw new LocalMvpStoreError("预登记任务不处于创建可用状态", "MANAGED_CREATE_NOT_ELIGIBLE")
      }
      return this.persistManagedRun({
        ...current, updatedAt: new Date().toISOString(),
        managedCreation: { registration: { ...registration }, state: "create_claimed", claimedAt: new Date().toISOString() },
      })
    })
  }

  /** Store an observation, not a binding or a reusable execution permission. */
  async recordManagedCreation(registration: ManagedAcceptanceRegistration, observation: ManagedDomainObservation): Promise<LocalMvpRun> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const current = this.requireManagedRun(registration, true)
      const claimed = current.managedCreation!
      if (!isManagedDomainObservation(observation) || !managedObservationMatches(registration, observation)) {
        throw new LocalMvpStoreError("创建观察关联不匹配", "MANAGED_OBSERVATION_MISMATCH")
      }
      if (observation.state === "created_inactive" && !managedIsolationCorrelationVerified(registration, observation)) {
        throw new LocalMvpStoreError("缺少已验证 isolationRunId 的观察不能发布 created_inactive", "MANAGED_ISOLATION_UNVERIFIED")
      }
      const prior = claimed.observation
      if (prior) {
        for (const key of ["domainId", "agentDockSessionId", "remoteSessionId"] as const) {
          if (prior[key] !== undefined && prior[key] !== observation[key]) {
            throw new LocalMvpStoreError("观察不能替换既有真实身份", "MANAGED_OBSERVATION_MISMATCH")
          }
        }
        if ((prior.state === "closed" || prior.state === "uncertain") &&
            (observation.state === "created_inactive" || observation.state === "creating")) {
          throw new LocalMvpStoreError("历史终态不能恢复为当前创建", "MANAGED_OBSERVATION_REGRESSION")
        }
      }
      const record: ManagedCreationRecord = {
        registration: claimed.registration,
        claimedAt: claimed.claimedAt,
        state: observation.state === "created_inactive" || observation.state === "closed" ? observation.state : "uncertain",
        observation: { ...observation }, observedAt: new Date().toISOString(),
      }
      return this.persistManagedRun({ ...current, managedCreation: record, updatedAt: new Date().toISOString() })
    })
  }

  async markManagedCreationUncertain(registration: ManagedAcceptanceRegistration, code: string): Promise<LocalMvpRun> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const current = this.requireManagedRun(registration, true)
      // Never store raw peer errors, URLs containing credentials, or model text.
      const failureCode = /^[A-Z0-9_]{1,96}$/.test(code) ? code : "MANAGED_RESULT_UNCERTAIN"
      return this.persistManagedRun({
        ...current, updatedAt: new Date().toISOString(),
        managedCreation: { ...current.managedCreation!, state: "uncertain", failureCode },
      })
    })
  }

  private requireManagedRun(registration: ManagedAcceptanceRegistration, requireClaim = false): LocalMvpRun {
    if (!isManagedAcceptanceRegistration(registration)) {
      throw new LocalMvpStoreError("预登记身份无效", "MANAGED_REGISTRATION_INVALID")
    }
    const current = this.runs.get(registration.runId)
    if (!current || current.proposalDigest !== registration.proposalDigest) {
      throw new LocalMvpStoreError("预登记与现有工单不匹配", "MANAGED_REGISTRATION_MISMATCH")
    }
    if (requireClaim && (!current.managedCreation || !sameManagedRegistration(current.managedCreation.registration, registration))) {
      throw new LocalMvpStoreError("未找到同一次已持久化尝试", "MANAGED_CLAIM_MISMATCH")
    }
    return current
  }

  // Must be called under withLock. Reuse the existing atomic file mechanism,
  // but explicitly read back before publication. Never delete a failed claim.
  // This adds no fsync/power-loss guarantee beyond atomicWriteJson's contract.
  private async persistManagedRun(updated: LocalMvpRun): Promise<LocalMvpRun> {
    validateRunIntegrity(updated)
    const filePath = join(this.runsDir, `${updated.runId}.json`)
    try {
      await atomicWriteJson(filePath, updated)
    } catch {
      throw new LocalMvpStoreError("创建记录保存失败；不得发送或重发创建", "MANAGED_STORE_PERSIST_FAILED")
    }
    let readback: LocalMvpRun | null
    try {
      readback = await readJsonFile<LocalMvpRun>(filePath)
      if (!readback) throw new Error("missing readback")
      validateRunIntegrity(readback)
      if (JSON.stringify(readback) !== JSON.stringify(updated)) throw new Error("readback mismatch")
    } catch {
      throw new LocalMvpStoreError("创建记录读回失败；不得发送或重发创建", "MANAGED_STORE_READBACK_FAILED")
    }
    const frozen = deepCloneAndFreeze(readback)
    this.runs.set(frozen.runId, frozen)
    return frozen
  }

  async createDraft(input: CreateDraftInput): Promise<LocalMvpRun> {
    return this.withLock(async () => {
      await this.reloadFromDisk()

      const existing =
        this.findActiveRunByDedup(input.proposalDigest, input.workspaceRef) ??
        this.findActiveRunByIntent(input.intentInput, input.workspaceRef)
      if (existing) {
        return existing
      }

      const now = new Date().toISOString()
      const runId = `lmvp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const state: LocalMvpLifecycleState = input.initialState ?? "ready"

      const run: LocalMvpRun = {
        schemaVersion: 1,
        runId,
        state,
        intentInput: input.intentInput,
        workspaceRef: input.workspaceRef,
        workspaceRoot: input.workspaceRoot,
        realWorkspaceRoot: input.realWorkspaceRoot,
        proposalDigest: input.proposalDigest,
        proposal: input.proposal,
        draft: input.draft,
        clarificationReasons: input.clarificationReasons,
        createdAt: now,
        updatedAt: now,
      }

      validateRunIntegrity(run)

      const filePath = join(this.runsDir, `${runId}.json`)
      try {
        await atomicWriteJson(filePath, run)
      } catch (err) {
        throw new LocalMvpStoreError(`持久化工单失败: ${String((err as Error).message)}`, "STORE_PERSIST_FAILED")
      }

      const frozen = deepCloneAndFreeze(run)
      this.runs.set(runId, frozen)
      return frozen
    })
  }

  async getRun(runId: string): Promise<LocalMvpRun | null> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      return this.runs.get(runId) ?? null
    })
  }

  async listRuns(): Promise<readonly LocalMvpRun[]> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      return Array.from(this.runs.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )
    })
  }

  async transition(
    runId: string,
    nextState: LocalMvpLifecycleState,
    patch?: Partial<Omit<LocalMvpRun, "runId" | "state" | "createdAt" | "updatedAt">>,
  ): Promise<LocalMvpRun> {
    if (patch && Object.hasOwn(patch, "managedCreation")) {
      throw new LocalMvpStoreError("创建观察仅允许专用持久化方法写入", "MANAGED_RECORD_PATCH_FORBIDDEN")
    }
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const current = this.runs.get(runId)
      if (!current) {
        throw new LocalMvpStoreError(`未找到工单：${runId}`, "RUN_NOT_FOUND")
      }

      // Recheck under the same lock as claimManagedCreation. An ordinary
      // startRun may have read ready BEFORE the managed claim won the lock.
      if (current.managedCreation) {
        throw new LocalMvpStoreError("受管创建记录只允许查询观察，不允许普通执行迁移", "MANAGED_EXECUTION_NOT_ENABLED")
      }
      if (!isValidLifecycleTransition(current.state, nextState)) {
        throw new LocalMvpStoreError(
          `非法生命周期状态迁移：${current.state} -> ${nextState}`,
          "INVALID_STATE_TRANSITION",
        )
      }

      const now = new Date().toISOString()
      const updated: LocalMvpRun = {
        ...current,
        ...patch,
        state: nextState,
        updatedAt: now,
      }

      validateRunIntegrity(updated)

      const filePath = join(this.runsDir, `${runId}.json`)
      try {
        await atomicWriteJson(filePath, updated)
      } catch (err) {
        throw new LocalMvpStoreError(`持久化工单状态迁移失败: ${String((err as Error).message)}`, "STORE_PERSIST_FAILED")
      }

      const frozen = deepCloneAndFreeze(updated)
      this.runs.set(runId, frozen)
      return frozen
    })
  }

  async recordHumanDecision(
    runId: string,
    decisionInput: LocalMvpHumanDecision,
  ): Promise<LocalMvpRun> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const current = this.runs.get(runId)
      if (!current) {
        throw new LocalMvpStoreError(`未找到工单：${runId}`, "RUN_NOT_FOUND")
      }

      // Prevent decision replay
      if (current.humanDecision || current.state === "human_approved" || current.state === "human_rejected") {
        throw new LocalMvpStoreError("该工单已存在生效的人工决议，禁止重复提交", "DECISION_REPLAY_FORBIDDEN")
      }

      if (current.state !== "human_decision_pending") {
        throw new LocalMvpStoreError(
          `当前状态 ${current.state} 不允许提交人工决议 (需处于 human_decision_pending)`,
          "DECISION_NOT_ALLOWED",
        )
      }

      // Digest Binding Validation: Stale proposal digest rejection
      if (decisionInput.boundProposalDigest !== current.proposalDigest) {
        throw new LocalMvpStoreError(
          `人工决议绑定的提案指纹与当前工单不一致（已过期或陈旧）: ${decisionInput.boundProposalDigest} !== ${current.proposalDigest}`,
          "STALE_PROPOSAL_DIGEST",
        )
      }

      // Digest Binding Validation: Stale executor evidence digest rejection
      if (
        !current.executorEvidence ||
        decisionInput.boundExecutorEvidenceDigest !== current.executorEvidence.evidenceDigest
      ) {
        throw new LocalMvpStoreError(
          `人工决议绑定的执行证据指纹与当前工单不一致: ${decisionInput.boundExecutorEvidenceDigest} !== ${current.executorEvidence?.evidenceDigest}`,
          "STALE_EXECUTOR_EVIDENCE_DIGEST",
        )
      }

      // Digest Binding Validation: Stale reviewer evidence digest rejection
      if (
        !current.reviewerEvidence ||
        decisionInput.boundReviewerEvidenceDigest !== current.reviewerEvidence.evidenceDigest
      ) {
        throw new LocalMvpStoreError(
          `人工决议绑定的审查证据指纹与当前工单不一致: ${decisionInput.boundReviewerEvidenceDigest} !== ${current.reviewerEvidence?.evidenceDigest}`,
          "STALE_REVIEWER_EVIDENCE_DIGEST",
        )
      }

      const targetState: LocalMvpLifecycleState =
        decisionInput.decision === "approve" ? "human_approved" : "human_rejected"

      const now = new Date().toISOString()
      const updated: LocalMvpRun = {
        ...current,
        state: targetState,
        humanDecision: decisionInput,
        updatedAt: now,
      }

      validateRunIntegrity(updated)

      const filePath = join(this.runsDir, `${runId}.json`)
      try {
        await atomicWriteJson(filePath, updated)
      } catch (err) {
        throw new LocalMvpStoreError(`持久化人工决议失败: ${String((err as Error).message)}`, "STORE_PERSIST_FAILED")
      }

      const frozen = deepCloneAndFreeze(updated)
      this.runs.set(runId, frozen)
      return frozen
    })
  }

  async syncExternalState(runId: string, patch: LocalMvpExternalSyncPatch): Promise<LocalMvpRun> {
    return this.withLock(async () => {
      for (const key of Object.keys(patch)) {
        if (FORBIDDEN_EXTERNAL_SYNC_KEYS.has(key)) {
          throw new LocalMvpStoreError(
            `[FORBIDDEN_EXTERNAL_SYNC_FIELD] 禁止通过外部同步修改核心治理/生命周期字段: ${key}`,
            "FORBIDDEN_EXTERNAL_SYNC_FIELD",
          )
        }
      }
      await this.reloadFromDisk()
      const current = this.runs.get(runId)
      if (!current) throw new LocalMvpStoreError(`未找到工单：${runId}`, "RUN_NOT_FOUND")
      const updated: LocalMvpRun = { ...current, ...patch, updatedAt: new Date().toISOString() }
      validateRunIntegrity(updated)
      const filePath = join(this.runsDir, `${runId}.json`)
      await atomicWriteJson(filePath, updated)
      const frozen = deepCloneAndFreeze(updated)
      this.runs.set(runId, frozen)
      return frozen
    })
  }

  async clear(): Promise<void> {
    return this.withLock(async () => {
      this.runs.clear()
      const files = await fs.readdir(this.runsDir).catch(() => [])
      for (const f of files) {
        if (f.endsWith(".json")) {
          await fs.unlink(join(this.runsDir, f)).catch(() => undefined)
        }
      }
    })
  }
}

export function createLocalMvpStore(options?: { stateDir?: string }): LocalMvpStore {
  return new LocalMvpStore(options)
}

export const localMvpStore = new LocalMvpStore()
