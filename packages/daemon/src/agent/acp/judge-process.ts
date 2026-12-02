import { log } from '../../core/logger';
import { errorKindFromText } from '../error-kind';
import { JudgeCallError, type JudgeCall, type JudgeCallOutput } from '../types';
import { AcpClient, denyAllPermissionOutcome } from './client';
import { fileFingerprint, resolveAcpBinary } from './locate';
import { extractAcpModels, sanitizeAcpError } from './models';
import type { AcpPromptResult, AcpProviderSpec, AcpSessionNewResult, AcpSessionUpdateParams } from './types';

const JUDGE_RPC_STUCK_MS = 20_000;
const JUDGE_IDLE_MS = 10 * 60_000;
const JUDGE_RECYCLE_AFTER = 100;
const JUDGE_BACKOFF_MS: readonly number[] = [5_000, 15_000, 60_000];

interface AcpJudgeSlot {
  client: AcpClient;
  bin: string;
  fingerprint: string | null;
  inflight: number;
  judgements: number;
  ending?: 'idle' | 'retired' | 'stuck';
  idleTimer?: NodeJS.Timeout;
}

interface ProviderJudgeState {
  current: AcpJudgeSlot | null;
  creating: Promise<AcpJudgeSlot> | null;
  backoffStep: number;
  backoffUntil: number;
}

const providerStates = new Map<string, ProviderJudgeState>();

function stateFor(id: string): ProviderJudgeState {
  let state = providerStates.get(id);
  if (!state) {
    state = { current: null, creating: null, backoffStep: 0, backoffUntil: 0 };
    providerStates.set(id, state);
  }
  return state;
}

function classifyAcpJudgeError(message: string): JudgeCallError {
  const kind = errorKindFromText(message);
  if (kind) return new JudgeCallError(kind, message, false);
  if (/model.*(not found|unknown|unsupported|invalid)/i.test(message)) {
    return new JudgeCallError('model', message, false);
  }
  return new JudgeCallError('failed', message, false);
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  const obj = content as Record<string, unknown>;
  if (typeof obj.text === 'string') return obj.text;
  if (obj.content) return extractText(obj.content);
  return '';
}

function scheduleIdle(spec: AcpProviderSpec, state: ProviderJudgeState, slot: AcpJudgeSlot): void {
  clearTimeout(slot.idleTimer);
  if (slot.inflight > 0 || slot.ending) return;
  slot.idleTimer = setTimeout(() => {
    if (slot.inflight > 0 || slot.ending) return;
    slot.ending = 'idle';
    if (state.current === slot) state.current = null;
    void slot.client.close().catch(err => log.fail('judge', err, { phase: 'acp-judge-idle-close', backend: spec.id }));
  }, JUDGE_IDLE_MS);
  slot.idleTimer.unref?.();
}

async function acquireSlot(
  spec: AcpProviderSpec,
  cwd: string,
  resolveBin: () => string | null,
): Promise<{ slot: AcpJudgeSlot; cold: boolean }> {
  const state = stateFor(spec.id);
  const bin = resolveBin();
  if (!bin) throw new JudgeCallError('unavailable', `${spec.displayName} 尚未安装或找不到可执行文件`, false);
  const fp = fileFingerprint(bin);

  if (state.current && !state.current.ending && !state.current.client.exited) {
    if (state.current.bin === bin && state.current.fingerprint === fp && state.current.judgements < JUDGE_RECYCLE_AFTER) {
      clearTimeout(state.current.idleTimer);
      return { slot: state.current, cold: false };
    }
    const old = state.current;
    state.current = null;
    old.ending = 'retired';
    clearTimeout(old.idleTimer);
    if (old.inflight === 0) void old.client.close().catch(() => undefined);
  }

  if (Date.now() < state.backoffUntil) {
    throw new JudgeCallError('failed', `${spec.displayName} 判断进程刚出错，稍后重试`, false);
  }

  if (!state.creating) {
    state.creating = (async () => {
      // Judge process NEVER passes fullAccessArgs and ALWAYS rejects permission requests.
      const client = new AcpClient({
        bin,
        args: spec.acpArgs,
        cwd,
        providerName: `${spec.displayName} Judge`,
        env: spec.extraEnv ? { ...spec.extraEnv } : undefined,
        quietOutput: true,
        initializeTimeoutMs: JUDGE_RPC_STUCK_MS,
        onPermissionRequest: denyAllPermissionOutcome,
      });
      try {
        await client.connect();
        state.backoffStep = 0;
        state.backoffUntil = 0;
        const slot: AcpJudgeSlot = { client, bin, fingerprint: fp, inflight: 0, judgements: 0 };
        client.onExit(() => {
          clearTimeout(slot.idleTimer);
          if (state.current === slot) state.current = null;
        });
        state.current = slot;
        return slot;
      } catch (error) {
        await client.close(1_000).catch(() => undefined);
        const ms = JUDGE_BACKOFF_MS[Math.min(state.backoffStep, JUDGE_BACKOFF_MS.length - 1)] ?? 5_000;
        state.backoffStep++;
        state.backoffUntil = Date.now() + ms;
        const msg = sanitizeAcpError(error, client.recentStderr());
        throw classifyAcpJudgeError(msg);
      } finally {
        state.creating = null;
      }
    })();
  }
  const slot = await state.creating;
  return { slot, cold: true };
}

/**
 * Run a single stateless, tool-less smart-mode judgement over ACP.
 * Every call creates a fresh empty session in `call.cwd`, rejects any tool permission requests,
 * parses the streamed text output, and closes/deletes the ephemeral session immediately after.
 */
export async function runAcpJudge(
  spec: AcpProviderSpec,
  call: JudgeCall,
  resolveBin: () => string | null = () => resolveAcpBinary(spec).executable,
): Promise<JudgeCallOutput> {
  if (call.signal.aborted) throw new JudgeCallError('aborted', '判断已放弃', false);
  const state = stateFor(spec.id);
  const { slot, cold } = await acquireSlot(spec, call.cwd, resolveBin);
  if (call.signal.aborted) {
    scheduleIdle(spec, state, slot);
    throw new JudgeCallError('aborted', '判断已放弃', false);
  }

  slot.inflight++;
  slot.judgements++;
  let sessionId: string | undefined;
  let unsubUpdate: (() => void) | undefined;

  try {
    const session = await slot.client.request<AcpSessionNewResult>('session/new', {
      cwd: call.cwd,
      mcpServers: [],
    }, JUDGE_RPC_STUCK_MS);
    sessionId = session?.sessionId;
    if (!sessionId) throw new JudgeCallError('failed', `${spec.displayName} 未返回判断会话 ID`, false);

    if (call.signal.aborted) throw new JudgeCallError('aborted', '判断已放弃', false);

    const extracted = extractAcpModels(session, spec.vendor);
    if (call.model) {
      if (extracted.configOptionIds.model) {
        await slot.client.request('session/set_config_option', {
          sessionId,
          configId: extracted.configOptionIds.model,
          value: call.model,
        }, JUDGE_RPC_STUCK_MS);
      } else {
        await slot.client.request('session/set_model', {
          sessionId,
          modelId: call.model,
        }, JUDGE_RPC_STUCK_MS);
      }
    }
    if (call.effort && extracted.configOptionIds.thoughtLevel) {
      await slot.client.request('session/set_config_option', {
        sessionId,
        configId: extracted.configOptionIds.thoughtLevel,
        value: call.effort,
      }, JUDGE_RPC_STUCK_MS).catch(() => undefined);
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
      }, JUDGE_RPC_STUCK_MS);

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
    if (call.signal.aborted) throw new JudgeCallError('aborted', '判断已放弃', false);
    const msg = sanitizeAcpError(error, slot.client.recentStderr());
    if (/timed out/i.test(msg)) {
      slot.ending = 'stuck';
      if (state.current === slot) state.current = null;
      void slot.client.close(1_000).catch(() => undefined);
    }
    throw classifyAcpJudgeError(msg);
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
      void slot.client.close(2_000).catch(() => undefined);
    } else {
      scheduleIdle(spec, state, slot);
    }
  }
}

/** Close all resident ACP judge processes on daemon shutdown. */
export async function closeAllAcpJudgeProcesses(): Promise<void> {
  const closing: Promise<void>[] = [];
  for (const state of providerStates.values()) {
    const slot = state.current;
    state.current = null;
    if (slot) {
      clearTimeout(slot.idleTimer);
      slot.ending = 'retired';
      closing.push(slot.client.close(2_000).catch(() => undefined));
    }
  }
  await Promise.allSettled(closing);
}
