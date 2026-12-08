import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { IdempotencyStore } from "./idempotency/store"
import { KeyRing, verifyRequestSignature } from "./protocol/signature"
import {
  type ReleasePayload,
  type ReleaseRecord,
  type ReleaseState,
  verifyReleaseRequest,
} from "./protocol/release-verifier"
import { PreconditionRegistry, type ServiceStatus } from "./preconditions/registry"
import { checkFileSha256Precondition } from "./preconditions/file-sha256"
import { checkServiceHealthPrecondition } from "./preconditions/service-health"
import { SandboxExecutor, SideEffectTracker, StalePreconditionError } from "./execution/executor"
import { buildReceipt, ReceiptReporter } from "./execution/receipt"

export interface ReferenceAdapterConfig {
  systemId: string
  audience: string
  sandboxDir: string
  store: IdempotencyStore
  controlToTargetKeyRing: KeyRing
  targetToControlKeyRing: KeyRing
  serviceStates?: Map<string, ServiceStatus>
  receiptMaxRetries?: number
  receiptBaseDelayMs?: number
  isReceiptOutboundBlocked?: () => boolean
  /**
   * Optional test fault hook: if true, aborts the worker immediately after
   * executing the side effect and writing the execution evidence ledger,
   * before updating releases.json to EXECUTED or sending the receipt.
   */
  simulateCrashAfterExecution?: () => boolean
  staleRecoveryThresholdMs?: number
  nowMs?: () => number
  maxClockSkewMs?: number
}

const TERMINAL_STATES: ReadonlySet<ReleaseState> = new Set([
  "EXECUTED",
  "EXEC_FAILED",
  "STALE_REJECTED",
])

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  })
  res.end(payload)
}

export class ReferenceAdapterServer {
  public readonly store: IdempotencyStore
  public readonly tracker: SideEffectTracker
  public readonly serviceStates: Map<string, ServiceStatus>
  public readonly preconditions: PreconditionRegistry
  private readonly executor: SandboxExecutor
  private readonly receiptReporter: ReceiptReporter
  private readonly server: Server
  private readonly pendingJobs = new Set<Promise<void>>()
  private readonly staleRecoveryThresholdMs: number
  private baseUrlValue = ""

  constructor(private readonly config: ReferenceAdapterConfig) {
    this.store = config.store
    this.tracker = new SideEffectTracker()
    this.serviceStates = config.serviceStates ?? new Map<string, ServiceStatus>()
    this.staleRecoveryThresholdMs = config.staleRecoveryThresholdMs ?? 30_000
    this.preconditions = new PreconditionRegistry()
    this.preconditions.register("file_sha256", checkFileSha256Precondition)
    this.preconditions.register("service_health", checkServiceHealthPrecondition)

    this.executor = new SandboxExecutor(config.sandboxDir, this.serviceStates, this.tracker)
    this.receiptReporter = new ReceiptReporter({
      targetToControlKeyRing: config.targetToControlKeyRing,
      maxRetries: config.receiptMaxRetries ?? 3,
      baseDelayMs: config.receiptBaseDelayMs ?? 15,
      isOutboundBlocked: config.isReceiptOutboundBlocked,
    })

    this.server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
  }

  get baseUrl(): string {
    return this.baseUrlValue
  }

  get releaseUrl(): string {
    return `${this.baseUrlValue}/release`
  }

  get reconcileBaseUrl(): string {
    return `${this.baseUrlValue}/receipts`
  }

  async recoverStaleInFlight(): Promise<ReleaseRecord[]> {
    const nowMs = this.config.nowMs ? this.config.nowMs() : Date.now()
    return this.store.recoverStaleReleases({
      nowMs,
      staleThresholdMs: this.staleRecoveryThresholdMs,
    })
  }

  async start(): Promise<string> {
    // Perform crash recovery scan before accepting traffic
    await this.recoverStaleInFlight()

    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject)
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject)
        resolve()
      })
    })
    const addr = this.server.address() as AddressInfo
    this.baseUrlValue = `http://127.0.0.1:${addr.port}`
    return this.baseUrlValue
  }

  async drain(): Promise<void> {
    while (this.pendingJobs.size > 0) {
      await Promise.allSettled(Array.from(this.pendingJobs))
    }
  }

  async close(): Promise<void> {
    await this.drain()
    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()))
    })
  }

  private scheduleExecution(release: ReleasePayload): void {
    const job = (async () => {
      try {
        // 1. Secondary precondition verification immediately before execution
        const pre = await this.preconditions.evaluateAll(release.preconditions, {
          sandboxDir: this.config.sandboxDir,
          serviceStates: this.serviceStates,
        })
        if (!pre.ok) {
          const receipt = buildReceipt({
            release,
            state: "STALE_REJECTED",
            errorCode: "ERR_PRECONDITION_FAILED",
            errorMessage: pre.reason,
            evidence: {
              execution_count: 0,
              failed_precondition: {
                type: pre.failedType,
                reason: pre.reason,
              },
            },
          })
          await this.store.updateRelease(release.release_id, (curr) => ({
            ...curr,
            state: "STALE_REJECTED",
            updated_at: new Date().toISOString(),
            receipt,
          }))
          await this.receiptReporter.report(release.receipt_url, receipt)
          return
        }

        // 2. Transition to EXECUTING and report progress
        const executingReceipt = buildReceipt({
          release,
          state: "EXECUTING",
          evidence: { execution_count: 0 },
        })
        await this.store.updateRelease(release.release_id, (curr) => ({
          ...curr,
          state: "EXECUTING",
          updated_at: new Date().toISOString(),
        }))
        await this.receiptReporter.report(release.receipt_url, executingReceipt)

        // 3. Execute sandbox side effect once (with tightened pre-write file_sha256 re-check)
        const evidence = await this.executor.execute(release)
        const executedAt = new Date().toISOString()

        // 4. Persist durable execution evidence ledger immediately after side effect
        await this.store.recordExecutionEvidence({
          release_id: release.release_id,
          proposal_id: release.proposal_id,
          hold_id: release.hold_id,
          system_id: release.system_id,
          action_digest: release.action_digest,
          executed_at: executedAt,
          evidence,
        })

        // Optional crash-simulation hook for CT-12: crash after execution & evidence write, before release finalization/receipt
        if (this.config.simulateCrashAfterExecution?.()) {
          return
        }

        const doneReceipt = buildReceipt({
          release,
          state: "EXECUTED",
          executedAt,
          evidence,
        })
        await this.store.updateRelease(release.release_id, (curr) => ({
          ...curr,
          state: "EXECUTED",
          updated_at: executedAt,
          receipt: doneReceipt,
        }))
        await this.receiptReporter.report(release.receipt_url, doneReceipt)
      } catch (err) {
        if (err instanceof StalePreconditionError) {
          const receipt = buildReceipt({
            release,
            state: "STALE_REJECTED",
            errorCode: "ERR_PRECONDITION_FAILED",
            errorMessage: err.reason,
            evidence: {
              execution_count: 0,
              failed_precondition: {
                type: err.failedType,
                reason: err.reason,
              },
            },
          })
          await this.store.updateRelease(release.release_id, (curr) => ({
            ...curr,
            state: "STALE_REJECTED",
            updated_at: new Date().toISOString(),
            receipt,
          }))
          await this.receiptReporter.report(release.receipt_url, receipt)
          return
        }

        const failedReceipt = buildReceipt({
          release,
          state: "EXEC_FAILED",
          errorCode: "ERR_EXECUTION_FAILED",
          errorMessage: (err as Error).message,
          evidence: { execution_count: this.tracker.getCount(release.release_id) },
        })
        await this.store.updateRelease(release.release_id, (curr) => ({
          ...curr,
          state: "EXEC_FAILED",
          updated_at: new Date().toISOString(),
          receipt: failedReceipt,
        }))
        await this.receiptReporter.report(release.receipt_url, failedReceipt)
      }
    })()

    this.pendingJobs.add(job)
    void job.finally(() => {
      this.pendingJobs.delete(job)
    })
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase()
    const pathWithQuery = req.url ?? "/"
    const url = new URL(pathWithQuery, "http://127.0.0.1")

    // Route 1: POST /release
    if (method === "POST" && url.pathname === "/release") {
      const rawBody = await readBody(req)
      const nowMs = this.config.nowMs ? this.config.nowMs() : Date.now()
      const verified = verifyReleaseRequest({
        keyRing: this.config.controlToTargetKeyRing,
        expectedSystemId: this.config.systemId,
        expectedAudience: this.config.audience,
        method,
        pathWithQuery,
        rawBody,
        headers: req.headers,
        nowMs,
        maxClockSkewMs: this.config.maxClockSkewMs,
      })

      if (!verified.ok) {
        sendJson(res, verified.statusCode, {
          accepted: false,
          error_code: verified.errorCode,
          message: verified.message,
        })
        return
      }

      const { release, nonce } = verified
      const nowIso = new Date(nowMs).toISOString()
      const initialRecord: ReleaseRecord = {
        release_id: release.release_id,
        proposal_id: release.proposal_id,
        hold_id: release.hold_id,
        system_id: release.system_id,
        audience: release.audience,
        target_resource: release.target_resource,
        action_digest: release.action_digest,
        key_id: release.key_id,
        state: "RELEASED",
        accepted_at: nowIso,
        updated_at: nowIso,
      }

      // Single atomic lock-protected Nonce + Authorization Conflict + Release Accept
      const outcome = await this.store.acceptReleaseWithNonce(
        nonce,
        { recordedAt: nowIso, releaseId: release.release_id },
        initialRecord,
      )

      if (outcome.kind === "nonce_replay") {
        sendJson(res, 409, {
          accepted: false,
          error_code: "ERR_NONCE_REPLAY",
          message: `Duplicate X-DCOS-Nonce rejected: ${nonce}`,
        })
        return
      }

      if (outcome.kind === "release_conflict") {
        sendJson(res, 409, {
          accepted: false,
          error_code: "ERR_RELEASE_ID_CONFLICT",
          mismatched_fields: outcome.mismatchedFields,
          message: `Release ${release.release_id} conflicts with existing authorization on: ${outcome.mismatchedFields.join(", ")}`,
        })
        return
      }

      if (outcome.kind === "proposal_conflict") {
        sendJson(res, 409, {
          accepted: false,
          error_code: "ERR_PROPOSAL_RELEASE_CONFLICT",
          existing_release_id: outcome.existing.release_id,
          message: `Proposal ${release.proposal_id} is already bound to release ${outcome.existing.release_id}`,
        })
        return
      }

      if (outcome.kind === "idempotent_replay") {
        const { record } = outcome
        if (TERMINAL_STATES.has(record.state) && record.receipt) {
          sendJson(res, 200, {
            accepted: true,
            idempotent_replay: true,
            release_id: record.release_id,
            state: record.state,
            reconciliation_required: Boolean(record.reconciliation_required),
            receipt: record.receipt,
          })
          return
        }
        sendJson(res, 202, {
          accepted: true,
          idempotent_replay: true,
          release_id: record.release_id,
          state: record.state,
          reconciliation_required: Boolean(record.reconciliation_required),
        })
        return
      }

      // Fresh release durably persisted -> acknowledge 202 Accepted immediately, execute asynchronously
      sendJson(res, 202, {
        accepted: true,
        idempotent_replay: false,
        release_id: outcome.record.release_id,
        state: "RELEASED",
      })
      this.scheduleExecution(release)
      return
    }

    // Route 2: GET /receipts/:releaseId (or alias GET /release/:releaseId)
    const reconcileMatch = /^\/(?:receipts|release)\/([^/]+)$/.exec(url.pathname)
    if (method === "GET" && reconcileMatch) {
      const nowMs = this.config.nowMs ? this.config.nowMs() : Date.now()
      const sig = verifyRequestSignature({
        keyRing: this.config.controlToTargetKeyRing,
        method,
        pathWithQuery,
        rawBody: "",
        headers: req.headers,
        nowMs,
        maxClockSkewMs: this.config.maxClockSkewMs,
      })
      if (!sig.ok) {
        sendJson(res, sig.statusCode, {
          error_code: sig.errorCode,
          message: sig.message,
        })
        return
      }

      // Run crash-recovery scan on reconciliation path as well
      await this.recoverStaleInFlight()

      const releaseId = decodeURIComponent(reconcileMatch[1])
      const record = await this.store.getRelease(releaseId)
      if (!record) {
        sendJson(res, 404, {
          error_code: "ERR_RELEASE_NOT_FOUND",
          message: `Release not found: ${releaseId}`,
        })
        return
      }

      sendJson(res, 200, {
        release_id: record.release_id,
        state: record.state,
        reconciliation_required: Boolean(record.reconciliation_required),
        recovered_from_crash: Boolean(record.recovered_from_crash),
        receipt: record.receipt ?? null,
      })
      return
    }

    sendJson(res, 404, { error_code: "ERR_NOT_FOUND", message: "Unknown route" })
  }
}
