import type { PreconditionSpec } from "../protocol/release-verifier"

export type ServiceStatus = "healthy" | "degraded" | "stopped"

export interface PreconditionContext {
  sandboxDir: string
  serviceStates: Map<string, ServiceStatus>
}

export type PreconditionCheckResult =
  | { ok: true }
  | { ok: false; reason: string }

export type PreconditionChecker = (
  spec: PreconditionSpec,
  ctx: PreconditionContext,
) => Promise<PreconditionCheckResult>

export class PreconditionRegistry {
  private readonly checkers = new Map<string, PreconditionChecker>()

  register(type: string, checker: PreconditionChecker): void {
    this.checkers.set(type, checker)
  }

  async evaluateAll(
    preconditions: PreconditionSpec[],
    ctx: PreconditionContext,
  ): Promise<{ ok: true } | { ok: false; failedType: string; reason: string }> {
    for (const spec of preconditions) {
      const checker = this.checkers.get(spec.type)
      if (!checker) {
        return {
          ok: false,
          failedType: spec.type,
          reason: `Unsupported precondition type: ${spec.type}`,
        }
      }
      const res = await checker(spec, ctx)
      if (!res.ok) {
        return {
          ok: false,
          failedType: spec.type,
          reason: res.reason,
        }
      }
    }
    return { ok: true }
  }
}
