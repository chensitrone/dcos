import { describe, expect, it } from 'vitest';
import {
  createStageError,
  formatMetricProvenance,
  parseDcosTaskContext,
  validateBoundedQuery,
} from '../lib/agent-native-contract';

describe('agent-native-contract', () => {
  it('parses valid stateless DCOS_TASK_CONTEXT snapshot', () => {
    const res = parseDcosTaskContext(
      JSON.stringify({
        projectId: 'demo-app',
        workspacePath: '/workspace/demo-app',
        actor: 'codex',
        mode: 'read_only',
      }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.context.projectId).toBe('demo-app');
      expect(res.context.mode).toBe('read_only');
    }
  });

  it('rejects missing context and forbids secret leakage in snapshot', () => {
    const missing = parseDcosTaskContext(undefined);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.stage).toBe('context');
      expect(missing.requestState).toBe('not_sent');
      expect(missing.automaticRetry).toBe(false);
    }

    const withSecret = parseDcosTaskContext({
      projectId: 'demo-app',
      workspacePath: '/workspace/demo-app',
      actor: 'codex',
      mode: 'read_only',
      apiKey: 'should-never-be-here',
    });
    expect(withSecret.ok).toBe(false);
    if (!withSecret.ok) {
      expect(withSecret.code).toBe('SECRET_IN_TASK_CONTEXT');
    }
  });

  it('enforces bounded list vs scan budgets', () => {
    expect(validateBoundedQuery({ mode: 'list', pageSize: 20 })).toEqual({ ok: true });

    const oversized = validateBoundedQuery({ mode: 'list', pageSize: 200 });
    expect(oversized.ok).toBe(false);

    const unboundedScan = validateBoundedQuery({ mode: 'scan', pageSize: 20 });
    expect(unboundedScan.ok).toBe(false);
    if (!unboundedScan.ok) expect(unboundedScan.code).toBe('SCAN_REQUIRES_DATE_WINDOW');

    const validScan = validateBoundedQuery({
      mode: 'scan',
      pageSize: 20,
      maxPages: 5,
      startDate: '2026-11-01',
      endDate: '2026-11-24',
    });
    expect(validScan).toEqual({ ok: true });
  });

  it('formats official vs derived metric provenance explicitly', () => {
    const official = formatMetricProvenance({
      kind: 'official',
      label: '当日实收营业额',
      source: '门店订单实盘账本',
      scopeNote: '2026-11-24 已完成订单',
    });
    expect(official).toContain('[官方/实盘]');

    const derived = formatMetricProvenance({
      kind: 'derived',
      label: '单杯毛利率',
      source: 'Demo BOM Cost Sheet',
      formula: '(售价 - 配方原料成本) / 售价',
    });
    expect(derived).toContain('[派生/估算·根据已查询数据计算]');
    expect(derived).toContain('公式：');
  });

  it('constructs non-retrying stage errors cleanly', () => {
    const err = createStageError({
      stage: 'write-gate',
      code: 'WRITE_DISABLED',
      message: '未开启受控写入开关',
      nextStep: '确认操作范围后开启会话级开关并重新发起。',
    });
    expect(err.automaticRetry).toBe(false);
    expect(err.requestState).toBe('not_sent');
  });
});
