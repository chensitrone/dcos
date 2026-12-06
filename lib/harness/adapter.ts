import { realpathSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"

import {
  HARNESS_CAPABILITY_KINDS,
  HARNESS_EVIDENCE_TRUST_LEVELS,
  HARNESS_EVIDENCE_TYPES,
  HARNESS_EXECUTION_STATUSES,
  type HarnessEvidence,
  type HarnessExecutionRequest,
  type HarnessExecutionResult,
  type HarnessToolCall,
  type PreparedHarnessDispatch,
} from "@/lib/harness/types"

export interface HarnessAdapter {
  execute(request: HarnessExecutionRequest): Promise<HarnessExecutionResult>
}

type MockResponder =
  | HarnessExecutionResult
  | ((request: HarnessExecutionRequest) => HarnessExecutionResult | Promise<HarnessExecutionResult>)

export class MockHarnessAdapter implements HarnessAdapter {
  readonly requests: HarnessExecutionRequest[] = []

  constructor(private readonly responder: MockResponder) {}

  async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionResult> {
    this.requests.push(request)
    return typeof this.responder === "function" ? this.responder(request) : this.responder
  }
}

type PrepareHarnessDispatchOptions = {
  projectRoot: string
  executionId: string
  now: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isInside(root: string, candidate: string): boolean {
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root
  const normalizedCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate
  const pathFromRoot = relative(normalizedRoot, normalizedCandidate)
  return pathFromRoot === "" || (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot))
}

export function resolveApprovedHarnessWorkspace(projectRoot: string, workspace = "."): string {
  const canonicalRoot = realpathSync.native(projectRoot)
  const canonicalWorkspace = realpathSync.native(resolve(canonicalRoot, workspace))
  if (!isInside(canonicalRoot, canonicalWorkspace)) {
    throw new Error("Harness workspace 超出 DCOS 授权的项目根目录。")
  }
  return canonicalWorkspace
}

function isHarnessEvidence(value: unknown): value is HarnessEvidence {
  if (!isRecord(value) || !HARNESS_EVIDENCE_TYPES.includes(value.type as HarnessEvidence["type"])) {
    return false
  }

  return isNonEmptyString(value.summary)
    && (
      value.trustLevel === undefined
      || HARNESS_EVIDENCE_TRUST_LEVELS.includes(value.trustLevel as HarnessEvidence["trustLevel"] & string)
    )
    && (value.uri === undefined || typeof value.uri === "string")
    && (value.metadata === undefined || isRecord(value.metadata))
}

function isHarnessToolCall(value: unknown): value is HarnessToolCall {
  if (!isRecord(value) || !isNonEmptyString(value.name)) return false
  if (
    value.kind !== undefined
    && !HARNESS_CAPABILITY_KINDS.includes(value.kind as (typeof HARNESS_CAPABILITY_KINDS)[number])
  ) {
    return false
  }

  return (value.callId === undefined || typeof value.callId === "string")
    && (value.status === undefined || value.status === "succeeded" || value.status === "failed")
    && (value.summary === undefined || typeof value.summary === "string")
    && (value.metadata === undefined || isRecord(value.metadata))
}

export function assertHarnessExecutionResult(value: unknown): asserts value is HarnessExecutionResult {
  if (!isRecord(value)) throw new Error("Harness result 必须是对象。")
  if (!isNonEmptyString(value.executionId)) throw new Error("Harness result 缺少 executionId。")
  if (!HARNESS_EXECUTION_STATUSES.includes(value.status as HarnessExecutionResult["status"])) {
    throw new Error("Harness result status 非法。")
  }
  if (value.reportedTaskId !== undefined && typeof value.reportedTaskId !== "string") {
    throw new Error("Harness result reportedTaskId 非法。")
  }
  if (value.output !== undefined && typeof value.output !== "string") {
    throw new Error("Harness result output 非法。")
  }
  if (value.evidence !== undefined && (!Array.isArray(value.evidence) || !value.evidence.every(isHarnessEvidence))) {
    throw new Error("Harness result evidence 非法。")
  }
  if (value.toolCalls !== undefined && (!Array.isArray(value.toolCalls) || !value.toolCalls.every(isHarnessToolCall))) {
    throw new Error("Harness result toolCalls 非法。")
  }
  if (value.error !== undefined) {
    if (!isRecord(value.error) || !isNonEmptyString(value.error.message)) {
      throw new Error("Harness result error 非法。")
    }
    if (value.error.code !== undefined && typeof value.error.code !== "string") {
      throw new Error("Harness result error.code 非法。")
    }
  }

  for (const field of ["startedAt", "finishedAt", "rawReference"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      throw new Error(`Harness result ${field} 非法。`)
    }
  }
}

export function prepareHarnessDispatch(
  request: HarnessExecutionRequest,
  options: PrepareHarnessDispatchOptions,
): PreparedHarnessDispatch {
  if (!isNonEmptyString(request.dcosTaskId)) throw new Error("dcosTaskId 不能为空。")
  if (!isNonEmptyString(request.projectId)) throw new Error("projectId 不能为空。")
  if (!isNonEmptyString(request.instruction)) throw new Error("instruction 不能为空。")
  if (!isNonEmptyString(options.executionId)) throw new Error("executionId 不能为空。")
  if (!isNonEmptyString(options.now)) throw new Error("now 不能为空。")
  if (
    request.externalExecutionId !== undefined
    && request.externalExecutionId !== options.executionId
  ) {
    throw new Error("请求中的 externalExecutionId 与 DCOS 签发的 executionId 不一致。")
  }

  const workspace = resolveApprovedHarnessWorkspace(options.projectRoot, request.workspace)

  for (const artifact of request.expectedArtifacts ?? []) {
    if (!isNonEmptyString(artifact.relativePath) || isAbsolute(artifact.relativePath)) {
      throw new Error("Harness expected artifact 必须是非空相对路径。")
    }
    const artifactPath = resolve(workspace, artifact.relativePath)
    if (!isInside(workspace, artifactPath)) {
      throw new Error("Harness expected artifact 超出授权 workspace。")
    }
    if (artifact.expectedContent !== undefined && typeof artifact.expectedContent !== "string") {
      throw new Error("Harness expected artifact content 非法。")
    }
  }

  for (const capability of request.capabilities ?? []) {
    if (
      !isNonEmptyString(capability.provider)
      || !isNonEmptyString(capability.name)
      || !HARNESS_CAPABILITY_KINDS.includes(capability.kind)
    ) {
      throw new Error("Harness capability 定义非法。")
    }
    if (capability.projectId !== request.projectId) {
      throw new Error(`Capability ${capability.name} 不属于项目 ${request.projectId}。`)
    }
    if (capability.permissions?.some((permission) => !isNonEmptyString(permission))) {
      throw new Error(`Capability ${capability.name} 含非法权限声明。`)
    }
  }

  return {
    request: {
      ...request,
      externalExecutionId: options.executionId,
      workspace,
    },
    mapping: {
      executionId: options.executionId,
      dcosTaskId: request.dcosTaskId,
      projectId: request.projectId,
      source: "deepseek-harness",
      createdAt: options.now,
    },
  }
}

export async function executeHarnessDispatch(
  adapter: HarnessAdapter,
  dispatch: PreparedHarnessDispatch,
): Promise<HarnessExecutionResult> {
  const result: unknown = await adapter.execute(dispatch.request)
  assertHarnessExecutionResult(result)
  if (result.executionId !== dispatch.mapping.executionId) {
    throw new Error("Harness 返回的 executionId 与 DCOS execution mapping 不一致。")
  }
  return result
}
