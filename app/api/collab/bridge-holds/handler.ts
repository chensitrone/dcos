import { NextRequest, NextResponse } from "next/server"

import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import { checkDcosHumanSignoffAccess } from "@/lib/dcos-operator-auth"
import {
  DcosBridgeError,
  listBridgeHolds,
  resolveBridgeHold,
  VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF,
  type DcosBridgeConfig,
} from "@/lib/mcp-bridge/bridge"

const ALLOWED_POST_KEYS = new Set(["holdId", "action", "patchedArgs", "note"])

export function createBridgeHoldsGetHandler(config: DcosBridgeConfig = {}) {
  return async function GET(request: NextRequest) {
    const readAuthError = checkDcosReadAccess(request)
    if (readAuthError) return readAuthError

    try {
      const holds = await listBridgeHolds(config)
      return NextResponse.json({
        ok: true,
        holds,
        pendingCount: holds.filter((h) => h.status === "pending_human").length,
      })
    } catch (error) {
      if (error instanceof DcosBridgeError) {
        const status =
          error.code === "IDENTITY_CONFIG_INVALID" ||
          error.code === "IDENTITY_CONFIG_MISSING" ||
          error.code === "REVOCATION_STORE_UNAVAILABLE"
            ? 503
            : 400
        return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status })
      }
      const message = error instanceof Error ? error.message : "读取 Hold 队列失败"
      return NextResponse.json({ ok: false, error: message }, { status: 500 })
    }
  }
}

export function createBridgeHoldsPostHandler(config: DcosBridgeConfig = {}) {
  return async function POST(request: NextRequest) {
    // Strictly isolated human sign-off token (never accepts generic DCOS_WRITE_TOKEN).
    const humanAccess = checkDcosHumanSignoffAccess(request)
    if (!humanAccess.ok) {
      return NextResponse.json(
        { ok: false, code: humanAccess.code, error: humanAccess.error },
        { status: humanAccess.status },
      )
    }

    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 })
    }

    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return NextResponse.json({ ok: false, error: "请求体必须是 JSON 对象。" }, { status: 400 })
    }

    const body = rawBody as Record<string, unknown>
    const unexpectedKeys = Object.keys(body).filter((key) => !ALLOWED_POST_KEYS.has(key))
    if (unexpectedKeys.length > 0) {
      return NextResponse.json(
        { ok: false, error: `请求体包含未允许字段：${unexpectedKeys.join(", ")}` },
        { status: 400 },
      )
    }

    const holdId = typeof body.holdId === "string" ? body.holdId : ""
    const action = body.action
    if (action !== "approve" && action !== "reject") {
      return NextResponse.json({ ok: false, error: "action 必须是 approve 或 reject。" }, { status: 400 })
    }

    const patchedArgs =
      body.patchedArgs !== undefined
        ? typeof body.patchedArgs === "object" && body.patchedArgs !== null && !Array.isArray(body.patchedArgs)
          ? (body.patchedArgs as Record<string, unknown>)
          : null
        : undefined
    if (patchedArgs === null) {
      return NextResponse.json({ ok: false, error: "patchedArgs 必须是 JSON 对象。" }, { status: 400 })
    }

    const note = typeof body.note === "string" ? body.note : undefined

    try {
      const outcome = await resolveBridgeHold(
        { holdId, action, patchedArgs, note },
        { proof: VERIFIED_BRIDGE_HUMAN_APPROVAL_PROOF, operatorLabel: "中书令" },
        config,
      )
      return NextResponse.json({ ok: true, ...outcome })
    } catch (error) {
      if (error instanceof DcosBridgeError) {
        const status =
          error.code === "IDENTITY_CONFIG_INVALID" ||
          error.code === "IDENTITY_CONFIG_MISSING" ||
          error.code === "REVOCATION_STORE_UNAVAILABLE"
            ? 503
            : error.code === "HOLD_NOT_FOUND" || error.code === "TASK_NOT_FOUND"
              ? 404
              : error.code === "RESOURCE_DRIFT_CONFLICT" ||
                  error.code === "HOLD_ALREADY_RESOLVED" ||
                  error.code === "STATE_CONFLICT" ||
                  error.code === "TASK_NOT_CLAIMABLE"
                ? 409
                : error.code === "AUTH_DENIED" ||
                    error.code === "TOKEN_EXPIRED" ||
                    error.code === "TOKEN_REVOKED" ||
                    error.code === "INSTANCE_MISMATCH" ||
                    error.code === "CAPABILITY_FORBIDDEN" ||
                    error.code === "ROLE_FORBIDDEN" ||
                    error.code === "SELF_REVIEW_FORBIDDEN" ||
                    error.code === "PATH_FORBIDDEN" ||
                    error.code === "GOVERNANCE_SELF_PROTECTION" ||
                    error.code === "HUMAN_APPROVAL_REQUIRED"
                  ? 403
                  : 400
        return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status })
      }
      const message = error instanceof Error ? error.message : "处理 Hold 队列失败"
      return NextResponse.json({ ok: false, error: message }, { status: 500 })
    }
  }
}
