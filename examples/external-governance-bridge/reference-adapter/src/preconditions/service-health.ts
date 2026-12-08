import type { PreconditionSpec } from "../protocol/release-verifier"
import type { PreconditionCheckResult, PreconditionContext } from "./registry"

export async function checkServiceHealthPrecondition(
  spec: PreconditionSpec,
  ctx: PreconditionContext,
): Promise<PreconditionCheckResult> {
  const serviceName = spec.service_name
  const expectedStatus = spec.expected_status
  if (typeof serviceName !== "string" || typeof expectedStatus !== "string") {
    return {
      ok: false,
      reason: "service_health precondition requires string service_name and expected_status",
    }
  }

  const actual = ctx.serviceStates.get(serviceName)
  if (!actual) {
    return {
      ok: false,
      reason: `Simulated service not found: ${serviceName}`,
    }
  }
  if (actual !== expectedStatus) {
    return {
      ok: false,
      reason: `service_health drift on ${serviceName}: expected ${expectedStatus}, actual ${actual}`,
    }
  }
  return { ok: true }
}
