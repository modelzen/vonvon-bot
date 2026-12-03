import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path';
import { paths } from '../../config/paths';
import { log } from '../../core/logger';
import { binChildEnv, toolDirectories } from '../../platform/tool-path';
import { readProviderBin } from '../../service/codex-bin';
import { runSetupChild } from '../codex-appserver/managed-install';
import { ProviderProcessCleanupError, ProviderProcessExitError } from '../owned-process';
import type { AcpProviderSpec } from './types';

const IS_WIN = process.platform === 'win32';

export type AcpBinarySource = 'explicit' | 'app' | 'homebrew' | 'npm' | 'standalone' | 'unknown';

export interface AcpBinaryResolution {
  executable: string | null;
  candidates: string[];
  source: AcpBinarySource;
}

export interface AcpLocateOptions {
  home?: string;
  dataRoot?: string;
  env?: NodeJS.ProcessEnv;
  explicitBin?: string | null;
}

const versionCache = new Map<string, string>();
const versionInFlight = new Map<string, Promise<string | null>>();
const failedVersionProbes = new Set<string>();
const versionFingerprints = new Map<string, string | null>();

export function fileFingerprint(path: string): string | null {
  try {
    const info = statSync(path);
    return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

function execCandidates(dir: string, base: string, env: NodeJS.ProcessEnv): string[] {
  const exact = join(dir, base);
  if (!IS_WIN || extname(base)) return [exact];
  const exts = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map(e => e.trim()).filter(Boolean);
  return [exact, ...exts.map(e => join(dir, base + e.toLowerCase()))];
}

function isRunnableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, IS_WIN ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build child process env for an ACP CLI executable.
 * When `bin` sits beside its own `node` runtime (e.g. nvm `~/.nvm/versions/node/v24.x/bin/dsh`),
 * prepend `dirname(bin)` to `PATH` so `#!/usr/bin/env node` resolves the matching Node runtime
 * rather than an older `/usr/local/bin/node` from launchd/systemd.
 */
export function acpChildEnv(bin: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = binChildEnv(bin, base);
  if (!IS_WIN && isAbsolute(bin)) {
    const dir = dirname(bin);
    if (isRunnableFile(join(dir, 'node'))) {
      const entries = (env.PATH ?? '').split(delimiter).filter(entry => entry && entry !== dir);
      env.PATH = [dir, ...entries].join(delimiter);
    }
  }
  return env;
}

function classifySource(executable: string, isExplicit: boolean): AcpBinarySource {
  if (isExplicit) return 'explicit';
  const normalized = executable.replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('.app/')) return 'app';
  if (normalized.includes('/homebrew/') || normalized.includes('/opt/homebrew/') || normalized.includes('/usr/local/cellar/')) return 'homebrew';
  if (normalized.includes('/node_modules/') || normalized.includes('/.nvm/') || normalized.includes('/npm/')) return 'npm';
  if (normalized.includes('/.local/bin/') || normalized.includes('/.dsh/bin/')) return 'standalone';
  return 'unknown';
}

export function resolveAcpBinary(spec: AcpProviderSpec, opts: AcpLocateOptions = {}): AcpBinaryResolution {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const dataRoot = opts.dataRoot ?? paths.appDir;
  const savedOverride = opts.explicitBin !== undefined
    ? opts.explicitBin
    : (() => {
        try { return readProviderBin(spec.id, dataRoot); }
        catch { return undefined; }
      })();
  const envOverride = env[spec.envBinVar]?.trim() || undefined;
  const explicit = savedOverride ?? envOverride;

  const found: string[] = [];
  const pathVal = env.PATH ?? env.Path ?? env.path ?? '';
  const dirs: string[] = [];
  for (const dir of pathVal.split(delimiter).filter(Boolean)) {
    dirs.push(dir.replace(/^"|"$/g, ''));
  }
  dirs.push(...spec.extraSearchDirs(home, env));
  try {
    const nvm = join(home, '.nvm', 'versions', 'node');
    const versions = readdirSync(nvm)
      .filter(version => /^v\d+\.\d+\.\d+$/.test(version))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    dirs.push(...versions.map(version => join(nvm, version, 'bin')));
  } catch { /* no nvm */ }
  dirs.push(...toolDirectories(home));

  const seenDirs = new Set<string>();
  for (const dir of dirs) {
    if (!dir || seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    for (const binName of spec.binaryNames) {
      for (const candidate of execCandidates(dir, binName, env)) {
        if (isRunnableFile(candidate)) found.push(candidate);
      }
    }
  }

  const candidates = [...new Set(found)];
  if (explicit) {
    if (existsSync(explicit) && isRunnableFile(explicit)) {
      const merged = [explicit, ...candidates.filter(c => c !== explicit)];
      return { executable: explicit, candidates: merged, source: 'explicit' };
    }
    return { executable: null, candidates, source: 'explicit' };
  }
  const executable = candidates[0] ?? null;
  return {
    executable,
    candidates,
    source: executable ? classifySource(executable, false) : 'unknown',
  };
}

export function cachedAcpVersion(bin: string): string | null | undefined {
  if (versionFingerprints.has(bin) && versionFingerprints.get(bin) !== fileFingerprint(bin)) return undefined;
  return versionCache.get(bin) ?? (failedVersionProbes.has(bin) ? null : undefined);
}

export async function acpVersionAsync(
  bin: string,
  versionArgs: readonly string[],
  opts?: { force?: boolean },
): Promise<string | null> {
  const before = fileFingerprint(bin);
  const key = JSON.stringify([bin, before, versionArgs]);
  const inFlight = versionInFlight.get(key);
  if (inFlight) return inFlight;
  if (!opts?.force) {
    const hit = cachedAcpVersion(bin);
    if (typeof hit === 'string') return hit;
  }
  const pending = probeAcpVersion(bin, versionArgs, before).finally(() => versionInFlight.delete(key));
  versionInFlight.set(key, pending);
  return pending;
}

const DIAGNOSTIC_LINE = /^(?:\[|\d{4}-\d{2}-\d{2}[T ]|(?:warn(?:ing)?|err(?:or)?|info|debug|trace|notice|fatal|hint)\b[:\s-])/i;
const CLEAN_VERSION_LINE = /^(?:[A-Za-z0-9@/_.-]+(?:\s+[A-Za-z0-9@/_.-]+){0,2}\s+)?(?:version[:\s]+)?v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:\s+\([^)\r\n]{1,48}\))?$/i;

/** Extract a controlled semver version token from `--version` stdout; ignore diagnostic lines. */
export function parseAcpVersion(raw: string): string | null {
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.length > 160 || DIAGNOSTIC_LINE.test(line)) continue;
    // Reject IPv4 addresses or quad-dotted strings like 127.0.0.1
    if (/\b\d+\.\d+\.\d+\.\d+\b/.test(line)) continue;
    const match = CLEAN_VERSION_LINE.exec(line);
    if (match?.[1]) return match[1].slice(0, 64);
  }
  return null;
}

async function probeAcpVersion(
  bin: string,
  versionArgs: readonly string[],
  before: string | null,
): Promise<string | null> {
  let out: string | null;
  try {
    const raw = await runSetupChild(bin, [...versionArgs], {
      cwd: homedir(),
      env: acpChildEnv(bin),
      signal: new AbortController().signal,
      timeoutMs: IS_WIN ? 15_000 : 4_000,
    });
    out = parseAcpVersion(raw);
    if (out === null && raw.trim()) {
      log.warn('agent', 'acp-version-unparseable', { bin, output: raw.trim().replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 160) });
    }
  } catch (error) {
    if (error instanceof ProviderProcessCleanupError && !(error instanceof ProviderProcessExitError)) throw error;
    out = null;
  }
  if (before !== fileFingerprint(bin)) return null;
  versionFingerprints.set(bin, before);
  if (out !== null) {
    versionCache.set(bin, out);
    failedVersionProbes.delete(bin);
  } else {
    versionCache.delete(bin);
    failedVersionProbes.add(bin);
  }
  return out;
}
