import "server-only"

import { evaluateExternalActionAdmission } from "@/lib/external-bridge/action-admission"
import type {
  ExternalActionAdmissionRequest,
  ExternalActionAdmissionService,
  ExternalActionPolicyResolver,
} from "@/lib/external-bridge/action-admission-types"
import { createProductionExternalActionPolicyResolver } from "@/lib/external-bridge/production-authority-runtime"
import { getExternalBridgeRegistryService } from "@/lib/external-bridge/runtime"

export const denyAllExternalActionPolicyResolver: ExternalActionPolicyResolver = {
  async resolvePolicy() {
    return null
  },
}

export function createExternalActionAdmissionService(options: {
  policyResolver?: ExternalActionPolicyResolver
  now?: () => Date
} = {}): ExternalActionAdmissionService {
  const policyResolver = options.policyResolver ?? createProductionExternalActionPolicyResolver()
  const registry = getExternalBridgeRegistryService()

  return {
    async admit(request: ExternalActionAdmissionRequest) {
      const bridge = registry.getRegistry().bridges.find(({ bridgeId }) => bridgeId === request.bridgeId) ?? null
      let policy = null
      try {
        policy = await policyResolver.resolvePolicy(request.approvedPolicyRef)
      } catch {
        return {
          allowed: false,
          code: "POLICY_RESOLUTION_FAILED",
          detail: "trusted external-action policy resolution failed closed",
        }
      }
      return evaluateExternalActionAdmission({ request, bridge, policy, now: options.now })
    },
  }
}

export function getExternalActionAdmissionService(): ExternalActionAdmissionService {
  return createExternalActionAdmissionService()
}
