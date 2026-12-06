import { NextRequest, NextResponse } from "next/server"
import { requireConfiguredApiKey } from "@/lib/dcos-api-auth"
import { createFanBoxPostHandler } from "./post-handler"

const handleFanBoxPost = createFanBoxPostHandler()

export async function POST(request: NextRequest) {
  const authError = requireConfiguredApiKey(request)
  if (authError) return authError
  return handleFanBoxPost(request)
}

export async function GET() {
  return NextResponse.json({
    status: "ok",
    version: "1.2.0",
    description: "DC x FanBox result feedback endpoint",
    writeMode: process.env.DCOS_ALLOW_JSON_WRITE === "true" ? "json-write-admission-required" : "dry-run",
    externalActionAdmission: "required-for-json-write",
  })
}
