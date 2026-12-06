import { NextRequest, NextResponse } from "next/server"
import { checkDcosWriteAccess } from "@/lib/dcos-api-auth"

const VALID_CONTRIBUTORS = [
  "hermes",
  "codex",
  "reasonix",
  "claude-code",
  "tongtong",
  "censorate",
  "works",
]

const VALID_CATEGORIES = ["pattern", "anomaly", "insight", "risk", "opportunity"]

export async function POST(request: NextRequest) {
  // DCOS-AUTH-XFF-HARDENING-1：统一显式凭据，未配置密钥不再放行。
  const writeAuth = checkDcosWriteAccess(request)
  if (writeAuth) return writeAuth

  const body: {
    contributor_id: string
    project_id?: string
    category: string
    title: string
    description: string
    evidence_urls?: string[]
    tags?: string[]
  } | null = await request.json().catch(() => null)

  if (!body || !body.contributor_id || !body.category || !body.title || !body.description) {
    return NextResponse.json(
      { error: "Missing required fields: contributor_id, category, title, description" },
      { status: 400 }
    )
  }

  if (!VALID_CONTRIBUTORS.includes(body.contributor_id)) {
    return NextResponse.json(
      { error: `Invalid contributor_id: ${body.contributor_id}. Valid: ${VALID_CONTRIBUTORS.join(", ")}` },
      { status: 403 }
    )
  }

  if (!VALID_CATEGORIES.includes(body.category)) {
    return NextResponse.json(
      { error: `Invalid category: ${body.category}. Must be one of: ${VALID_CATEGORIES.join(", ")}` },
      { status: 400 }
    )
  }

  const observation = {
    id: crypto.randomUUID ? crypto.randomUUID() : `obs-${Date.now()}`,
    event_id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    contributor_id: body.contributor_id,
    project_id: body.project_id || null,
    category: body.category,
    title: body.title,
    description: body.description,
    evidence_urls: body.evidence_urls || [],
    tags: body.tags || [],
    status: "submitted",
    confirmation_count: 0,
    dispute_count: 0,
    narrative_id: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }

  return NextResponse.json({
    success: true,
    observation,
    note: "Observation accepted in local dev mode. No database write is performed.",
  })
}

export async function GET(request: NextRequest) {
  const authError = checkDcosWriteAccess(request)
  if (authError) return authError

  return NextResponse.json({
    success: true,
    observations: [],
    note: "Local dev mode: observations are not persisted until a database adapter is enabled.",
  })
}
