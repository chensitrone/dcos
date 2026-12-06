import "server-only"

import { promises as fs } from "node:fs"
import path from "node:path"

import { scheduledSha256 } from "@/lib/scheduled-workflow/canonical"
import { verifyScheduledWorkflowPolicy } from "@/lib/scheduled-workflow/policy"
import { scheduledProposalReplayCompatible, verifyScheduledWorkProposal } from "@/lib/scheduled-workflow/proposal"
import type {
  ScheduledWorkflowPolicy,
  ScheduledWorkAdmissionDecision,
  ScheduledWorkProposal,
} from "@/lib/scheduled-workflow/types"

export class ScheduledWorkflowStoreError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = "ScheduledWorkflowStoreError"
  }
}

function fail(message: string, code: string): never {
  throw new ScheduledWorkflowStoreError(message, code)
}

async function safeDirectory(dir: string, allowMissing: boolean): Promise<boolean> {
  try {
    const stat = await fs.lstat(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`unsafe scheduled-workflow directory: ${dir}`, "scheduled-workflow-unsafe-path")
    const real = await fs.realpath(dir)
    if (path.resolve(real) !== path.resolve(dir)) fail(`scheduled-workflow directory escapes root: ${dir}`, "scheduled-workflow-unsafe-path")
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && allowMissing) return false
    throw error
  }
}

async function safeFile(file: string, root: string): Promise<void> {
  const stat = await fs.lstat(file)
  if (stat.isSymbolicLink() || !stat.isFile()) fail(`unsafe scheduled-workflow record: ${file}`, "scheduled-workflow-unsafe-path")
  const real = await fs.realpath(file)
  const rel = path.relative(path.resolve(root), path.resolve(real))
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) fail(`scheduled-workflow record escapes root: ${file}`, "scheduled-workflow-unsafe-path")
}

async function ensureWriteDirectory(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  await safeDirectory(dir, false)
}

async function withAppendLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
  await ensureWriteDirectory(dir)
  const lockPath = path.join(dir, ".append.lock")
  let handle: fs.FileHandle | null = null
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      handle = await fs.open(lockPath, "wx")
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  if (!handle) fail("scheduled-workflow append lock timeout", "scheduled-workflow-lock-timeout")
  try {
    return await work()
  } finally {
    await handle.close().catch(() => undefined)
    await fs.unlink(lockPath).catch(() => undefined)
  }
}

async function readJsonFiles<T>(dir: string, validate: (value: T) => void): Promise<T[]> {
  if (!(await safeDirectory(dir, true))) return []
  const names = (await fs.readdir(dir)).filter((name) => name.endsWith(".json")).sort()
  const result: T[] = []
  for (const name of names) {
    const file = path.join(dir, name)
    await safeFile(file, dir)
    let value: T
    try {
      value = JSON.parse(await fs.readFile(file, "utf8")) as T
    } catch (error) {
      fail(`scheduled-workflow record unreadable: ${(error as Error).message}`, "scheduled-workflow-corrupt")
    }
    try {
      validate(value)
    } catch (error) {
      fail((error as Error).message, "scheduled-workflow-corrupt")
    }
    result.push(value)
  }
  return result
}

async function writeExclusive(dir: string, fileName: string, value: unknown): Promise<void> {
  await ensureWriteDirectory(dir)
  try {
    await fs.writeFile(path.join(dir, fileName), `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("scheduled-workflow append collision", "scheduled-workflow-append-conflict")
    throw error
  }
}

function verifyAdmissionDecision(decision: ScheduledWorkAdmissionDecision): void {
  const { decisionDigest, admissionDecisionId, ...base } = decision
  if (scheduledSha256(base) !== decisionDigest) throw new Error("scheduled-admission-digest-mismatch")
  if (decision.schema !== "scheduled-work-admission/v1") throw new Error("scheduled-admission-schema-mismatch")
  if (admissionDecisionId !== `swa-${decision.evaluationKey.slice(0, 24)}`) throw new Error("scheduled-admission-id-mismatch")
  if (![...decision.authorityPrerequisiteRefs].sort().every((value, index) => value === decision.authorityPrerequisiteRefs[index])) throw new Error("scheduled-admission-authority-refs-not-canonical")
  if (![...decision.budgetPrerequisiteRefs].sort().every((value, index) => value === decision.budgetPrerequisiteRefs[index])) throw new Error("scheduled-admission-budget-refs-not-canonical")
  if (
    decision.authority !== "scheduled_admission_dry_run_only"
    || decision.activationAuthorized !== false
    || decision.canCreateExecution !== false
    || decision.requiresExistingExecutionAdmission !== true
    || decision.providerInvocationCount !== 0
    || decision.finalTruthAuthority !== false
  ) throw new Error("scheduled-admission-authority-escalation")
}

export class ScheduledWorkflowPolicyStore {
  constructor(private readonly dir: string) {}

  async list(): Promise<ScheduledWorkflowPolicy[]> {
    return readJsonFiles(this.dir, verifyScheduledWorkflowPolicy)
  }

  async append(policy: ScheduledWorkflowPolicy): Promise<{ policy: ScheduledWorkflowPolicy; reused: boolean }> {
    verifyScheduledWorkflowPolicy(policy)
    return withAppendLock(this.dir, async () => {
      const existing = await this.list()
      const same = existing.find((candidate) => candidate.policyId === policy.policyId)
      if (same) {
        if (same.policyDigest !== policy.policyDigest) fail("scheduled policy idempotency conflict", "scheduled-policy-idempotency-conflict")
        return { policy: same, reused: true }
      }
      if (policy.supersedes) {
        if (!existing.some((candidate) => candidate.policyId === policy.supersedes)) fail("scheduled policy supersedes target missing", "scheduled-policy-invalid")
        if (existing.some((candidate) => candidate.supersedes === policy.supersedes)) fail("scheduled policy supersedes target already replaced", "scheduled-policy-supersede-conflict")
      }
      const fileName = `policy-${scheduledSha256(policy.policyId).slice(0, 32)}.json`
      await writeExclusive(this.dir, fileName, policy)
      return { policy, reused: false }
    })
  }

  async activePolicyId(policyId: string): Promise<string | null> {
    const policies = await this.list()
    const policy = policies.find((candidate) => candidate.policyId === policyId)
    if (!policy) return null
    if (policies.some((candidate) => candidate.supersedes === policyId)) return null
    return policyId
  }
}

export class ScheduledWorkProposalStore {
  constructor(private readonly dir: string) {}

  async list(): Promise<ScheduledWorkProposal[]> {
    return readJsonFiles(this.dir, verifyScheduledWorkProposal)
  }

  async append(proposal: ScheduledWorkProposal): Promise<{ proposal: ScheduledWorkProposal; reused: boolean }> {
    verifyScheduledWorkProposal(proposal)
    return withAppendLock(this.dir, async () => {
      const existing = await this.list()
      const same = existing.find((candidate) => candidate.proposalId === proposal.proposalId)
      if (same) {
        if (!scheduledProposalReplayCompatible(same, proposal)) fail("scheduled proposal idempotency conflict", "scheduled-proposal-idempotency-conflict")
        return { proposal: same, reused: true }
      }
      // Stronger than the design's policy-bound occurrence key: one task+trigger+
      // scheduledFor slot may have only one proposal even if the policy is
      // superseded between duplicate deliveries. This closes the review note
      // about policyDigest creating a second occurrenceKey.
      if (existing.some((candidate) => candidate.occurrenceSlotKey === proposal.occurrenceSlotKey)) {
        fail("scheduled proposal policy-supersede slot conflict", "scheduled-proposal-policy-supersede-conflict")
      }
      const fileName = `${proposal.proposalId}.json`
      await writeExclusive(this.dir, fileName, proposal)
      return { proposal, reused: false }
    })
  }
}

export class ScheduledWorkAdmissionStore {
  constructor(private readonly dir: string) {}

  async list(): Promise<ScheduledWorkAdmissionDecision[]> {
    return readJsonFiles(this.dir, verifyAdmissionDecision)
  }

  async append(decision: ScheduledWorkAdmissionDecision): Promise<{ decision: ScheduledWorkAdmissionDecision; reused: boolean }> {
    verifyAdmissionDecision(decision)
    return withAppendLock(this.dir, async () => {
      const existing = await this.list()
      const same = existing.find((candidate) => candidate.admissionDecisionId === decision.admissionDecisionId)
      if (same) {
        if (same.evaluationKey !== decision.evaluationKey) fail("scheduled admission idempotency conflict", "scheduled-admission-idempotency-conflict")
        return { decision: same, reused: true }
      }
      await writeExclusive(this.dir, `${decision.admissionDecisionId}.json`, decision)
      return { decision, reused: false }
    })
  }
}
