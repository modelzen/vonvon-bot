import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { UsageError, type AccountUsageBundle, type RateBucket, type RateWindow } from '../types';
import { resolveAcpBinary, type AcpBinaryResolution } from './locate';
import { ANTIGRAVITY_ACP_SPEC } from './presets';

const execFileAsync = promisify(execFile);

const CACHE_MS = 60_000;
const STALE_MS = 10 * 60_000;
const USAGE_TIMEOUT_MS = 10_000;
/** Epoch-zero sentinel timestamps like 1970-01-01T00:00:00Z mean no active reset window yet. */
const MIN_VALID_RESET_MS = 86_400_000;

export type AntigravityUsageDeps = {
  resolveBinary?: () => Pick<AcpBinaryResolution, 'executable'>;
  exec?: (executable: string, args: string[], options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide: boolean }) => Promise<{ stdout: string; stderr: string }>;
  now?: () => number;
};

let cache: { key: string; data: AccountUsageBundle } | undefined;
const pending = new Map<string, Promise<AccountUsageBundle>>();

export function resetAntigravityUsageCacheForTests(): void {
  cache = undefined;
  pending.clear();
}

const KNOWN_GROUPS: ReadonlyArray<{ pattern: RegExp; key: string; displayName: string }> = [
  { pattern: /^gemini\s+models?$/i, key: 'gemini', displayName: 'Gemini 模型' },
  { pattern: /^claude\s+and\s+gpt\s+models?$/i, key: 'claude-gpt', displayName: 'Claude / GPT 模型' },
];

const STRICT_PERCENT_RE = /^(\d{1,3}(?:\.\d+)?)\s*%$/;
const STRICT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

function matchKnownGroup(raw: string): { key: string; displayName: string } | null {
  const trimmed = raw.trim();
  for (const entry of KNOWN_GROUPS) {
    if (entry.pattern.test(trimmed)) return { key: entry.key, displayName: entry.displayName };
  }
  return null;
}

function classifyWindow(label: string): { windowSeconds: number; isRemaining: boolean } | null {
  const trimmed = label.trim();
  const fiveHour = /^five\s+hour\s+limit\s+(remaining|used)$/i.exec(trimmed);
  if (fiveHour) return { windowSeconds: 18000, isRemaining: fiveHour[1]!.toLowerCase() === 'remaining' };
  const weekly = /^weekly\s+limit\s+(remaining|used)$/i.exec(trimmed);
  if (weekly) return { windowSeconds: 604800, isRemaining: weekly[1]!.toLowerCase() === 'remaining' };
  const daily = /^daily\s+limit\s+(remaining|used)$/i.exec(trimmed);
  if (daily) return { windowSeconds: 86400, isRemaining: daily[1]!.toLowerCase() === 'remaining' };
  return null;
}

function parsePercent(raw: string, isRemaining: boolean): number | null {
  const match = STRICT_PERCENT_RE.exec(raw.trim());
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num < 0 || num > 100) return null;
  const used = isRemaining ? 100 - num : num;
  return Math.min(100, Math.max(0, Math.round(used * 10) / 10));
}

function parseResetAt(raw: string | undefined): { ok: true; value?: number } | { ok: false } {
  if (raw === undefined) return { ok: true };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  const match = STRICT_ISO_RE.exec(trimmed);
  if (!match) return { ok: false };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzHour = match[7] !== undefined ? Number(match[7]) : 0;
  const tzMinute = match[8] !== undefined ? Number(match[8]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 || tzHour > 23 || tzMinute > 59) {
    return { ok: false };
  }
  // Use setUTCFullYear so years 0000-0099 (e.g. Go time.Time zero 0001-01-01) are not remapped to 1900+,
  // while still rejecting JS calendar rollovers such as 2026-02-30 becoming 2026-03-02.
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  check.setUTCHours(hour, minute, second, 0);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    return { ok: false };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return { ok: false };
  if (ms <= MIN_VALID_RESET_MS) return { ok: true };
  return { ok: true, value: Math.round(ms / 1000) };
}

/**
 * Parse `agy usage` tabular output using a strict group & metric allowlist so arbitrary
 * CLI diagnostic stdout lines can never leak through RPC responses:
 *   Gemini Models\tWeekly Limit Remaining\t65%\t2026-12-08T05:59:14Z
 *   Gemini Models\tFive Hour Limit Remaining\t86%\t2026-12-03T11:28:20Z
 */
export function parseAntigravityUsageOutput(output: string, fetchedAt = Date.now()): AccountUsageBundle {
  const groups = new Map<string, { name: string; windows: Map<number, RateWindow> }>();
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine.trim() || !rawLine.includes('\t')) continue;
    const cols = rawLine.split('\t').map(col => col.trim());
    if (cols.length < 3 || cols.length > 4) continue;
    const [groupRaw, metricRaw, percentRaw, resetRaw] = cols;
    if (!groupRaw || !metricRaw || !percentRaw) continue;
    const knownGroup = matchKnownGroup(groupRaw);
    if (!knownGroup) continue;
    const classified = classifyWindow(metricRaw);
    if (!classified) continue;
    const usedPercent = parsePercent(percentRaw, classified.isRemaining);
    if (usedPercent === null) continue;
    const reset = parseResetAt(resetRaw);
    if (!reset.ok) continue;
    const window: RateWindow = {
      usedPercent,
      windowSeconds: classified.windowSeconds,
      ...(reset.value !== undefined ? { resetAt: reset.value } : {}),
    };
    const group = groups.get(knownGroup.key) ?? { name: knownGroup.displayName, windows: new Map<number, RateWindow>() };
    // Deduplicate identical window durations per group so duplicate rows cannot displace another window.
    if (!group.windows.has(classified.windowSeconds)) {
      group.windows.set(classified.windowSeconds, window);
    }
    groups.set(knownGroup.key, group);
  }
  const ordered: RateBucket[] = [];
  const overflow: RateBucket[] = [];
  for (const group of groups.values()) {
    const sorted = [...group.windows.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, win]) => win);
    if (!sorted.length) continue;
    ordered.push({
      name: group.name,
      primary: sorted[0],
      ...(sorted[1] ? { secondary: sorted[1] } : {}),
    });
    for (let i = 2; i < sorted.length; i += 2) {
      overflow.push({
        name: group.name,
        primary: sorted[i],
        ...(sorted[i + 1] ? { secondary: sorted[i + 1] } : {}),
      });
    }
  }
  if (!ordered.length) {
    throw new UsageError('transient', 'Antigravity 没有返回可用的额度信息。');
  }
  const geminiIndex = ordered.findIndex(bucket => bucket.name === 'Gemini 模型');
  const mainIndex = geminiIndex >= 0 ? geminiIndex : 0;
  const main = ordered[mainIndex]!;
  const extras = [...ordered.filter((_, index) => index !== mainIndex), ...overflow];
  return {
    profile: { topInvocations: [], dailyBuckets: [] },
    usage: {
      main,
      extras,
      fetchedAt,
    },
  };
}

function classifyFailure(error: unknown): UsageError {
  if (error instanceof UsageError) return error;
  const err = error as { stdout?: unknown; stderr?: unknown; message?: unknown; code?: unknown } | null;
  const text = [err?.stdout, err?.stderr, err?.message].filter((v): v is string => typeof v === 'string').join('\n');
  if (/(?:not\s+logged\s+in|please\s+log\s*in|unauthenticated|authentication\s+required|token\s+expired|sign\s+in|401\b)/i.test(text)) {
    return new UsageError('need-relogin', 'Antigravity 登录凭据已失效或未登录。');
  }
  return new UsageError('transient', '暂时无法读取 Antigravity 额度。');
}

export async function fetchAntigravityUsageBundle(force = false, deps: AntigravityUsageDeps = {}): Promise<AccountUsageBundle> {
  const now = deps.now ?? Date.now;
  const resolved = (deps.resolveBinary ?? (() => resolveAcpBinary(ANTIGRAVITY_ACP_SPEC)))();
  if (!resolved.executable) {
    throw new UsageError('no-auth', '这台设备上未找到 Antigravity CLI，无法读取额度。');
  }
  const key = resolved.executable;
  if (!force && cache?.key === key && now() - cache.data.usage.fetchedAt < CACHE_MS) {
    return cache.data;
  }
  const existing = pending.get(key);
  if (existing) return existing;

  const runner = deps.exec ?? (async (executable, args, options) => {
    const out = await execFileAsync(executable, args, options);
    return { stdout: String(out.stdout ?? ''), stderr: String(out.stderr ?? '') };
  });

  const task = (async () => {
    try {
      const { stdout } = await runner(key, ['usage'], {
        timeout: USAGE_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
        env: process.env,
        windowsHide: true,
      });
      const bundle = parseAntigravityUsageOutput(stdout, now());
      cache = { key, data: bundle };
      return bundle;
    } catch (error) {
      const classified = classifyFailure(error);
      if (classified.kind === 'transient' && cache?.key === key && now() - cache.data.usage.fetchedAt < STALE_MS) {
        return cache.data;
      }
      throw classified;
    } finally {
      pending.delete(key);
    }
  })();

  pending.set(key, task);
  return task;
}
