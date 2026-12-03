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

function friendlyGroupName(raw: string): string {
  const trimmed = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (/^gemini\s+models?$/i.test(trimmed)) return 'Gemini 模型';
  if (/^claude\s+and\s+gpt\s+models?$/i.test(trimmed)) return 'Claude / GPT 模型';
  return trimmed.slice(0, 60) || 'Antigravity';
}

function classifyWindow(label: string): { slot: 'primary' | 'secondary'; windowSeconds?: number } {
  if (/five\s*hour|5\s*h/i.test(label)) return { slot: 'primary', windowSeconds: 18000 };
  if (/weekly|7\s*d|week/i.test(label)) return { slot: 'secondary', windowSeconds: 604800 };
  if (/daily|24\s*h|day/i.test(label)) return { slot: 'primary', windowSeconds: 86400 };
  return { slot: 'primary' };
}

function parsePercent(raw: string, label: string): number | null {
  const match = /(-?\d+(?:\.\d+)?)\s*%/.exec(raw);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return null;
  const used = /remaining/i.test(label) ? 100 - num : num;
  return Math.min(100, Math.max(0, Math.round(used * 10) / 10));
}

function parseResetAt(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms) || ms <= MIN_VALID_RESET_MS) return undefined;
  return Math.round(ms / 1000);
}

/**
 * Parse `agy usage` tabular output:
 *   Gemini Models\tWeekly Limit Remaining\t65%\t2026-12-08T05:59:14Z
 *   Gemini Models\tFive Hour Limit Remaining\t86%\t2026-12-03T11:28:20Z
 */
export function parseAntigravityUsageOutput(output: string, fetchedAt = Date.now()): AccountUsageBundle {
  const groups = new Map<string, { name: string; primary?: RateWindow; secondary?: RateWindow }>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.includes('\t')
      ? line.split('\t').map(col => col.trim())
      : line.split(/\s{2,}/).map(col => col.trim());
    if (cols.length < 3) continue;
    const [groupRaw, metricRaw, percentRaw, resetRaw] = cols;
    if (!groupRaw || !metricRaw || !percentRaw) continue;
    const usedPercent = parsePercent(percentRaw, metricRaw);
    if (usedPercent === null) continue;
    const { slot, windowSeconds } = classifyWindow(metricRaw);
    const resetAt = parseResetAt(resetRaw);
    const window: RateWindow = {
      usedPercent,
      ...(windowSeconds !== undefined ? { windowSeconds } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
    };
    const key = groupRaw.toLowerCase();
    const bucket = groups.get(key) ?? { name: friendlyGroupName(groupRaw) };
    if (slot === 'primary') {
      if (!bucket.primary) bucket.primary = window;
      else if (!bucket.secondary) bucket.secondary = window;
    } else {
      if (!bucket.secondary) bucket.secondary = window;
      else if (!bucket.primary) bucket.primary = window;
    }
    groups.set(key, bucket);
  }
  const ordered: RateBucket[] = [...groups.values()].filter(bucket => bucket.primary || bucket.secondary);
  if (!ordered.length) {
    throw new UsageError('transient', 'Antigravity 没有返回可用的额度信息。');
  }
  const geminiIndex = ordered.findIndex(bucket => bucket.name === 'Gemini 模型');
  const mainIndex = geminiIndex >= 0 ? geminiIndex : 0;
  const main = ordered[mainIndex]!;
  const extras = ordered.filter((_, index) => index !== mainIndex);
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
