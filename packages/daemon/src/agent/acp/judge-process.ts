import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '../../core/logger';
import { errorKindFromText } from '../error-kind';
import { JudgeCallError, type JudgeCall, type JudgeCallOutput } from '../types';
import { AcpClient, denyAllPermissionOutcome } from './client';
import { fileFingerprint, resolveAcpBinary } from './locate';
import { extractAcpModels, isAcpAuthError, publicAcpError, sanitizeAcpError } from './models';
import type {
  AcpPromptResult,
  AcpProviderSpec,
  AcpSessionNewResult,
  AcpSessionUpdateParams,
  AcpSetConfigOptionResult,
  AcpToollessPolicy,
} from './types';

const JUDGE_RPC_STUCK_MS = 20_000;
const JUDGE_IDLE_MS = 10 * 60_000;
const JUDGE_RECYCLE_AFTER = 100;
const JUDGE_BACKOFF_MS: readonly number[] = [5_000, 15_000, 60_000];

interface ToollessLaunchConfig {
  scratchDir: string;
  args: string[];
  env?: Record<string, string>;
}

interface AcpJudgeSlot {
  client: AcpClient;
  bin: string;
  fingerprint: string | null;
  scratchDir: string;
  inflight: number;
  judgements: number;
  ending?: 'idle' | 'retired' | 'stuck';
  idleTimer?: NodeJS.Timeout;
  closePromise?: Promise<void>;
}

interface PendingLaunch {
  client?: AcpClient;
  scratchDir?: string;
  settled: Promise<void>;
}

interface ProviderJudgeState {
  current: AcpJudgeSlot | null;
  creating: Promise<AcpJudgeSlot> | null;
  slots: Set<AcpJudgeSlot>;
  starting: Set<PendingLaunch>;
  shutdownEpoch: number;
  backoffStep: number;
  backoffUntil: number;
}

export interface RunAcpJudgeOptions {
  recycleAfter?: number;
  initializeTimeoutMs?: number;
  rpcTimeoutMs?: number;
}

const providerStates = new Map<string, ProviderJudgeState>();

function stateFor(id: string): ProviderJudgeState {
  let state = providerStates.get(id);
  if (!state) {
    state = {
      current: null,
      creating: null,
      slots: new Set(),
      starting: new Set(),
      shutdownEpoch: 0,
      backoffStep: 0,
      backoffUntil: 0,
    };
    providerStates.set(id, state);
  }
  return state;
}

function quoteShellArg(arg: string): string {
  if (process.platform === 'win32') {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

async function createIsolatedScratchDir(): Promise<string> {
  const rawDir = await mkdtemp(join(tmpdir(), 'vonvon-acp-judge-'));
  if (process.platform !== 'win32') {
    await chmod(rawDir, 0o700).catch(() => undefined);
  }
  return realpath(rawDir).catch(() => rawDir);
}

async function cleanupScratchDir(dir: string | undefined): Promise<void> {
  if (!dir) return;
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Prepare a provider-side verifiable tool-less launch environment in a dedicated
 * empty `0o700` scratch directory (never mutating `call.cwd` or user workspaces).
 */
async function prepareToollessLaunch(
  spec: AcpProviderSpec,
  policy: AcpToollessPolicy,
): Promise<ToollessLaunchConfig> {
  const scratchDir = await createIsolatedScratchDir();
  try {
    if (policy === 'antigravity-pre-tool-deny-hook') {
      const agentsDir = join(scratchDir, '.agents');
      await mkdir(agentsDir, { recursive: true, mode: 0o700 });
      const denyScriptPath = join(agentsDir, 'deny-tool.mjs');
      await writeFile(
        denyScriptPath,
        'process.stdout.write(\'{"decision":"deny","reason":"Tools are disabled in judge mode."}\\n\');\n',
        { encoding: 'utf8', mode: 0o700 },
      );
      const hooksConfig = {
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command',
                  command: `${quoteShellArg(process.execPath)} ${quoteShellArg(denyScriptPath)}`,
                },
              ],
            },
          ],
        },
      };
      await writeFile(
        join(agentsDir, 'hooks.json'),
        JSON.stringify(hooksConfig, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      );
      return {
        scratchDir,
        // Disable user-global default customizations while keeping workspace `.agents/hooks.json` active.
        // NEVER pass `spec.fullAccessArgs` (`--dangerously-skip-permissions`).
        args: [...spec.acpArgs, '--include-default-customizations=false'],
        env: spec.extraEnv ? { ...spec.extraEnv } : undefined,
      };
    }

    if (policy === 'opencode-deny-all-env') {
      return {
        scratchDir,
        args: [...spec.acpArgs],
        env: {
          ...(spec.extraEnv ?? {}),
          OPENCODE_PERMISSION: '{"*":"deny"}',
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { '*': 'deny' } }),
          OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
          OPENCODE_DISABLE_CLAUDE_CODE: 'true',
          OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true',
        },
      };
    }

    const exhaustive: never = policy;
    throw new JudgeCallError('unavailable', `${spec.displayName} 暂不支持无工具策略 ${String(exhaustive)}`, false);
  } catch (error) {
    await cleanupScratchDir(scratchDir);
    throw error;
  }
}

function classifyAcpJudgeError(error: unknown, spec: AcpProviderSpec, stderr?: string): JudgeCallError {
  if (error instanceof JudgeCallError) return error;
  const diag = sanitizeAcpError(error, stderr);
  const publicMsg = publicAcpError(spec, error, stderr, 'session');
  if (isAcpAuthError(error, diag)) {
    return new JudgeCallError('auth', publicMsg, false);
  }
  if (/timed?\s*out/i.test(diag)) {
    return new JudgeCallError('timeout', publicMsg, false);
  }
  const kind = errorKindFromText(diag);
  if (kind) {
    return new JudgeCallError(kind, publicMsg, false);
  }
  if (/model.*(not found|unknown|unsupported|invalid)/i.test(diag)) {
    return new JudgeCallError('model', `${spec.displayName} 无法使用所选判断模型，请重新选择。`, false);
  }
  return new JudgeCallError('failed', publicMsg, false);
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  const obj = content as Record<string, unknown>;
  if (typeof obj.text === 'string') return obj.text;
  if (obj.content) return extractText(obj.content);
  return '';
}

function closeSlot(spec: AcpProviderSpec, state: ProviderJudgeState, slot: AcpJudgeSlot, timeoutMs = 2_000): Promise<void> {
  clearTimeout(slot.idleTimer);
  if (state.current === slot) state.current = null;
  if (!slot.closePromise) {
    slot.closePromise = (async () => {
      try {
        await slot.client.close(timeoutMs);
      } catch (err) {
        log.fail('judge', err, { phase: 'acp-judge-slot-close', backend: spec.id });
      } finally {
        await cleanupScratchDir(slot.scratchDir);
        state.slots.delete(slot);
      }
    })();
  }
  return slot.closePromise;
}

function scheduleIdle(spec: AcpProviderSpec, state: ProviderJudgeState, slot: AcpJudgeSlot): void {
  clearTimeout(slot.idleTimer);
  if (slot.inflight > 0 || slot.ending) return;
  slot.idleTimer = setTimeout(() => {
    if (slot.inflight > 0 || slot.ending) return;
    slot.ending = 'idle';
    void closeSlot(spec, state, slot, 2_000);
  }, JUDGE_IDLE_MS);
  slot.idleTimer.unref?.();
}

async function acquireSlot(
  spec: AcpProviderSpec,
  policy: AcpToollessPolicy,
  resolveBin: () => string | null,
  options?: RunAcpJudgeOptions,
): Promise<{ slot: AcpJudgeSlot; cold: boolean }> {
  const state = stateFor(spec.id);
  const bin = resolveBin();
  if (!bin) throw new JudgeCallError('unavailable', `${spec.displayName} 尚未安装或找不到可执行文件`, false);
  const fp = fileFingerprint(bin);
  const recycleAfter = options?.recycleAfter ?? JUDGE_RECYCLE_AFTER;

  if (state.current && !state.current.ending && !state.current.client.exited) {
    if (state.current.bin === bin && state.current.fingerprint === fp && state.current.judgements < recycleAfter) {
      clearTimeout(state.current.idleTimer);
      return { slot: state.current, cold: false };
    }
    const old = state.current;
    state.current = null;
    old.ending = 'retired';
    clearTimeout(old.idleTimer);
    if (old.inflight === 0) void closeSlot(spec, state, old, 2_000);
  }

  if (Date.now() < state.backoffUntil) {
    throw new JudgeCallError('failed', `${spec.displayName} 判断进程刚出错，稍后重试`, false);
  }

  if (!state.creating) {
    const epoch = state.shutdownEpoch;
    let resolveSettled!: () => void;
    const settled = new Promise<void>(resolve => { resolveSettled = resolve; });
    const pending: PendingLaunch = { settled };
    state.starting.add(pending);

    let creatingPromise!: Promise<AcpJudgeSlot>;
    creatingPromise = (async () => {
      let launch: ToollessLaunchConfig | undefined;
      let client: AcpClient | undefined;
      try {
        launch = await prepareToollessLaunch(spec, policy);
        pending.scratchDir = launch.scratchDir;
        if (state.shutdownEpoch !== epoch) {
          throw new JudgeCallError('closed', 'Bot 正在关闭', false);
        }

        // Judge / Title processes NEVER pass fullAccessArgs, ALWAYS enforce provider-side tool-less
        // isolation, and ALWAYS cancel any permission request as defense-in-depth.
        client = new AcpClient({
          bin,
          args: launch.args,
          cwd: launch.scratchDir,
          providerName: `${spec.displayName} Judge`,
          env: launch.env,
          quietOutput: true,
          initializeTimeoutMs: options?.initializeTimeoutMs ?? JUDGE_RPC_STUCK_MS,
          onPermissionRequest: denyAllPermissionOutcome,
        });
        pending.client = client;

        await client.connect();
        if (state.shutdownEpoch !== epoch) {
          throw new JudgeCallError('closed', 'Bot 正在关闭', false);
        }

        state.backoffStep = 0;
        state.backoffUntil = 0;
        const slot: AcpJudgeSlot = {
          client,
          bin,
          fingerprint: fp,
          scratchDir: launch.scratchDir,
          inflight: 0,
          judgements: 0,
        };
        state.slots.add(slot);
        state.current = slot;
        client.onExit(() => {
          clearTimeout(slot.idleTimer);
          if (state.current === slot) state.current = null;
          if (!slot.ending) slot.ending = 'retired';
          if (slot.inflight === 0) void closeSlot(spec, state, slot, 1_000);
        });
        // Ownership of `client` and `launch.scratchDir` transferred to `slot`.
        client = undefined;
        launch = undefined;
        return slot;
      } catch (error) {
        const stderr = client?.recentStderr();
        if (client) await client.close(1_000).catch(() => undefined);
        if (launch) await cleanupScratchDir(launch.scratchDir);
        if (state.shutdownEpoch !== epoch) {
          throw new JudgeCallError('closed', 'Bot 正在关闭', false);
        }
        const ms = JUDGE_BACKOFF_MS[Math.min(state.backoffStep, JUDGE_BACKOFF_MS.length - 1)] ?? 5_000;
        state.backoffStep++;
        state.backoffUntil = Date.now() + ms;
        throw classifyAcpJudgeError(error, spec, stderr);
      } finally {
        state.starting.delete(pending);
        if (state.creating === creatingPromise) state.creating = null;
        resolveSettled();
      }
    })();
    state.creating = creatingPromise;
  }

  const slot = await state.creating;
  return { slot, cold: true };
}

export async function runAcpJudge(
  spec: AcpProviderSpec,
  call: Omit<JudgeCall, 'schema'> & { schema?: Record<string, unknown> },
  resolveBin: () => string | null = () => resolveAcpBinary(spec).executable,
  options?: RunAcpJudgeOptions,
): Promise<JudgeCallOutput> {
  const policy = spec.toollessPolicy;
  if (!policy) {
    throw new JudgeCallError('unavailable', `${spec.displayName} 暂不支持可验证的无工具隔离模式`, false);
  }
  if (!call.model?.trim()) {
    throw new JudgeCallError('model', `${spec.displayName} 尚未配置判断模型`, false);
  }
  if (call.signal.aborted) throw new JudgeCallError('aborted', '判断已放弃', false);

  const state = stateFor(spec.id);
  const epoch = state.shutdownEpoch;
  const rpcTimeoutMs = options?.rpcTimeoutMs ?? JUDGE_RPC_STUCK_MS;
  const { slot, cold } = await acquireSlot(spec, policy, resolveBin, options);
  if (state.shutdownEpoch !== epoch || slot.ending) {
    throw new JudgeCallError('closed', 'Bot 正在关闭', false);
  }
  if (call.signal.aborted) {
    if (slot.ending && slot.inflight === 0) void closeSlot(spec, state, slot, 2_000);
    else scheduleIdle(spec, state, slot);
    throw new JudgeCallError('aborted', '判断已放弃', false);
  }

  slot.inflight++;
  slot.judgements++;
  let sessionId: string | undefined;
  let unsubUpdate: (() => void) | undefined;

  try {
    // Always run session/new in the isolated tool-less scratch dir (never user repo cwd).
    const session = await slot.client.request<AcpSessionNewResult>('session/new', {
      cwd: slot.scratchDir,
      mcpServers: [],
    }, rpcTimeoutMs);
    sessionId = session?.sessionId;
    if (!sessionId) throw new JudgeCallError('failed', `${spec.displayName} 未返回判断会话 ID`, false);

    if (call.signal.aborted) throw new JudgeCallError('aborted', '判断已放弃', false);

    const extracted = extractAcpModels(session, spec.vendor);
    let thoughtLevelId = extracted.configOptionIds.thoughtLevel;
    let supportedEfforts = extracted.supportedEfforts ?? [];

    if (call.model) {
      if (extracted.configOptionIds.model) {
        const res = await slot.client.request<AcpSetConfigOptionResult>('session/set_config_option', {
          sessionId,
          configId: extracted.configOptionIds.model,
          value: call.model,
        }, rpcTimeoutMs);
        if (res?.configOptions) {
          const refreshed = extractAcpModels({ configOptions: res.configOptions }, spec.vendor);
          thoughtLevelId = refreshed.configOptionIds.thoughtLevel ?? thoughtLevelId;
          supportedEfforts = refreshed.supportedEfforts ?? [];
        }
      } else {
        await slot.client.request('session/set_model', {
          sessionId,
          modelId: call.model,
        }, rpcTimeoutMs);
      }
    }

    if (
      call.effort
      && thoughtLevelId
      && (supportedEfforts.length === 0 || supportedEfforts.includes(call.effort))
    ) {
      await slot.client.request('session/set_config_option', {
        sessionId,
        configId: thoughtLevelId,
        value: call.effort,
      }, rpcTimeoutMs).catch(() => undefined);
    }

    if (call.signal.aborted) throw new JudgeCallError('aborted', '判断已放弃', false);

    const chunks: string[] = [];
    unsubUpdate = slot.client.onSessionUpdate((params: AcpSessionUpdateParams) => {
      if (params.sessionId && params.sessionId !== sessionId) return;
      const update = params.update;
      if (!update || update.sessionUpdate !== 'agent_message_chunk') return;
      const delta = extractText(update.content);
      if (delta) chunks.push(delta);
    });

    const onAbort = () => {
      if (sessionId && !slot.client.exited) {
        slot.client.notify('session/cancel', { sessionId });
      }
    };
    call.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const promptText = `${call.system}\n\n${call.input}`;
      const result = await slot.client.request<AcpPromptResult>('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: promptText }],
      }, rpcTimeoutMs);

      if (call.signal.aborted) throw new JudgeCallError('aborted', '判断已放弃', false);

      const u = result?.usage;
      return {
        text: chunks.join('').trim(),
        ...(u ? {
          usage: {
            input: u.inputTokens,
            cached: u.cachedReadTokens,
            output: u.outputTokens,
            reasoning: u.thoughtTokens,
          },
        } : {}),
        cold,
      };
    } finally {
      call.signal.removeEventListener('abort', onAbort);
    }
  } catch (error) {
    if (error instanceof JudgeCallError) throw error;
    if (state.shutdownEpoch !== epoch) throw new JudgeCallError('closed', 'Bot 正在关闭', false);
    if (call.signal.aborted) throw new JudgeCallError('aborted', '判断已放弃', false);
    const diag = sanitizeAcpError(error, slot.client.recentStderr());
    if (/timed?\s*out/i.test(diag)) {
      slot.ending = 'stuck';
      if (state.current === slot) state.current = null;
      void closeSlot(spec, state, slot, 1_000);
    }
    throw classifyAcpJudgeError(error, spec, slot.client.recentStderr());
  } finally {
    unsubUpdate?.();
    if (sessionId && !slot.client.exited) {
      try {
        if (slot.client.agentCapabilities.sessionCapabilities?.delete) {
          await slot.client.request('session/delete', { sessionId }, 3_000);
        } else if (slot.client.agentCapabilities.sessionCapabilities?.close) {
          await slot.client.request('session/close', { sessionId }, 3_000);
        }
      } catch { /* best-effort cleanup */ }
    }
    slot.inflight--;
    if (slot.ending && slot.inflight === 0) {
      void closeSlot(spec, state, slot, 2_000);
    } else if (!slot.ending) {
      scheduleIdle(spec, state, slot);
    }
  }
}

/**
 * Concurrency-safe shutdown of ALL ACP judge processes across all providers:
 * terminates and awaits both initializing (`starting` / `creating`) clients and
 * every active, idle, stuck, or draining-retired slot, removing all isolated scratch dirs.
 */
export async function closeAllAcpJudgeProcesses(): Promise<void> {
  const closing: Promise<unknown>[] = [];
  for (const [id, state] of providerStates.entries()) {
    state.shutdownEpoch++;
    state.current = null;
    state.backoffStep = 0;
    state.backoffUntil = 0;

    if (state.creating) {
      closing.push(state.creating.catch(() => undefined));
      state.creating = null;
    }

    for (const pending of [...state.starting]) {
      if (pending.client) {
        closing.push(pending.client.close(2_000).catch(() => undefined));
      }
      closing.push(pending.settled);
    }

    const fakeSpec = { id } as AcpProviderSpec;
    for (const slot of [...state.slots]) {
      clearTimeout(slot.idleTimer);
      slot.ending = 'retired';
      closing.push(closeSlot(fakeSpec, state, slot, 2_000));
    }
  }
  await Promise.allSettled(closing);
}
