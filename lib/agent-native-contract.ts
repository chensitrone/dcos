export type DcosActor = 'codex' | 'hermes' | 'reasonix' | 'censor' | 'operator';
export type DcosExecutionMode = 'read_only' | 'dry_run' | 'authorized_write';

export interface DcosTaskContext {
  readonly projectId: string;
  readonly workspacePath: string;
  readonly actor: DcosActor;
  readonly mode: DcosExecutionMode;
}

export type DcosFailureStage = 'auth' | 'context' | 'write-gate' | 'review';
export type DcosRequestState = 'not_sent' | 'failed';

export interface DcosStageError {
  readonly ok: false;
  readonly stage: DcosFailureStage;
  readonly code: string;
  readonly message: string;
  readonly requestState: DcosRequestState;
  readonly automaticRetry: false;
  readonly nextStep: string;
}

export type MetricProvenanceKind = 'official' | 'derived';

export interface MetricProvenance {
  readonly kind: MetricProvenanceKind;
  readonly label: string;
  readonly source: string;
  readonly formula?: string;
  readonly scopeNote?: string;
}

export interface BoundedQueryInput {
  readonly mode: 'list' | 'scan';
  readonly pageSize: number;
  readonly maxPages?: number;
  readonly startDate?: string;
  readonly endDate?: string;
}

const VALID_ACTORS = new Set<DcosActor>(['codex', 'hermes', 'reasonix', 'censor', 'operator']);
const VALID_MODES = new Set<DcosExecutionMode>(['read_only', 'dry_run', 'authorized_write']);
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function createStageError(params: {
  stage: DcosFailureStage;
  code: string;
  message: string;
  requestState?: DcosRequestState;
  nextStep: string;
}): DcosStageError {
  return {
    ok: false,
    stage: params.stage,
    code: params.code,
    message: params.message,
    requestState: params.requestState ?? 'not_sent',
    automaticRetry: false,
    nextStep: params.nextStep,
  };
}

export function parseDcosTaskContext(
  raw: string | Record<string, unknown> | null | undefined,
): { ok: true; context: DcosTaskContext } | DcosStageError {
  if (!raw) {
    return createStageError({
      stage: 'context',
      code: 'MISSING_TASK_CONTEXT',
      message: '缺少显式 DCOS_TASK_CONTEXT 快照，禁止回退到全局默认项目。',
      nextStep: '请显式传入包含 projectId、workspacePath、actor、mode 的任务快照。',
    });
  }

  let parsed: Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const obj = JSON.parse(raw) as unknown;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error('not an object');
      }
      parsed = obj as Record<string, unknown>;
    } catch {
      return createStageError({
        stage: 'context',
        code: 'INVALID_TASK_CONTEXT_JSON',
        message: 'DCOS_TASK_CONTEXT 不是合法 JSON 对象。',
        nextStep: '请检查序列化格式后重新传入，不自动降级。',
      });
    }
  } else {
    parsed = raw;
  }

  // 严禁凭证字段混入任务快照
  for (const forbidden of ['token', 'apiKey', 'secret', 'password', 'accessToken']) {
    if (forbidden in parsed) {
      return createStageError({
        stage: 'context',
        code: 'SECRET_IN_TASK_CONTEXT',
        message: `任务快照禁止携带敏感字段：${forbidden}`,
        nextStep: '请剥离凭证字段，仅保留四字段非敏感任务快照。',
      });
    }
  }

  const projectId = typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '';
  const workspacePath = typeof parsed.workspacePath === 'string' ? parsed.workspacePath.trim() : '';
  const actor = parsed.actor as DcosActor;
  const mode = parsed.mode as DcosExecutionMode;

  if (!PROJECT_ID_RE.test(projectId)) {
    return createStageError({
      stage: 'context',
      code: 'INVALID_PROJECT_ID',
      message: `非法 projectId：${projectId || '(空)'}`,
      nextStep: 'projectId 须为小写字母、数字或连字符。',
    });
  }
  if (!workspacePath) {
    return createStageError({
      stage: 'context',
      code: 'MISSING_WORKSPACE_PATH',
      message: '缺少 workspacePath 绝对路径。',
      nextStep: '请提供已核实的本地项目根目录路径。',
    });
  }
  if (!VALID_ACTORS.has(actor)) {
    return createStageError({
      stage: 'context',
      code: 'INVALID_ACTOR',
      message: `不支持的 actor：${String(actor)}`,
      nextStep: 'actor 须为 codex、hermes、reasonix、censor 或 operator。',
    });
  }
  if (!VALID_MODES.has(mode)) {
    return createStageError({
      stage: 'context',
      code: 'INVALID_MODE',
      message: `不支持的 mode：${String(mode)}`,
      nextStep: 'mode 须为 read_only、dry_run 或 authorized_write。',
    });
  }

  return {
    ok: true,
    context: Object.freeze({ projectId, workspacePath, actor, mode }),
  };
}

export function validateBoundedQuery(
  input: BoundedQueryInput,
  limits: { maxPageSize?: number; maxScanPages?: number; maxScanDays?: number } = {},
): { ok: true } | DcosStageError {
  const maxPageSize = limits.maxPageSize ?? 50;
  const maxScanPages = limits.maxScanPages ?? 20;
  const maxScanDays = limits.maxScanDays ?? 90;

  if (!Number.isInteger(input.pageSize) || input.pageSize < 1 || input.pageSize > maxPageSize) {
    return createStageError({
      stage: 'context',
      code: 'PAGE_SIZE_OUT_OF_RANGE',
      message: `pageSize 须为 1..${maxPageSize} 的整数，当前为 ${input.pageSize}`,
      nextStep: `请将 pageSize 调整至 ${maxPageSize} 以内后重试。`,
    });
  }

  if (input.mode === 'scan') {
    if (!input.startDate || !input.endDate || !ISO_DATE_RE.test(input.startDate) || !ISO_DATE_RE.test(input.endDate)) {
      return createStageError({
        stage: 'context',
        code: 'SCAN_REQUIRES_DATE_WINDOW',
        message: 'scan 模式必须显式提供 YYYY-MM-DD 格式的 startDate 与 endDate。',
        nextStep: '请补齐明确时间窗，或改用单页 list 模式。',
      });
    }
    const diffDays = Math.round(
      (Date.parse(`${input.endDate}T00:00:00Z`) - Date.parse(`${input.startDate}T00:00:00Z`)) / 86_400_000,
    );
    if (diffDays < 0 || diffDays > maxScanDays) {
      return createStageError({
        stage: 'context',
        code: 'SCAN_WINDOW_EXCEEDED',
        message: `scan 时间窗跨度须在 0..${maxScanDays} 天内，当前为 ${diffDays} 天。`,
        nextStep: '请按时间分段扫描，避免单次全库遍历。',
      });
    }
    const pages = input.maxPages ?? 0;
    if (!Number.isInteger(pages) || pages < 1 || pages > maxScanPages) {
      return createStageError({
        stage: 'context',
        code: 'SCAN_BUDGET_INVALID',
        message: `scan 必须声明 1..${maxScanPages} 的 maxPages 预算，当前为 ${pages}。`,
        nextStep: '请设置合理的 maxPages 预算上限。',
      });
    }
  }

  return { ok: true };
}

export function formatMetricProvenance(provenance: MetricProvenance): string {
  if (provenance.kind === 'official') {
    return `[官方/实盘] ${provenance.label}（来源：${provenance.source}${provenance.scopeNote ? `；范围：${provenance.scopeNote}` : ''}）`;
  }
  const formulaPart = provenance.formula ? `；公式：${provenance.formula}` : '';
  const scopePart = provenance.scopeNote ? `；前提：${provenance.scopeNote}` : '';
  return `[派生/估算·根据已查询数据计算] ${provenance.label}（依据：${provenance.source}${formulaPart}${scopePart}）`;
}
