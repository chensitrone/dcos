import { NextRequest, NextResponse } from "next/server"

import { DurableStoreError } from "@/lib/harness/callback/durable/atomic-write"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"
import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import { getOperationalDecisionLedgerProjection, getOperationalDecisionLedgerStore } from "@/lib/decision-ledger/runtime"
import type { OperationalDecisionLedgerStore } from "@/lib/decision-ledger/store"

function storeError(error: unknown): NextResponse {
  if (error instanceof DurableStoreError) {
    if (error.code === "decision-ledger-idempotency-conflict" || error.code === "decision-ledger-append-conflict") {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 })
    }
    if (error.code === "decision-ledger-invalid") {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400 })
    }
  }
  return NextResponse.json({ error: "Operational decision ledger unavailable.", code: "decision-ledger-unavailable" }, { status: 500 })
}

export function createDecisionLedgerGetHandler(store: OperationalDecisionLedgerStore = getOperationalDecisionLedgerStore()) {
  return async function GET(request: NextRequest) {
    const access = checkDcosOperatorAccess(request)
    if (!access.ok) return NextResponse.json({ error: access.error, code: "decision-ledger-operator-denied" }, { status: access.status })
    try {
      return NextResponse.json({ ledger: await getOperationalDecisionLedgerProjection(store) })
    } catch (error) {
      return storeError(error)
    }
  }
}

export function createDecisionLedgerPostHandler(store: OperationalDecisionLedgerStore = getOperationalDecisionLedgerStore()) {
  return async function POST(request: NextRequest) {
    const access = checkDcosWriteAccess(request)
    if (access) return access
    if (process.env.DCOS_ALLOW_JSON_WRITE !== "true") {
      return NextResponse.json({ error: "Decision ledger writes are disabled.", code: "decision-ledger-write-disabled" }, { status: 503 })
    }
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: "Invalid JSON body.", code: "decision-ledger-invalid-json" }, { status: 400 })
    }
    try {
      const result = await store.append(body)
      return NextResponse.json(result, { status: result.reused ? 200 : 201 })
    } catch (error) {
      return storeError(error)
    }
  }
}

export const GET = createDecisionLedgerGetHandler()
export const POST = createDecisionLedgerPostHandler()
