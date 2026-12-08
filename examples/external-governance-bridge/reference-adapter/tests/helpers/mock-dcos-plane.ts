import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { randomBytes } from "node:crypto"
import { computeActionDigest } from "../../src/protocol/canonicalize"
import {
  KeyRing,
  signRequest,
  type SignedHeaders,
  verifyRequestSignature,
} from "../../src/protocol/signature"
import type {
  BridgeAction,
  PreconditionSpec,
  ReceiptPayload,
  ReleasePayload,
} from "../../src/protocol/release-verifier"

export type ControlPlaneProposalState =
  | "PROPOSED"
  | "AUTHORIZED"
  | "HELD"
  | "DENIED"
  | "EXPIRED"
  | "APPROVED"
  | "DISPATCHING"
  | "DELIVERY_FAILED"
  | "RELEASED"
  | "EXECUTING"
  | "EXECUTED"
  | "EXEC_FAILED"
  | "STALE_REJECTED"

export type ObservationState =
  | "NONE"
  | "RECEIPT_PENDING"
  | "RECEIPT_TIMEOUT"
  | "RECONCILIATION_REQUIRED"
  | "RECEIPT_RECEIVED"

export interface ProposalInput {
  proposal_id: string
  system_id: string
  audience: string
  risk_level: "low" | "high" | "forbidden"
  target_resource: string
  action: BridgeAction
  preconditions: PreconditionSpec[]
  callback_url: string
  reconcile_base_url: string
  ttl_ms?: number
}

export interface ControlPlaneRecord {
  proposal: ProposalInput
  action_digest: string
  verdict: "ALLOW" | "HOLD" | "DENY"
  state: ControlPlaneProposalState
  stateHistory: ControlPlaneProposalState[]
  observationState: ObservationState
  observationHistory: ObservationState[]
  hold_id: string | null
  release_id: string | null
  expires_at: string
  receipt?: ReceiptPayload
}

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

/**
 * Lightweight in-memory DCOS Control Plane mock for protocol verification only.
 */
export class MockDcosControlPlane {
  public readonly controlToTargetKeyRing: KeyRing
  public readonly targetToControlKeyRing: KeyRing
  public readonly proposals = new Map<string, ControlPlaneRecord>()
  public readonly releaseToProposal = new Map<string, string>()
  public readonly receivedReceipts: ReceiptPayload[] = []
  private readonly server: Server
  private baseUrlValue = ""

  constructor(params: {
    controlToTargetKeyRing: KeyRing
    targetToControlKeyRing: KeyRing
  }) {
    this.controlToTargetKeyRing = params.controlToTargetKeyRing
    this.targetToControlKeyRing = params.targetToControlKeyRing
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
  }

  get baseUrl(): string {
    return this.baseUrlValue
  }

  get proposalsUrl(): string {
    return `${this.baseUrlValue}/api/v1/bridge/proposals`
  }

  get receiptsUrl(): string {
    return `${this.baseUrlValue}/api/v1/bridge/receipts`
  }

  async start(): Promise<string> {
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

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()))
    })
  }

  private transitionState(rec: ControlPlaneRecord, next: ControlPlaneProposalState): void {
    rec.state = next
    rec.stateHistory.push(next)
  }

  private transitionObservation(rec: ControlPlaneRecord, next: ObservationState): void {
    rec.observationState = next
    rec.observationHistory.push(next)
  }

  async submitProposal(input: ProposalInput): Promise<{ status: number; record: ControlPlaneRecord }> {
    const rawBody = JSON.stringify({
      ...input,
      action_digest: computeActionDigest(input.action),
    })
    const pathWithQuery = "/api/v1/bridge/proposals"
    const headers = signRequest({
      keyRing: this.targetToControlKeyRing,
      method: "POST",
      pathWithQuery,
      rawBody,
    })
    const res = await fetch(this.proposalsUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...headers,
      },
      body: rawBody,
    })
    const record = this.proposals.get(input.proposal_id)
    if (!record) {
      throw new Error(`Proposal ${input.proposal_id} was not recorded (HTTP ${res.status})`)
    }
    return { status: res.status, record }
  }

  approveHold(proposalId: string): ControlPlaneRecord {
    const rec = this.requireProposal(proposalId)
    if (rec.state !== "HELD") {
      throw new Error(`Cannot approve proposal ${proposalId} in state ${rec.state}`)
    }
    this.transitionState(rec, "APPROVED")
    return rec
  }

  denyHold(proposalId: string): ControlPlaneRecord {
    const rec = this.requireProposal(proposalId)
    if (rec.state !== "HELD") {
      throw new Error(`Cannot deny proposal ${proposalId} in state ${rec.state}`)
    }
    this.transitionState(rec, "DENIED")
    return rec
  }

  expireHold(proposalId: string): ControlPlaneRecord {
    const rec = this.requireProposal(proposalId)
    if (rec.state !== "HELD") {
      throw new Error(`Cannot expire proposal ${proposalId} in state ${rec.state}`)
    }
    this.transitionState(rec, "EXPIRED")
    return rec
  }

  buildReleasePayload(
    proposalId: string,
    overrides?: Partial<ReleasePayload>,
  ): ReleasePayload {
    const rec = this.requireProposal(proposalId)
    const releaseId =
      overrides?.release_id ?? rec.release_id ?? `rel_${randomBytes(6).toString("hex")}`
    rec.release_id = releaseId
    this.releaseToProposal.set(releaseId, proposalId)

    const activeKey = this.controlToTargetKeyRing.getActiveKey()
    return {
      proposal_id: rec.proposal.proposal_id,
      hold_id: rec.hold_id,
      release_id: releaseId,
      system_id: rec.proposal.system_id,
      audience: rec.proposal.audience,
      target_resource: rec.proposal.target_resource,
      action: rec.proposal.action,
      action_digest: rec.action_digest,
      preconditions: rec.proposal.preconditions,
      expires_at: rec.expires_at,
      key_id: activeKey.keyId,
      receipt_url: this.receiptsUrl,
      ...overrides,
    }
  }

  signReleaseRequest(
    payload: ReleasePayload,
    options?: {
      callbackUrl?: string
      nonce?: string
      timestampMs?: number
      keyId?: string
    },
  ): {
    url: string
    rawBody: string
    headers: SignedHeaders
  } {
    const url = options?.callbackUrl ?? this.requireProposal(payload.proposal_id).proposal.callback_url
    const parsedUrl = new URL(url)
    const pathWithQuery = `${parsedUrl.pathname}${parsedUrl.search}`
    const rawBody = JSON.stringify(payload)
    const headers = signRequest({
      keyRing: this.controlToTargetKeyRing,
      method: "POST",
      pathWithQuery,
      rawBody,
      nonce: options?.nonce,
      timestampMs: options?.timestampMs,
      keyId: options?.keyId ?? payload.key_id,
    })
    return { url, rawBody, headers }
  }

  async dispatchRelease(
    proposalId: string,
    options?: {
      overrides?: Partial<ReleasePayload>
      nonce?: string
      timestampMs?: number
      keyId?: string
      simulateLostResponse?: boolean
    },
  ): Promise<{
    status: number
    body: Record<string, unknown>
    payload: ReleasePayload
    headers: SignedHeaders
    rawBody: string
  }> {
    const rec = this.requireProposal(proposalId)
    if (
      rec.state !== "AUTHORIZED" &&
      rec.state !== "APPROVED" &&
      rec.state !== "DELIVERY_FAILED"
    ) {
      throw new Error(`Proposal ${proposalId} is not dispatchable in state ${rec.state}`)
    }

    this.transitionState(rec, "DISPATCHING")
    const payload = this.buildReleasePayload(proposalId, options?.overrides)
    const signed = this.signReleaseRequest(payload, {
      nonce: options?.nonce,
      timestampMs: options?.timestampMs,
      keyId: options?.keyId,
    })

    const res = await fetch(signed.url, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...signed.headers,
      },
      body: signed.rawBody,
    })
    const body = (await res.json()) as Record<string, unknown>

    if (options?.simulateLostResponse) {
      this.transitionState(rec, "DELIVERY_FAILED")
      return { status: res.status, body, payload, headers: signed.headers, rawBody: signed.rawBody }
    }

    if (res.status === 202) {
      this.transitionState(rec, "RELEASED")
      this.transitionObservation(rec, "RECEIPT_PENDING")
    } else if (res.status === 200 && body.receipt) {
      const receipt = body.receipt as ReceiptPayload
      rec.receipt = receipt
      this.transitionState(rec, receipt.state)
      this.transitionObservation(rec, "RECEIPT_RECEIVED")
    } else {
      this.transitionState(rec, "DELIVERY_FAILED")
    }

    return { status: res.status, body, payload, headers: signed.headers, rawBody: signed.rawBody }
  }

  markReceiptTimeout(proposalId: string): ControlPlaneRecord {
    const rec = this.requireProposal(proposalId)
    // Spec invariant: MUST NOT overwrite business state to EXEC_FAILED
    this.transitionObservation(rec, "RECEIPT_TIMEOUT")
    this.transitionObservation(rec, "RECONCILIATION_REQUIRED")
    return rec
  }

  async reconcileRelease(proposalId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const rec = this.requireProposal(proposalId)
    if (!rec.release_id) {
      throw new Error(`Proposal ${proposalId} has no release_id to reconcile`)
    }
    const reconcileUrl = `${rec.proposal.reconcile_base_url}/${encodeURIComponent(rec.release_id)}`
    const parsedUrl = new URL(reconcileUrl)
    const pathWithQuery = `${parsedUrl.pathname}${parsedUrl.search}`
    const headers = signRequest({
      keyRing: this.controlToTargetKeyRing,
      method: "GET",
      pathWithQuery,
      rawBody: "",
    })
    const res = await fetch(reconcileUrl, {
      method: "GET",
      headers,
    })
    const body = (await res.json()) as Record<string, unknown>
    if (res.status === 200 && body.receipt) {
      const receipt = body.receipt as ReceiptPayload
      rec.receipt = receipt
      this.transitionState(rec, receipt.state)
      this.transitionObservation(rec, "RECEIPT_RECEIVED")
    }
    return { status: res.status, body }
  }

  async waitForProposalState(
    proposalId: string,
    expected: ControlPlaneProposalState,
    timeoutMs = 3000,
  ): Promise<ControlPlaneRecord> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const rec = this.proposals.get(proposalId)
      if (rec && rec.state === expected) {
        return rec
      }
      await new Promise((r) => setTimeout(r, 15))
    }
    const current = this.proposals.get(proposalId)?.state ?? "<missing>"
    throw new Error(`Timed out waiting for ${proposalId} to reach ${expected} (current: ${current})`)
  }

  private requireProposal(proposalId: string): ControlPlaneRecord {
    const rec = this.proposals.get(proposalId)
    if (!rec) throw new Error(`Unknown proposal: ${proposalId}`)
    return rec
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase()
    const pathWithQuery = req.url ?? "/"
    const url = new URL(pathWithQuery, "http://127.0.0.1")
    const rawBody = await readBody(req)

    const sig = verifyRequestSignature({
      keyRing: this.targetToControlKeyRing,
      method,
      pathWithQuery,
      rawBody,
      headers: req.headers,
    })
    if (!sig.ok) {
      sendJson(res, sig.statusCode, { error_code: sig.errorCode, message: sig.message })
      return
    }

    if (method === "POST" && url.pathname === "/api/v1/bridge/proposals") {
      const input = JSON.parse(rawBody) as ProposalInput & { action_digest: string }
      const verdict =
        input.risk_level === "low" ? "ALLOW" : input.risk_level === "high" ? "HOLD" : "DENY"
      const initialState: ControlPlaneProposalState =
        verdict === "ALLOW" ? "AUTHORIZED" : verdict === "HOLD" ? "HELD" : "DENIED"
      const holdId = verdict === "HOLD" ? `hold_${randomBytes(4).toString("hex")}` : null
      const expiresAt = new Date(Date.now() + (input.ttl_ms ?? 60_000)).toISOString()

      const rec: ControlPlaneRecord = {
        proposal: input,
        action_digest: input.action_digest,
        verdict,
        state: initialState,
        stateHistory: ["PROPOSED", initialState],
        observationState: "NONE",
        observationHistory: ["NONE"],
        hold_id: holdId,
        release_id: null,
        expires_at: expiresAt,
      }
      this.proposals.set(input.proposal_id, rec)
      sendJson(res, 200, {
        proposal_id: input.proposal_id,
        verdict,
        state: initialState,
        hold_id: holdId,
        expires_at: expiresAt,
      })
      return
    }

    if (method === "POST" && url.pathname === "/api/v1/bridge/receipts") {
      const receipt = JSON.parse(rawBody) as ReceiptPayload
      this.receivedReceipts.push(receipt)
      const proposalId = this.releaseToProposal.get(receipt.release_id)
      if (!proposalId) {
        sendJson(res, 404, { error_code: "ERR_RELEASE_NOT_FOUND" })
        return
      }
      const rec = this.proposals.get(proposalId)
      if (rec) {
        rec.receipt = receipt
        this.transitionState(rec, receipt.state)
        if (receipt.state !== "EXECUTING") {
          this.transitionObservation(rec, "RECEIPT_RECEIVED")
        }
      }
      sendJson(res, 200, {
        acknowledged: true,
        release_id: receipt.release_id,
        state: receipt.state,
      })
      return
    }

    sendJson(res, 404, { error_code: "ERR_NOT_FOUND" })
  }
}
