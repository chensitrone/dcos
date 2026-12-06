import "server-only"

import type {
  ExternalBridgeAuthority,
  PublicExternalBridgeRecord,
  PublicExternalBridgeRegistry,
} from "@/lib/external-bridge/types"

export type ExternalBridgeRegistryService = {
  getRegistry(): PublicExternalBridgeRegistry
}

const NO_P4_AUTHORITY: ExternalBridgeAuthority = {
  canCreateTask: false,
  canCreateExecution: false,
  canChangeBoardStatus: false,
  canFinalize: false,
  canInvokeProvider: false,
  canMutateScheduler: false,
  canWriteExternal: false,
  finalTruthAuthority: false,
}

function envTrue(env: Record<string, string | undefined>, name: string): boolean {
  return env[name] === "true"
}

function record(value: Omit<PublicExternalBridgeRecord, "authority">): PublicExternalBridgeRecord {
  return { ...value, authority: { ...NO_P4_AUTHORITY } }
}

export function createExternalBridgeRegistryService(options: {
  env?: Record<string, string | undefined>
  now?: () => Date
} = {}): ExternalBridgeRegistryService {
  const env = options.env ?? process.env
  const now = options.now ?? (() => new Date())

  return {
    getRegistry() {
      const generatedAt = now().toISOString()
      const bridges: PublicExternalBridgeRecord[] = [
        record({
          bridgeId: "dashi-status",
          displayName: "Dashi read-only observation bridge",
          plane: "p4_external_bridge",
          direction: "inbound",
          capabilityState: "implemented",
          technicalEffect: "none",
          sideEffectCapable: false,
          requiredAuth: [
            "DCOS operator authentication for the observation projection",
            "loopback-only http://127.0.0.1:47823 Dashi origin",
            "GET-only /api/tasks observation",
          ],
          activation: {
            state: "available_controlled",
            gateRefs: [
              "app/api/external-bridges/dashi/observations/route.ts",
              "lib/external-bridge/dashi-observation.ts",
            ],
            observedGateEnabled: null,
            p4Authorized: false,
            detail: "DCOS can observe the local Dashi task list through a loopback-only GET adapter. Observed statuses are non-authoritative; external done/canceled still have no DCOS completion authority.",
          },
          provenance: {
            contractRefs: [
              "lib/dashi-bridge.ts",
              "lib/external-bridge/dashi-observation.ts",
              "app/api/external-bridges/dashi/observations/route.ts",
              "tests/dashi-bridge.test.ts",
              "tests/dashi-observation.test.ts",
            ],
            governanceRefs: [
              "P4-EXTERNAL-BRIDGE-BASELINE-1",
              "P4-DASHI-READONLY-OBSERVATION-BRIDGE-1",
            ],
            approvedPolicyRef: null,
            gaps: [],
          },
        }),
        record({
          bridgeId: "dcos-mcp",
          displayName: "DCOS MCP plugin",
          plane: "p4_external_bridge",
          direction: "inbound",
          capabilityState: "implemented",
          technicalEffect: "controlled_dcos_mutation",
          sideEffectCapable: true,
          requiredAuth: [
            "loopback DCOS_BASE_URL",
            "review-bound MCP runnable artifact provenance verification before stdio startup",
            "confirm=true for controlled writes",
            "DCOS_API_KEY for confirmed writes",
          ],
          activation: {
            state: "available_controlled",
            gateRefs: [
              "plugins/dcos/.mcp.json",
              "plugins/dcos/mcp-server/scripts/run-verified.mjs",
              "plugins/dcos/mcp-server/provenance.json",
              "plugins/dcos/mcp-server/src/client.ts",
            ],
            observedGateEnabled: null,
            p4Authorized: false,
            detail: "Local stdio MCP capability exists. Startup first verifies the tracked source/build/artifact provenance contract; any source, build-contract or bundle drift fails closed. Existing controlled writes remain governed by their server/API gates and do not become P4 external-write authority.",
          },
          provenance: {
            contractRefs: [
              "plugins/dcos/.mcp.json",
              "plugins/dcos/mcp-server/provenance.json",
              "plugins/dcos/mcp-server/scripts/run-verified.mjs",
              "plugins/dcos/mcp-server/src/client.ts",
              "plugins/dcos/mcp-server/src/service.ts",
              "plugins/dcos/mcp-server/src/server.ts",
            ],
            governanceRefs: ["P4-EXTERNAL-BRIDGE-BASELINE-1", "P4-MCP-BUILD-PROVENANCE-1"],
            approvedPolicyRef: null,
            gaps: [],
          },
        }),
        record({
          bridgeId: "fanbox-feedback-api",
          displayName: "FanBox feedback API",
          plane: "p4_external_bridge",
          direction: "inbound",
          capabilityState: "implemented",
          technicalEffect: "local_json_mutation",
          sideEffectCapable: true,
          requiredAuth: [
            "DCOS_API_KEY",
            "DCOS_ALLOW_JSON_WRITE=true for data/tasks.json mutation",
            "P4 External Action Admission for the exact ticket/actor/bridge/effect/resource",
          ],
          activation: {
            state: "available_default_off",
            gateRefs: ["DCOS_ALLOW_JSON_WRITE", "P4-EXTERNAL-ACTION-ADMISSION-1"],
            observedGateEnabled: envTrue(env, "DCOS_ALLOW_JSON_WRITE"),
            p4Authorized: false,
            detail: "The endpoint is dry-run by default. The technical JSON-write gate is insufficient without exact P4 External Action Admission.",
          },
          provenance: {
            contractRefs: ["app/api/fanbox/route.ts", "scripts/fanbox-launcher.py"],
            governanceRefs: ["P4-EXTERNAL-BRIDGE-BASELINE-1", "P4-EXTERNAL-ACTION-ADMISSION-1"],
            approvedPolicyRef: null,
            gaps: [],
          },
        }),
        record({
          bridgeId: "fanbox-direct-write-back",
          displayName: "FanBox launcher write-back compatibility path (API-routed)",
          plane: "p4_external_bridge",
          direction: "local",
          capabilityState: "implemented",
          technicalEffect: "local_json_mutation",
          sideEffectCapable: true,
          requiredAuth: [
            "--write-back with --watch and --report",
            "DCOS_API_KEY",
            "P4 governance ticket + external-action policy claims",
            "FanBox API External Action Admission",
          ],
          activation: {
            state: "available_controlled",
            gateRefs: ["scripts/fanbox-launcher.py --write-back", "/api/fanbox External Action Admission"],
            observedGateEnabled: null,
            p4Authorized: false,
            detail: "The historical bridgeId is retained for audit continuity, but the launcher no longer writes data/tasks.json directly. --write-back delegates mutation to /api/fanbox and requires admission provenance.",
          },
          provenance: {
            contractRefs: ["scripts/fanbox-launcher.py", "app/api/fanbox/route.ts"],
            governanceRefs: [
              "P4-EXTERNAL-BRIDGE-BASELINE-1",
              "P4-EXTERNAL-ACTION-ADMISSION-1",
              "P4-FANBOX-WRITE-BOUNDARY-HARDENING-1",
            ],
            approvedPolicyRef: null,
            gaps: [],
          },
        }),
        record({
          bridgeId: "sau-publish",
          displayName: "SAU external publishing",
          plane: "p4_external_bridge",
          direction: "outbound",
          capabilityState: "implemented",
          technicalEffect: "external_publish",
          sideEffectCapable: true,
          requiredAuth: [
            "publish approval write gate",
            "operator authentication",
            "reviewer approval",
            "one-time authorization token",
            "imperial execution phrase",
            "DCOS_ALLOW_SAU_EXECUTE=true",
            "P4 External Action Admission for the exact publish resource",
          ],
          activation: {
            state: "available_default_off",
            gateRefs: ["DCOS_ALLOW_SAU_EXECUTE", "lib/publish/approval-service.ts", "lib/publish/sau-executor.ts"],
            observedGateEnabled: envTrue(env, "DCOS_ALLOW_SAU_EXECUTE"),
            p4Authorized: false,
            detail: "Real publish code exists and is default-off. Environment state, credentials and confirmation phrases do not substitute for phase-bound P4 external-action admission.",
          },
          provenance: {
            contractRefs: [
              "lib/publish/approval-auth.ts",
              "lib/publish/approval-service.ts",
              "lib/publish/sau-executor.ts",
            ],
            governanceRefs: [
              "DCOS-SAU-GATE-1",
              "DCOS-SAU-EXEC-1",
              "P4-EXTERNAL-BRIDGE-BASELINE-1",
              "P4-EXTERNAL-ACTION-ADMISSION-1",
            ],
            approvedPolicyRef: null,
            gaps: [],
          },
        }),
        record({
          bridgeId: "harness-callback",
          displayName: "Harness callback ingress",
          plane: "runtime_plane",
          direction: "inbound",
          capabilityState: "implemented",
          technicalEffect: "runtime_evidence_ingest",
          sideEffectCapable: true,
          requiredAuth: ["execution-scoped HMAC-SHA256", "existing execution binding", "idempotency/replay checks"],
          activation: {
            state: "runtime_controlled",
            gateRefs: ["app/api/harness/callback/route.ts", "lib/harness/callback/processor.ts"],
            observedGateEnabled: null,
            p4Authorized: false,
            detail: "Existing P1 runtime-plane evidence ingress. It remains observed-only and is not a P4 external bridge authority source.",
          },
          provenance: {
            contractRefs: ["app/api/harness/callback/route.ts", "lib/harness/callback/processor.ts"],
            governanceRefs: ["DCOS-HARNESS-CALLBACK-1", "P4-EXTERNAL-BRIDGE-BASELINE-1"],
            approvedPolicyRef: null,
            gaps: [],
          },
        }),
        record({
          bridgeId: "vol-runtime",
          displayName: "Vol Runtime Adapter",
          plane: "runtime_plane",
          direction: "bidirectional",
          capabilityState: "implemented",
          technicalEffect: "runtime_execution",
          sideEffectCapable: true,
          requiredAuth: ["Authority Grant derived ExecutionAuthorityContext", "CapabilityProjection narrowing", "dispatch grant validation"],
          activation: {
            state: "runtime_controlled",
            gateRefs: ["lib/runtime-adapter/vol/authority.ts", "lib/runtime-adapter/vol/protocol.ts"],
            observedGateEnabled: null,
            p4Authorized: false,
            detail: "Existing runtime-plane adapter. Read-only pilot narrowing and privileged RPC denial are preserved; P4 Registry does not grant runtime execution authority.",
          },
          provenance: {
            contractRefs: ["lib/runtime-adapter/vol/authority.ts", "lib/runtime-adapter/vol/protocol.ts"],
            governanceRefs: ["P1-GOV-1", "P4-EXTERNAL-BRIDGE-BASELINE-1"],
            approvedPolicyRef: null,
            gaps: [],
          },
        }),
      ]

      return {
        schemaVersion: 1,
        generatedAt,
        authority: {
          mode: "observe_only",
          canActivateBridge: false,
          canWriteExternal: false,
          canCreateExecution: false,
          canChangeBoardStatus: false,
          canFinalize: false,
          finalTruthAuthority: false,
        },
        metrics: {
          total: bridges.length,
          p4ExternalBridges: bridges.filter(({ plane }) => plane === "p4_external_bridge").length,
          runtimePlaneAssets: bridges.filter(({ plane }) => plane === "runtime_plane").length,
          sideEffectCapable: bridges.filter(({ sideEffectCapable }) => sideEffectCapable).length,
          p4Authorized: bridges.filter(({ activation }) => activation.p4Authorized).length,
          withProvenanceGaps: bridges.filter(({ provenance }) => provenance.gaps.length > 0).length,
        },
        bridges,
      } satisfies PublicExternalBridgeRegistry
    },
  }
}
