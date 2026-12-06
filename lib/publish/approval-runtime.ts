import "server-only"

import { createPublishApprovalService } from "@/lib/publish/approval-service"
import { createPublishApprovalStore } from "@/lib/publish/approval-store"
import { createSauExecutor } from "@/lib/publish/sau-executor"

export const publishApprovalStore = createPublishApprovalStore()
export const sauExecutor = createSauExecutor({ env: process.env })
export const publishApprovalService = createPublishApprovalService({
  store: publishApprovalStore,
  executeSau: sauExecutor.execute,
})
