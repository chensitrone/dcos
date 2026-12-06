import { NextRequest, NextResponse } from "next/server"

import { checkDcosReadAccess } from "@/lib/dcos-api-auth"
import type { TriggerRegistryService } from "@/lib/triggers/registry"
import { getTriggerRegistryService } from "@/lib/triggers/runtime"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export function createTriggerRegistryHandler(service: TriggerRegistryService = getTriggerRegistryService()) {
  return async function handleTriggerRegistry(request: NextRequest) {
    const access = checkDcosReadAccess(request)
    if (access) return access
    try {
      return NextResponse.json({ registry: await service.getRegistry() })
    } catch {
      return NextResponse.json(
        { error: "触发器注册表读取失败。", code: "trigger-registry-unavailable" },
        { status: 500 },
      )
    }
  }
}

export const GET = createTriggerRegistryHandler()
