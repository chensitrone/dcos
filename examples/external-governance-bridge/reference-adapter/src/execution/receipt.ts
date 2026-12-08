import type {
  ExecutionEvidence,
  ReceiptPayload,
  ReleasePayload,
  ReleaseState,
} from "../protocol/release-verifier"
import { KeyRing, signRequest } from "../protocol/signature"

export function buildReceipt(params: {
  release: ReleasePayload
  state: Exclude<ReleaseState, "RELEASED" | "RECONCILIATION_REQUIRED">
  evidence: ExecutionEvidence
  errorCode?: string | null
  errorMessage?: string | null
  executedAt?: string
}): ReceiptPayload {
  return {
    release_id: params.release.release_id,
    proposal_id: params.release.proposal_id,
    hold_id: params.release.hold_id,
    system_id: params.release.system_id,
    state: params.state,
    action_digest: params.release.action_digest,
    executed_at: params.executedAt ?? new Date().toISOString(),
    error_code: params.errorCode ?? null,
    error_message: params.errorMessage ?? null,
    evidence: params.evidence,
  }
}

export interface ReceiptReporterOptions {
  targetToControlKeyRing: KeyRing
  maxRetries?: number
  baseDelayMs?: number
  /** Optional test fault hook to simulate outbound receipt network partition */
  isOutboundBlocked?: () => boolean
}

export interface ReceiptSendResult {
  delivered: boolean
  attempts: number
  lastStatus?: number
  lastError?: string
}

export class ReceiptReporter {
  private readonly maxRetries: number
  private readonly baseDelayMs: number

  constructor(private readonly options: ReceiptReporterOptions) {
    this.maxRetries = options.maxRetries ?? 3
    this.baseDelayMs = options.baseDelayMs ?? 15
  }

  async report(receiptUrl: string, receipt: ReceiptPayload): Promise<ReceiptSendResult> {
    const url = new URL(receiptUrl)
    const pathWithQuery = `${url.pathname}${url.search}`
    const rawBody = JSON.stringify(receipt)

    let lastStatus: number | undefined
    let lastError: string | undefined

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      if (this.options.isOutboundBlocked?.()) {
        lastError = "SIMULATED_OUTBOUND_NETWORK_PARTITION"
      } else {
        try {
          const signedHeaders = signRequest({
            keyRing: this.options.targetToControlKeyRing,
            method: "POST",
            pathWithQuery,
            rawBody,
          })
          const res = await fetch(receiptUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json; charset=utf-8",
              ...signedHeaders,
            },
            body: rawBody,
          })
          lastStatus = res.status
          if (res.ok) {
            return { delivered: true, attempts: attempt, lastStatus }
          }
          lastError = `HTTP ${res.status}`
        } catch (err) {
          lastError = (err as Error).message
        }
      }

      if (attempt < this.maxRetries) {
        const delayMs = this.baseDelayMs * Math.pow(2, attempt - 1)
        await new Promise((r) => setTimeout(r, delayMs))
      }
    }

    return {
      delivered: false,
      attempts: this.maxRetries,
      lastStatus,
      lastError,
    }
  }
}
