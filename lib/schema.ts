/**
 * Growth Schema 轻量校验层
 *
 * 目的：所有 Growth 计算数据进入前必须校验。
 * 缺字段时不崩溃，自动 fallback + 发出 RuntimeWarning。
 */

// ── Warning 类型 ── //

export type WarningLevel = "info" | "warning" | "critical"

export type RuntimeWarning = {
  level: WarningLevel
  source: string
  message: string
  createdAt: string
}

// ── 校验结果 ── //

export type ValidationResult<T> = {
  valid: boolean
  data: T
  warnings: RuntimeWarning[]
}

// ── Schema 定义 ── //

type FieldSchema = {
  type: "string" | "number" | "boolean" | "array" | "object"
  required: boolean
  defaultValue?: unknown
  validate?: (value: unknown) => boolean
  message?: string
}

export type Schema<T> = {
  [K in keyof T]: FieldSchema
}

// ── 校验引擎 ── //

function emitWarning(source: string, field: string, level: WarningLevel, message: string): RuntimeWarning {
  return {
    level,
    source: `schema.${source}`,
    message: `${field}: ${message}`,
    createdAt: new Date().toISOString(),
  }
}

export function validate<S extends Record<string, unknown>>(
  input: Record<string, unknown> | null | undefined,
  schema: Schema<S>,
  sourceName: string,
): ValidationResult<S> {
  const warnings: RuntimeWarning[] = []
  const data: Record<string, unknown> = {}

  if (input === null || input === undefined || typeof input !== "object") {
    warnings.push(emitWarning(sourceName, "root", "critical", `Expected object, got ${typeof input}. Using empty object.`))
    return { valid: false, data: {} as S, warnings }
  }

  for (const [key, field] of Object.entries(schema) as [string, FieldSchema][]) {
    const rawValue = (input as Record<string, unknown>)[key]
    const hasValue = rawValue !== undefined && rawValue !== null

    if (!hasValue && field.required) {
      data[key] = field.defaultValue
      warnings.push(emitWarning(sourceName, key, "warning", `Missing required field, using default: ${field.defaultValue}`))
      continue
    }

    if (!hasValue) {
      data[key] = field.defaultValue
      continue
    }

    if (field.type === "array") {
      if (!Array.isArray(rawValue)) {
        data[key] = field.defaultValue ?? []
        warnings.push(emitWarning(sourceName, key, "warning", `Expected array, got ${typeof rawValue}. Using default.`))
        continue
      }
      data[key] = rawValue
    } else if (field.type === "object") {
      if (typeof rawValue !== "object" || rawValue === null) {
        data[key] = field.defaultValue ?? {}
        warnings.push(emitWarning(sourceName, key, "warning", `Expected object, got ${typeof rawValue}. Using default.`))
        continue
      }
      data[key] = rawValue
    } else if (typeof rawValue !== field.type) {
      if (field.type === "number" && typeof rawValue === "string") {
        const parsed = Number(rawValue)
        if (Number.isNaN(parsed)) {
          data[key] = field.defaultValue ?? 0
          warnings.push(emitWarning(sourceName, key, "warning", `Expected number, got invalid string "${rawValue}". Using default.`))
          continue
        }
        data[key] = parsed
        continue
      }
      data[key] = field.defaultValue
      warnings.push(emitWarning(sourceName, key, "warning", `Expected ${field.type}, got ${typeof rawValue}. Using default.`))
      continue
    } else {
      data[key] = rawValue
    }

    if (field.validate && !field.validate(rawValue)) {
      data[key] = field.defaultValue
      warnings.push(emitWarning(sourceName, key, "warning", field.message ?? `Value ${rawValue} failed custom validation.`))
    }
  }

  return { valid: warnings.length === 0, data: data as S, warnings }
}

// ── 具体 Schema ── //

export const GrowthStateSchema: Schema<{
  officialId: string
  growthScore: number
}> = {
  officialId: { type: "string", required: true, defaultValue: "unknown" },
  growthScore: { type: "number", required: true, defaultValue: 0 },
}

export const OfficialSchema: Schema<{
  id: string
  name: string
  role: string
  model: string
  status: string
  successRate: number
  totalTasks: number
  contribution: number
  rank: string
}> = {
  id: { type: "string", required: true, defaultValue: "unknown" },
  name: { type: "string", required: true, defaultValue: "Unnamed official" },
  role: { type: "string", required: true, defaultValue: "Unassigned role" },
  model: { type: "string", required: true, defaultValue: "unknown" },
  status: { type: "string", required: false, defaultValue: "offline" },
  successRate: { type: "number", required: false, defaultValue: 0 },
  totalTasks: { type: "number", required: false, defaultValue: 0 },
  contribution: { type: "number", required: false, defaultValue: 0 },
  rank: { type: "string", required: false, defaultValue: "unranked" },
}

export const TaskSchema: Schema<{
  id: string
  projectId: string
  title: string
  status: string
  ownerId: string
  reviewerId: string
  priority: string
  riskLevel: string
  createdAt: string
  dueAt: string
}> = {
  id: { type: "string", required: true, defaultValue: "unknown" },
  projectId: { type: "string", required: true, defaultValue: "unknown" },
  title: { type: "string", required: true, defaultValue: "Untitled task" },
  status: { type: "string", required: true, defaultValue: "pending" },
  ownerId: { type: "string", required: true, defaultValue: "secretariat" },
  reviewerId: { type: "string", required: true, defaultValue: "censorate" },
  priority: { type: "string", required: false, defaultValue: "medium" },
  riskLevel: { type: "string", required: false, defaultValue: "low" },
  createdAt: { type: "string", required: false, defaultValue: "2026-06-01" },
  dueAt: { type: "string", required: false, defaultValue: "2026-06-30" },
}

export const TaskReviewSchema: Schema<{
  id: string
  taskId: string
  projectId: string
  result: string
  reviewedAt: string
  summary: string
  lessons: string[]
  failureReasons: string[]
  agentImpact: {
    officialId: string
    contributionChange: number
    successRateChange: number
    newTags: string[]
    positionSuggestion: string
    rankSuggestion: string
  }[]
}> = {
  id: { type: "string", required: true, defaultValue: "unknown" },
  taskId: { type: "string", required: true, defaultValue: "unknown" },
  projectId: { type: "string", required: true, defaultValue: "unknown" },
  result: { type: "string", required: true, defaultValue: "partial-success" },
  reviewedAt: { type: "string", required: false, defaultValue: "2026-06-01" },
  summary: { type: "string", required: false, defaultValue: "" },
  lessons: { type: "array", required: false, defaultValue: [] },
  failureReasons: { type: "array", required: false, defaultValue: [] },
  agentImpact: { type: "array", required: false, defaultValue: [] },
}

export const RuleSchema: Schema<{
  id: string
  title: string
  sourceReviewId: string
  reason: string
  severity: string
  status: string
}> = {
  id: { type: "string", required: true, defaultValue: "unknown" },
  title: { type: "string", required: true, defaultValue: "Untitled rule" },
  sourceReviewId: { type: "string", required: false, defaultValue: "" },
  reason: { type: "string", required: false, defaultValue: "" },
  severity: { type: "string", required: false, defaultValue: "medium" },
  status: { type: "string", required: false, defaultValue: "pending-review" },
}

export const AgentRuntimeSchema: Schema<{
  officialId: string
  runtimeName: string
  provider: string
  model: string
  executionType: string
  enabled: boolean
}> = {
  officialId: { type: "string", required: true, defaultValue: "unknown" },
  runtimeName: { type: "string", required: true, defaultValue: "Unnamed Runtime" },
  provider: { type: "string", required: true, defaultValue: "unknown" },
  model: { type: "string", required: true, defaultValue: "unknown" },
  executionType: { type: "string", required: false, defaultValue: "implementation" },
  enabled: { type: "boolean", required: false, defaultValue: false },
}

export const ChronicleEventSchema: Schema<{
  id: string
  date: string
  title: string
  description: string
  impact: string
  category: string
}> = {
  id: { type: "string", required: true, defaultValue: "unknown" },
  date: { type: "string", required: true, defaultValue: "2026-06-01" },
  title: { type: "string", required: true, defaultValue: "Untitled event" },
  description: { type: "string", required: false, defaultValue: "" },
  impact: { type: "string", required: false, defaultValue: "low" },
  category: { type: "string", required: false, defaultValue: "growth" },
}

export const AgentProfileSchema: Schema<{
  officialId: string
  capabilities: {
    execution: number
    planning: number
    review: number
    research: number
    stability: number
    creativity: number
    costControl: number
    riskAwareness: number
  }
}> = {
  officialId: { type: "string", required: true, defaultValue: "unknown" },
  capabilities: {
    type: "object",
    required: false,
    defaultValue: {
      execution: 50, planning: 50, review: 50, research: 50,
      stability: 50, creativity: 50, costControl: 50, riskAwareness: 50,
    },
  },
}
