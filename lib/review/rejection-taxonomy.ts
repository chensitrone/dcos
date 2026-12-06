export type RejectionReasonCode =
  | "scope_drift"
  | "missing_verification"
  | "invariant_violation"
  | "regression"
  | "other"

export const REJECTION_REASON_OPTIONS: ReadonlyArray<{
  code: RejectionReasonCode
  label: string
  hint: string
}> = [
  {
    code: "scope_drift",
    label: "范围漂移",
    hint: "改动超出工单范围、引入无关重构或多余依赖",
  },
  {
    code: "missing_verification",
    label: "缺少实跑证据",
    hint: "未附真实 typecheck / lint / test / build 或验证未通过",
  },
  {
    code: "invariant_violation",
    label: "触犯冻结不变量",
    hint: "绕过鉴权、越权写入运行态文件、自审结案或泄露敏感信息",
  },
  {
    code: "regression",
    label: "回归或功能缺陷",
    hint: "破坏既有页面、状态机、路由或未满足功能验收",
  },
  {
    code: "other",
    label: "其他原因",
    hint: "自定义处置说明",
  },
]

const REJECTION_LABEL_MAP = new Map<RejectionReasonCode, string>(
  REJECTION_REASON_OPTIONS.map((option) => [option.code, option.label]),
)

const PREFIX_PATTERN = /^\[封驳:([a-z_]+)\s+([^\]]+)\]\s*([\s\S]*)$/

export function formatRejectionReason(
  code: RejectionReasonCode,
  detail: string,
  maxLength = 2_000,
): string {
  const trimmed = detail.trim()
  if (!trimmed) return ""
  if (code === "other" || PREFIX_PATTERN.test(trimmed)) {
    return trimmed.slice(0, maxLength)
  }
  const label = REJECTION_LABEL_MAP.get(code) ?? code
  return `[封驳:${code} ${label}] ${trimmed}`.slice(0, maxLength)
}

export function parseRejectionReason(reason: string): {
  code: RejectionReasonCode | null
  label: string | null
  detail: string
} {
  const trimmed = reason.trim()
  const match = PREFIX_PATTERN.exec(trimmed)
  if (!match) {
    return { code: null, label: null, detail: trimmed }
  }
  const rawCode = match[1] as RejectionReasonCode
  if (!REJECTION_LABEL_MAP.has(rawCode)) {
    return { code: null, label: null, detail: trimmed }
  }
  return {
    code: rawCode,
    label: match[2].trim(),
    detail: match[3].trim(),
  }
}

export const STEP_REVIEW_GOAL_PRESETS: ReadonlyArray<{
  id: "stage1_spec" | "stage2_quality" | "two_stage_full"
  label: string
  goal: string
}> = [
  {
    id: "stage1_spec",
    label: "一阶段：范围与契约合规",
    goal: "【一阶段：范围与契约合规】核对本次提交变更文件是否严格落在任务范围内、有无无关重构或多余依赖，以及声明改动与 diff 是否一致。",
  },
  {
    id: "stage2_quality",
    label: "二阶段：质量、安全与回归",
    goal: "【二阶段：质量、安全与回归】检查本次提交是否引入功能缺陷、状态机回归、权限/密钥风险或边界漏洞，指出具体文件与原因。",
  },
  {
    id: "two_stage_full",
    label: "合并二段式独立审查",
    goal: "【二阶段独立审查】先核对①范围与契约合规（无越界改动/无多余依赖/声明与diff一致），再核对②代码质量、安全边界与潜在回归，按严重级别指出具体文件与原因。",
  },
]
