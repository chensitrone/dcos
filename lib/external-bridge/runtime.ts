import "server-only"

import { createExternalBridgeRegistryService } from "@/lib/external-bridge/registry"

export function getExternalBridgeRegistryService() {
  return createExternalBridgeRegistryService()
}
