import { NextRequest, NextResponse } from "next/server"

import { checkDcosOperatorAccess } from "@/lib/dcos-operator-auth"
import type { ExternalBridgeRegistryService } from "@/lib/external-bridge/registry"
import { getExternalBridgeRegistryService } from "@/lib/external-bridge/runtime"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export function createExternalBridgeRegistryHandler(
  service: ExternalBridgeRegistryService = getExternalBridgeRegistryService(),
) {
  return async function handleExternalBridgeRegistry(request: NextRequest) {
    const access = checkDcosOperatorAccess(request)
    if (!access.ok) {
      return NextResponse.json(
        { error: access.error, code: "external-bridge-registry-operator-denied" },
        { status: access.status },
      )
    }

    try {
      return NextResponse.json({ registry: service.getRegistry() })
    } catch {
      return NextResponse.json(
        { error: "External Bridge Registry 读取失败。", code: "external-bridge-registry-unavailable" },
        { status: 500 },
      )
    }
  }
}

export const GET = createExternalBridgeRegistryHandler()
