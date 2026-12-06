import "server-only"

import { createTriggerRegistryService } from "@/lib/triggers/registry"
import { createWindowsTaskObserver } from "@/lib/triggers/windows-task-observer"

const sharedTriggerRegistryService = createTriggerRegistryService({
  observer: createWindowsTaskObserver(),
})

export function getTriggerRegistryService() {
  return sharedTriggerRegistryService
}
