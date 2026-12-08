import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { NextRequest } from "next/server"
import { checkDcosHumanSignoffAccess } from "@/lib/dcos-operator-auth"
import { withFileLock } from "@/lib/mcp-bridge/governance"

interface KeyEntry {
  key_id: string
  secret: string
  status: "active" | "retiring" | "revoked"
}

interface ControlPlaneCliConfig {
  state_dir: string
  control_to_target_keys: KeyEntry[]
  target_to_control_keys: KeyEntry[]
}

interface ProposalRecord {
  proposal_id: string
  system_id: string
  audience: string
  risk_level: "low" | "high" | "forbidden"
  target_resource: string
  action: Record<string, unknown>
  action_digest: string
  preconditions: Array<Record<string, unknown>>
  callback_url: string
  reconcile_base_url: string
  verdict: "ALLOW" | "HOLD" | "DENY"
  state: string
  state_history: string[]
  observation_state: string
  observation_history: string[]
  hold_id: string | null
  release_id: string | null
  expires_at: string
  receipt: Record<string, unknown> | null
}

function canonicalizeJson(value: unknown): string {
  if (value === null) return "null"
  const t = typeof value
  if (t === "boolean" || t === "string" || t === "number") return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalizeJson(v))).join(",")}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(",")}}`
}

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex")
}

function computeActionDigest(action: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJson(action))}`
}

function hmacHex(secret: string, canonical: string): string {
  return createHmac("sha256", secret).update(canonical, "utf8").digest("hex")
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false
  const ba = Buffer.from(a, "utf8")
  const bb = Buffer.from(b, "utf8")
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

function signHttpRequest(params: {
  keys: KeyEntry[]
  method: string
  pathWithQuery: string
  rawBody: string
  nonce?: string
}): Record<string, string> {
  const active = params.keys.find((k) => k.status === "active")
  if (!active) throw new Error("No active signing key configured")
  const timestamp = String(Date.now())
  const nonce = params.nonce ?? randomBytes(16).toString("hex")
  const canonical = [
    params.method.toUpperCase(),
    params.pathWithQuery,
    active.key_id,
    timestamp,
    nonce,
    sha256Hex(params.rawBody),
  ].join("\n")
  return {
    "x-dcos-key-id": active.key_id,
    "x-dcos-timestamp": timestamp,
    "x-dcos-nonce": nonce,
    "x-dcos-signature": hmacHex(active.secret, canonical),
  }
}

function verifyHttpRequest(params: {
  keys: KeyEntry[]
  method: string
  pathWithQuery: string
  rawBody: string
  headers: IncomingMessage["headers"]
}): { ok: true; keyId: string } | { ok: false; status: number; code: string; message: string } {
  const read = (name: string): string | undefined => {
    const v = params.headers[name]
    return Array.isArray(v) ? v[0] : v
  }
  const keyId = read("x-dcos-key-id")
  const ts = read("x-dcos-timestamp")
  const nonce = read("x-dcos-nonce")
  const sig = read("x-dcos-signature")
  if (!keyId || !ts || !nonce || !sig) {
    return { ok: false, status: 401, code: "ERR_INVALID_SIGNATURE", message: "Missing auth headers" }
  }
  const tsMs = Number(ts)
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > 300_000) {
    return { ok: false, status: 401, code: "ERR_TIMESTAMP_SKEW", message: "Timestamp out of window" }
  }
  const key = params.keys.find((k) => k.key_id === keyId && (k.status === "active" || k.status === "retiring"))
  if (!key) {
    return { ok: false, status: 401, code: "ERR_INVALID_SIGNATURE", message: `Unknown key: ${keyId}` }
  }
  const canonical = [
    params.method.toUpperCase(),
    params.pathWithQuery,
    keyId,
    ts,
    nonce,
    sha256Hex(params.rawBody),
  ].join("\n")
  const expected = hmacHex(key.secret, canonical)
  if (!timingSafeHexEqual(sig.toLowerCase(), expected.toLowerCase())) {
    return { ok: false, status: 401, code: "ERR_INVALID_SIGNATURE", message: "Invalid signature" }
  }
  return { ok: true, keyId }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer | string) => chunks.push(typeof c === "string" ? Buffer.from(c) : c))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  })
  res.end(payload)
}

async function readLedger(ledgerPath: string): Promise<Record<string, ProposalRecord>> {
  try {
    return JSON.parse(await readFile(ledgerPath, "utf8")) as Record<string, ProposalRecord>
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw err
  }
}

async function writeLedgerAtomic(ledgerPath: string, data: Record<string, ProposalRecord>): Promise<void> {
  await mkdir(path.dirname(ledgerPath), { recursive: true })
  const tmp = `${ledgerPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf8")
  await rename(tmp, ledgerPath)
}

function toNextRequest(req: IncomingMessage, url: string): NextRequest {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v)
    else if (Array.isArray(v) && v[0]) headers.set(k, v[0])
  }
  return new NextRequest(url, { method: req.method ?? "POST", headers })
}

async function main() {
  const configArgIndex = process.argv.indexOf("--config")
  if (configArgIndex === -1 || !process.argv[configArgIndex + 1]) {
    throw new Error("Usage: dcos-control-plane-cli.ts --config <path>")
  }
  const cfg = JSON.parse(await readFile(process.argv[configArgIndex + 1], "utf8")) as ControlPlaneCliConfig
  const ledgerPath = path.join(cfg.state_dir, "dcos-bridge-ledger.json")
  const lockPath = path.join(cfg.state_dir, "dcos-bridge-ledger.lock")

  let baseUrl = ""

  async function dispatchSignedRelease(
    rec: ProposalRecord,
    options?: { simulateLostResponse?: boolean },
  ): Promise<{ httpStatus: number; responseBody: Record<string, unknown>; releaseId: string }> {
    const activeKey = cfg.control_to_target_keys.find((k) => k.status === "active")
    if (!activeKey) throw new Error("No active control_to_target key")

    const releaseId = rec.release_id ?? `rel_${randomBytes(6).toString("hex")}`
    const releasePayload = {
      proposal_id: rec.proposal_id,
      hold_id: rec.hold_id,
      release_id: releaseId,
      system_id: rec.system_id,
      audience: rec.audience,
      target_resource: rec.target_resource,
      action: rec.action,
      action_digest: rec.action_digest,
      preconditions: rec.preconditions,
      expires_at: rec.expires_at,
      key_id: activeKey.key_id,
      receipt_url: `${baseUrl}/api/v1/bridge/receipts`,
    }

    await withFileLock(lockPath, async () => {
      const ledger = await readLedger(ledgerPath)
      const current = ledger[rec.proposal_id]
      current.release_id = releaseId
      current.state = "DISPATCHING"
      current.state_history.push("DISPATCHING")
      await writeLedgerAtomic(ledgerPath, ledger)
    })

    const targetUrl = new URL(rec.callback_url)
    const pathWithQuery = `${targetUrl.pathname}${targetUrl.search}`
    const rawBody = JSON.stringify(releasePayload)
    const signedHeaders = signHttpRequest({
      keys: cfg.control_to_target_keys,
      method: "POST",
      pathWithQuery,
      rawBody,
    })

    const res = await fetch(rec.callback_url, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...signedHeaders,
      },
      body: rawBody,
    })
    const responseBody = (await res.json()) as Record<string, unknown>

    await withFileLock(lockPath, async () => {
      const ledger = await readLedger(ledgerPath)
      const current = ledger[rec.proposal_id]
      if (options?.simulateLostResponse) {
        current.state = "DELIVERY_FAILED"
        current.state_history.push("DELIVERY_FAILED")
      } else if (res.status === 202) {
        current.state = "RELEASED"
        current.state_history.push("RELEASED")
        current.observation_state = "RECEIPT_PENDING"
        current.observation_history.push("RECEIPT_PENDING")
      } else if (res.status === 200 && responseBody.receipt) {
        const receipt = responseBody.receipt as Record<string, unknown>
        current.receipt = receipt
        current.state = String(receipt.state)
        current.state_history.push(current.state)
        current.observation_state = "RECEIPT_RECEIVED"
        current.observation_history.push("RECEIPT_RECEIVED")
      } else {
        current.state = "DELIVERY_FAILED"
        current.state_history.push("DELIVERY_FAILED")
      }
      await writeLedgerAtomic(ledgerPath, ledger)
    })

    return { httpStatus: res.status, responseBody, releaseId }
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? "GET").toUpperCase()
        const pathWithQuery = req.url ?? "/"
        const url = new URL(pathWithQuery, "http://127.0.0.1")
        const rawBody = method === "POST" ? await readBody(req) : ""

        // 1. Target -> DCOS: POST /api/v1/bridge/proposals
        if (method === "POST" && url.pathname === "/api/v1/bridge/proposals") {
          const auth = verifyHttpRequest({
            keys: cfg.target_to_control_keys,
            method,
            pathWithQuery,
            rawBody,
            headers: req.headers,
          })
          if (!auth.ok) {
            sendJson(res, auth.status, { error_code: auth.code, message: auth.message })
            return
          }
          const body = JSON.parse(rawBody) as Record<string, unknown>
          const risk = body.risk_level as "low" | "high" | "forbidden"
          const verdict = risk === "low" ? "ALLOW" : risk === "high" ? "HOLD" : "DENY"
          const initState = verdict === "ALLOW" ? "AUTHORIZED" : verdict === "HOLD" ? "HELD" : "DENIED"
          const holdId = verdict === "HOLD" ? `hold_${randomBytes(4).toString("hex")}` : null
          const actionDigest =
            typeof body.action_digest === "string"
              ? body.action_digest
              : computeActionDigest(body.action)
          const record: ProposalRecord = {
            proposal_id: String(body.proposal_id),
            system_id: String(body.system_id),
            audience: String(body.audience),
            risk_level: risk,
            target_resource: String(body.target_resource),
            action: body.action as Record<string, unknown>,
            action_digest: actionDigest,
            preconditions: (body.preconditions as Array<Record<string, unknown>>) ?? [],
            callback_url: String(
              (body.delivery as { callback_url?: string } | undefined)?.callback_url ??
                body.callback_url,
            ),
            reconcile_base_url: String(
              (body.delivery as { reconcile_base_url?: string } | undefined)?.reconcile_base_url ??
                body.reconcile_base_url,
            ),
            verdict,
            state: initState,
            state_history: ["PROPOSED", initState],
            observation_state: "NONE",
            observation_history: ["NONE"],
            hold_id: holdId,
            release_id: null,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            receipt: null,
          }
          await withFileLock(lockPath, async () => {
            const ledger = await readLedger(ledgerPath)
            ledger[record.proposal_id] = record
            await writeLedgerAtomic(ledgerPath, ledger)
          })
          sendJson(res, 200, {
            proposal_id: record.proposal_id,
            verdict: record.verdict,
            state: record.state,
            hold_id: record.hold_id,
            expires_at: record.expires_at,
          })
          return
        }

        // 2. Human Sign-off (real DCOS_HUMAN_SIGNOFF_TOKEN isolation): POST /api/v1/bridge/holds/:holdId/signoff
        const signoffMatch = /^\/api\/v1\/bridge\/holds\/([^/]+)\/signoff$/.exec(url.pathname)
        if (method === "POST" && signoffMatch) {
          const nextReq = toNextRequest(req, `${baseUrl}${pathWithQuery}`)
          const humanAccess = checkDcosHumanSignoffAccess(nextReq)
          if (!humanAccess.ok) {
            sendJson(res, humanAccess.status, {
              ok: false,
              code: humanAccess.code,
              error: humanAccess.error,
            })
            return
          }
          const holdId = decodeURIComponent(signoffMatch[1])
          const body = rawBody ? (JSON.parse(rawBody) as { action?: string; simulateLostResponse?: boolean }) : {}
          const action = body.action ?? "approve"

          let targetRec: ProposalRecord | null = null
          await withFileLock(lockPath, async () => {
            const ledger = await readLedger(ledgerPath)
            const found = Object.values(ledger).find((r) => r.hold_id === holdId)
            if (!found) return
            if (action === "approve") {
              found.state = "APPROVED"
              found.state_history.push("APPROVED")
            } else {
              found.state = "DENIED"
              found.state_history.push("DENIED")
            }
            targetRec = { ...found }
            await writeLedgerAtomic(ledgerPath, ledger)
          })

          if (!targetRec) {
            sendJson(res, 404, { ok: false, error_code: "HOLD_NOT_FOUND" })
            return
          }

          if (action !== "approve") {
            sendJson(res, 200, { ok: true, state: "DENIED" })
            return
          }

          const dispatch = await dispatchSignedRelease(targetRec, {
            simulateLostResponse: Boolean(body.simulateLostResponse),
          })
          sendJson(res, 200, {
            ok: true,
            hold_id: holdId,
            release_id: dispatch.releaseId,
            adapter_http_status: dispatch.httpStatus,
            adapter_response: dispatch.responseBody,
          })
          return
        }

        // 3. Control-plane retry of an existing release_id with a NEW Nonce: POST /api/v1/bridge/proposals/:id/retry-release
        const retryMatch = /^\/api\/v1\/bridge\/proposals\/([^/]+)\/retry-release$/.exec(url.pathname)
        if (method === "POST" && retryMatch) {
          const proposalId = decodeURIComponent(retryMatch[1])
          const ledger = await readLedger(ledgerPath)
          const rec = ledger[proposalId]
          if (!rec) {
            sendJson(res, 404, { ok: false, error_code: "PROPOSAL_NOT_FOUND" })
            return
          }
          const dispatch = await dispatchSignedRelease(rec)
          sendJson(res, 200, {
            ok: true,
            release_id: dispatch.releaseId,
            adapter_http_status: dispatch.httpStatus,
            adapter_response: dispatch.responseBody,
          })
          return
        }

        // 4. Target -> DCOS async receipt: POST /api/v1/bridge/receipts
        if (method === "POST" && url.pathname === "/api/v1/bridge/receipts") {
          const auth = verifyHttpRequest({
            keys: cfg.target_to_control_keys,
            method,
            pathWithQuery,
            rawBody,
            headers: req.headers,
          })
          if (!auth.ok) {
            sendJson(res, auth.status, { error_code: auth.code, message: auth.message })
            return
          }
          const receipt = JSON.parse(rawBody) as Record<string, unknown>
          const releaseId = String(receipt.release_id)
          let found = false
          await withFileLock(lockPath, async () => {
            const ledger = await readLedger(ledgerPath)
            const rec = Object.values(ledger).find((r) => r.release_id === releaseId)
            if (!rec) return
            found = true
            rec.receipt = receipt
            rec.state = String(receipt.state)
            rec.state_history.push(rec.state)
            if (rec.state !== "EXECUTING") {
              rec.observation_state = "RECEIPT_RECEIVED"
              rec.observation_history.push("RECEIPT_RECEIVED")
            }
            await writeLedgerAtomic(ledgerPath, ledger)
          })
          if (!found) {
            sendJson(res, 404, { error_code: "ERR_RELEASE_NOT_FOUND" })
            return
          }
          sendJson(res, 200, { acknowledged: true, release_id: releaseId, state: receipt.state })
          return
        }

        // 5. Mark receipt timeout -> RECONCILIATION_REQUIRED (never overwrites to EXEC_FAILED)
        const timeoutMatch = /^\/api\/v1\/bridge\/proposals\/([^/]+)\/receipt-timeout$/.exec(url.pathname)
        if (method === "POST" && timeoutMatch) {
          const proposalId = decodeURIComponent(timeoutMatch[1])
          let updated: ProposalRecord | null = null
          await withFileLock(lockPath, async () => {
            const ledger = await readLedger(ledgerPath)
            const rec = ledger[proposalId]
            if (!rec) return
            rec.observation_state = "RECONCILIATION_REQUIRED"
            rec.observation_history.push("RECEIPT_TIMEOUT", "RECONCILIATION_REQUIRED")
            updated = { ...rec }
            await writeLedgerAtomic(ledgerPath, ledger)
          })
          if (!updated) {
            sendJson(res, 404, { ok: false, error_code: "PROPOSAL_NOT_FOUND" })
            return
          }
          sendJson(res, 200, { ok: true, proposal: updated })
          return
        }

        // 6. Active reconciliation pull: DCOS -> Target GET {reconcile_base_url}/{release_id}
        const reconMatch = /^\/api\/v1\/bridge\/proposals\/([^/]+)\/reconcile$/.exec(url.pathname)
        if (method === "POST" && reconMatch) {
          const proposalId = decodeURIComponent(reconMatch[1])
          const ledger = await readLedger(ledgerPath)
          const rec = ledger[proposalId]
          if (!rec || !rec.release_id) {
            sendJson(res, 404, { ok: false, error_code: "RELEASE_NOT_FOUND" })
            return
          }
          const pullUrl = `${rec.reconcile_base_url}/${encodeURIComponent(rec.release_id)}`
          const parsedPull = new URL(pullUrl)
          const pullPathWithQuery = `${parsedPull.pathname}${parsedPull.search}`
          const signedHeaders = signHttpRequest({
            keys: cfg.control_to_target_keys,
            method: "GET",
            pathWithQuery: pullPathWithQuery,
            rawBody: "",
          })
          const pullRes = await fetch(pullUrl, { method: "GET", headers: signedHeaders })
          const pullBody = (await pullRes.json()) as Record<string, unknown>

          let converged: ProposalRecord | null = null
          if (pullRes.status === 200 && pullBody.receipt) {
            await withFileLock(lockPath, async () => {
              const latest = await readLedger(ledgerPath)
              const curr = latest[proposalId]
              if (!curr) return
              const receipt = pullBody.receipt as Record<string, unknown>
              curr.receipt = receipt
              curr.state = String(receipt.state)
              curr.state_history.push(curr.state)
              curr.observation_state = "RECEIPT_RECEIVED"
              curr.observation_history.push("RECEIPT_RECEIVED")
              converged = { ...curr }
              await writeLedgerAtomic(ledgerPath, latest)
            })
          }
          sendJson(res, 200, {
            ok: true,
            adapter_http_status: pullRes.status,
            adapter_response: pullBody,
            proposal: converged,
          })
          return
        }

        // 7. Read proposal state for test assertions
        const getPropMatch = /^\/api\/v1\/bridge\/proposals\/([^/]+)$/.exec(url.pathname)
        if (method === "GET" && getPropMatch) {
          const proposalId = decodeURIComponent(getPropMatch[1])
          const ledger = await readLedger(ledgerPath)
          const rec = ledger[proposalId]
          if (!rec) {
            sendJson(res, 404, { ok: false, error_code: "PROPOSAL_NOT_FOUND" })
            return
          }
          sendJson(res, 200, { ok: true, proposal: rec })
          return
        }

        sendJson(res, 404, { error_code: "ERR_NOT_FOUND" })
      } catch (err) {
        sendJson(res, 500, { error_code: "ERR_INTERNAL", message: String((err as Error).message) })
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`

  process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid, base_url: baseUrl })}\n`)

  const shutdown = () => {
    server.close(() => process.exit(0))
  }
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)
  process.stdin.on("end", shutdown)
  process.stdin.resume()
}

main().catch((err) => {
  process.stderr.write(`${String((err as Error).stack ?? err)}\n`)
  process.exit(1)
})
