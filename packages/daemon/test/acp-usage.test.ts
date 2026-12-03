import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchAntigravityUsageBundle,
  parseAntigravityUsageOutput,
  resetAntigravityUsageCacheForTests,
} from '../src/agent/acp/usage';
import { UsageError } from '../src/agent/types';
import { parseCollaborationRequest } from '../src/admin/collaboration';
import { parseBindGroupInput } from '../src/admin/groups';

describe('Antigravity usage adapter', () => {
  beforeEach(() => {
    resetAntigravityUsageCacheForTests();
  });

  it('parses agy usage TSV output into used percentages and omits epoch-zero reset timestamps', () => {
    const sample = [
      'Gemini Models\tWeekly Limit Remaining\t65%\t2026-12-08T05:59:14Z',
      'Gemini Models\tFive Hour Limit Remaining\t86%\t2026-12-03T11:28:20Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    ].join('\n');

    const bundle = parseAntigravityUsageOutput(sample, 1_700_000_000_000);
    expect(bundle.usage.fetchedAt).toBe(1_700_000_000_000);
    expect(bundle.usage.main).toEqual({
      name: 'Gemini 模型',
      primary: { usedPercent: 14, windowSeconds: 18000, resetAt: Math.round(Date.parse('2026-12-03T11:28:20Z') / 1000) },
      secondary: { usedPercent: 35, windowSeconds: 604800, resetAt: Math.round(Date.parse('2026-12-08T05:59:14Z') / 1000) },
    });
    expect(bundle.usage.extras).toEqual([
      {
        name: 'Claude / GPT 模型',
        primary: { usedPercent: 0, windowSeconds: 18000 },
        secondary: { usedPercent: 0, windowSeconds: 604800 },
      },
    ]);
  });

  it('ignores unknown diagnostic stdout lines with percentages so sensitive CLI stdout never leaks into RPC responses', () => {
    const poisoned = [
      'WARN /Users/secret/token_abc\tDiagnostic 50%\t50%\t2026-12-03T11:28:20Z',
      'Secret Group LEAK_MARKER_999\tWeekly Limit Remaining\t50%\t2026-12-08T05:59:14Z',
      'Gemini Models\tUnknown Metric LEAK_2\t40%\t2026-12-08T05:59:14Z',
      'Gemini Models\tFive Hour Limit Remaining\t82%\t2026-12-03T11:28:20Z',
    ].join('\n');

    const bundle = parseAntigravityUsageOutput(poisoned, 1_700_000_000_000);
    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain('LEAK_MARKER_999');
    expect(serialized).not.toContain('token_abc');
    expect(serialized).not.toContain('LEAK_2');
    expect(bundle.usage.main).toEqual({
      name: 'Gemini 模型',
      primary: { usedPercent: 18, windowSeconds: 18000, resetAt: Math.round(Date.parse('2026-12-03T11:28:20Z') / 1000) },
    });
    expect(bundle.usage.extras).toEqual([]);
  });

  it('rejects impossible calendar dates, trailing-tab extra columns, handles Go 0001-01-01 zero dates, deduplicates repeated windows, and preserves all three durations', () => {
    const sample = [
      'Gemini Models\tWeekly Limit Remaining\t65%\t2026-02-30T00:00:00Z',
      'Gemini Models\tWeekly Limit Remaining\t60%\t2026-12-08T05:59:14Z\t\t',
      'Gemini Models\tWeekly Limit Remaining\t55%\t0001-01-01T00:00:00Z',
      'Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-09T00:00:00Z',
      'Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-03T11:28:20Z',
      'Gemini Models\tDaily Limit Remaining\t70%\t2026-12-04T00:00:00Z',
    ].join('\n');

    const bundle = parseAntigravityUsageOutput(sample, 1_700_000_000_000);
    expect(bundle.usage.main).toEqual({
      name: 'Gemini 模型',
      primary: { usedPercent: 20, windowSeconds: 18000, resetAt: Math.round(Date.parse('2026-12-03T11:28:20Z') / 1000) },
      secondary: { usedPercent: 30, windowSeconds: 86400, resetAt: Math.round(Date.parse('2026-12-04T00:00:00Z') / 1000) },
    });
    expect(bundle.usage.extras).toEqual([
      {
        name: 'Gemini 模型',
        primary: { usedPercent: 45, windowSeconds: 604800 },
      },
    ]);
  });

  it('caches fresh reads, falls back to stale cache on transient errors, and classifies auth errors safely', async () => {
    const sample = 'Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-03T11:28:20Z\n';
    let clock = 10_000;
    const exec = vi.fn(async () => ({ stdout: sample, stderr: '' }));
    const deps = {
      resolveBinary: () => ({ executable: '/usr/local/bin/agy' }),
      exec,
      now: () => clock,
    };

    const first = await fetchAntigravityUsageBundle(false, deps);
    expect(first.usage.main.primary?.usedPercent).toBe(20);
    expect(exec).toHaveBeenCalledTimes(1);

    // Within 60s TTL: served from cache.
    clock += 10_000;
    const cached = await fetchAntigravityUsageBundle(false, deps);
    expect(cached).toBe(first);
    expect(exec).toHaveBeenCalledTimes(1);

    // Past 60s TTL + transient failure: returns stale cached bundle.
    clock += 60_000;
    exec.mockRejectedValueOnce(new Error('network timeout'));
    const stale = await fetchAntigravityUsageBundle(false, deps);
    expect(stale).toBe(first);
    expect(exec).toHaveBeenCalledTimes(2);

    // Auth failure does not reuse stale data and never leaks raw stderr token strings.
    exec.mockRejectedValueOnce(Object.assign(new Error('exit 1'), { stderr: 'Authentication required: secret_token_123' }));
    await expect(fetchAntigravityUsageBundle(true, deps)).rejects.toSatisfy(
      (err: unknown) => err instanceof UsageError && err.kind === 'need-relogin' && !err.message.includes('secret_token_123'),
    );
  });

  it('throws no-auth when agy binary cannot be resolved', async () => {
    await expect(
      fetchAntigravityUsageBundle(false, { resolveBinary: () => ({ executable: null }) }),
    ).rejects.toSatisfy((err: unknown) => err instanceof UsageError && err.kind === 'no-auth');
  });
});

describe('createProject & bindGroup optional permission mode parsing', () => {
  it('accepts valid permission mode and rejects invalid values', () => {
    const created = parseCollaborationRequest({
      action: 'createProject',
      requestId: 'req_1234567890abcdef',
      name: 'demo',
      kind: 'multi',
      mode: 'write',
      backend: 'antigravity-acp',
    });
    expect(created).toMatchObject({ action: 'createProject', mode: 'write' });

    expect(() => parseCollaborationRequest({
      action: 'createProject',
      requestId: 'req_1234567890abcdef',
      name: 'demo',
      kind: 'multi',
      mode: 'invalid',
      backend: 'antigravity-acp',
    })).toThrow('权限档位无效');

    const bound = parseBindGroupInput({
      chatId: 'oc_test_1',
      projectName: 'demo',
      backend: 'dsh-acp',
      kind: 'multi',
      mode: 'write',
    });
    expect(bound.mode).toBe('write');

    expect(() => parseBindGroupInput({
      chatId: 'oc_test_1',
      projectName: 'demo',
      backend: 'dsh-acp',
      kind: 'multi',
      mode: 'bogus',
    })).toThrow('群绑定参数无效');
  });
});
