import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FULL_ACCESS_WARNING, editSchema } from '@vonvon/protocol';
import { AcpAgentBackend } from '../src/agent/acp/backend';
import { closeAllAcpJudgeProcesses, runAcpJudge } from '../src/agent/acp/judge-process';
import { ANTIGRAVITY_ACP_SPEC, DSH_ACP_SPEC } from '../src/agent/acp/presets';
import type { AcpProviderSpec } from '../src/agent/acp/types';
import { JudgeCallError, type AgentBackend, type ModelInfo } from '../src/agent/types';
import { createHostSettings } from '../src/admin/host-settings';
import { createAppPreferencesWriter } from '../src/admin/ops';
import { createSettingsOwner } from '../src/admin/settings';
import { parseSettingsEdit } from '../src/admin/settings-parse';
import type { AgentSettingsView, HostSettingsView, ProjectSettingsView } from '../src/admin/settings-types';
import { paths } from '../src/config/paths';
import { getSessionTitleConfig, summarizeSessionTitles, type AppConfig } from '../src/config/schema';
import { loadConfig, saveConfig } from '../src/config/store';
import { writeJudgeModels } from '../src/judge/global-models';
import { snapshotDefaultJudge } from '../src/project/initial-settings';
import { freezeGroupJudgeReferences } from '../src/project/judge-snapshots';
import { addProject, getProjectByName } from '../src/project/registry';

const execFileAsync = promisify(execFile);

vi.mock('../src/config/paths', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const appDir = mkdtempSync(join(tmpdir(), 'acp-judge-perms-'));
  return {
    botDir: (id: string) => join(appDir, 'bots', id),
    botPaths: (id: string) => ({ dir: join(appDir, 'bots', id) }),
    paths: {
      appDir,
      configFile: join(appDir, 'config.json'),
      projectsFile: join(appDir, 'projects.json'),
      sessionsFile: join(appDir, 'sessions.json'),
      commentInstructionsFile: join(appDir, 'instructions.md'),
      commentsRootDir: join(appDir, 'comments'),
    },
  };
});

async function writeMockAcpBinary(dir: string, name: string, scriptBody: string): Promise<string> {
  const binPath = join(dir, name);
  const full = `#!${process.execPath}\n${scriptBody}`;
  await writeFile(binPath, full, { encoding: 'utf8', mode: 0o755 });
  await chmod(binPath, 0o755);
  return binPath;
}

const STANDARD_JUDGE_MOCK = `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const traceFile = process.env.MOCK_TRACE_FILE;
const record = (entry) => {
  if (!traceFile) return;
  fs.appendFileSync(traceFile, JSON.stringify(entry) + '\\n');
};

record({
  event: 'spawn',
  pid: process.pid,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE ?? null,
  },
  hooksExists: fs.existsSync(path.join(process.cwd(), '.agents', 'hooks.json')),
  hooksContent: fs.existsSync(path.join(process.cwd(), '.agents', 'hooks.json'))
    ? fs.readFileSync(path.join(process.cwd(), '.agents', 'hooks.json'), 'utf8')
    : null,
});

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let permWaiter = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (permWaiter) {
      const resolve = permWaiter;
      permWaiter = null;
      resolve(msg);
    }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    if (process.env.MOCK_HANG_INITIALIZE === '1') {
      record({ event: 'initialize_hanging', pid: process.pid, cwd: process.cwd() });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-acp', version: '1.0.0' },
        agentCapabilities: { sessionCapabilities: { delete: true } },
      },
    });
    return;
  }
  if (method === 'session/new') {
    record({ event: 'session_new', cwd: params?.cwd });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: 'sess-1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'model-a',
            options: [
              { value: 'model-a', name: 'Model A' },
              { value: 'model-b', name: 'Model B' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (method === 'session/set_config_option') {
    record({ event: 'set_config', configId: params?.configId, value: params?.value });
    if (params?.configId === 'model' && params?.value === 'model-b') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'model-b',
              options: [
                { value: 'model-a', name: 'Model A' },
                { value: 'model-b', name: 'Model B' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              currentValue: 'medium',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      });
      return;
    }
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    if (process.env.MOCK_FAIL_WITH_LEAK === '1') {
      process.stderr.write('FATAL /Users/secret/private/token=sk-leak-12345\\n');
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'boom /Users/secret/private/token=sk-leak-12345' },
      });
      return;
    }
    if (process.env.MOCK_HOLD_PROMPT_FILE && !fs.existsSync(process.env.MOCK_HOLD_PROMPT_FILE)) {
      record({ event: 'prompt_holding', pid: process.pid, cwd: process.cwd() });
      const check = setInterval(() => {
        if (fs.existsSync(process.env.MOCK_HOLD_PROMPT_FILE)) {
          clearInterval(check);
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"decision":"main","reason":"released"}' } } },
          });
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        }
      }, 20);
      return;
    }
    if (process.env.MOCK_REQUEST_PERMISSION === '1') {
      permWaiter = (permResp) => {
        record({ event: 'permission_response', result: permResp.result });
        const replyText = process.env.MOCK_TITLE_MODE === '1'
          ? '短会话标题'
          : '{"decision":"main","reason":"denied-tools"}';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } } },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 5 } } });
      };
      send({
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: params?.sessionId,
          toolCall: { toolCallId: 't1', title: 'read_file', kind: 'read' },
          options: [
            { optionId: 'allow_once', kind: 'allow_once' },
            { optionId: 'reject_once', kind: 'reject_once' },
          ],
        },
      });
      return;
    }
    const replyText = process.env.MOCK_TITLE_MODE === '1'
      ? '重构模型选择器'
      : '{"decision":"skip","reason":"ok"}';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } } },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (method === 'session/delete') {
    record({ event: 'session_delete', sessionId: params?.sessionId });
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  send({ jsonrpc: '2.0', id, result: {} });
});
`;

let scratchRoot: string;

beforeEach(async () => {
  scratchRoot = await mkdtemp(join(tmpdir(), 'acp-judge-test-'));
});

afterEach(async () => {
  await closeAllAcpJudgeProcesses();
  await rm(scratchRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await closeAllAcpJudgeProcesses();
  await rm(paths.appDir, { recursive: true, force: true });
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readTrace(file: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(file, 'utf8');
  return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

describe('ACP provider-side verifiable tool-less Judge & Title isolation', () => {
  it('enforces Antigravity PreToolUse deny-all hook + --include-default-customizations=false, applies dynamic thought_level, denies permission requests, sanitizes errors, and cleans scratch dir on close', async () => {
    const traceFile = join(scratchRoot, 'agy-trace.jsonl');
    const userRepoDir = join(scratchRoot, 'user-repo');
    await mkdir(userRepoDir, { recursive: true });
    const mockBin = await writeMockAcpBinary(scratchRoot, 'mock-agy', STANDARD_JUDGE_MOCK);

    const spec: AcpProviderSpec = {
      ...ANTIGRAVITY_ACP_SPEC,
      id: 'antigravity-acp-test-1',
      extraEnv: {
        MOCK_TRACE_FILE: traceFile,
        MOCK_REQUEST_PERMISSION: '1',
      },
    };

    const out = await runAcpJudge(
      spec,
      {
        cwd: userRepoDir,
        model: 'model-b',
        effort: 'low',
        system: 'judge system',
        input: 'hello',
        signal: new AbortController().signal,
      },
      () => mockBin,
    );

    expect(out.text).toBe('{"decision":"main","reason":"denied-tools"}');
    expect(out.cold).toBe(true);
    expect(out.usage).toEqual({ input: 12, cached: undefined, output: 5, reasoning: undefined });

    const events = await readTrace(traceFile);
    const spawn = events.find(e => e.event === 'spawn')!;
    const argv = spawn.argv as string[];
    expect(argv).toContain('acp');
    expect(argv).toContain('--include-default-customizations=false');
    expect(argv).not.toContain('--dangerously-skip-permissions');

    // Runs in an isolated scratch cwd (never userRepoDir) with a real executable PreToolUse deny hook
    const isolatedCwd = spawn.cwd as string;
    expect(isolatedCwd).not.toBe(userRepoDir);
    expect(spawn.hooksExists).toBe(true);
    const hooksJson = JSON.parse(spawn.hooksContent as string) as {
      hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }> };
    };
    expect(hooksJson.hooks.PreToolUse[0]?.matcher).toBe('*');
    const hookCommand = hooksJson.hooks.PreToolUse[0]?.hooks[0]?.command ?? '';
    expect(hookCommand).toContain('deny-tool.mjs');

    // Execute the generated PreToolUse deny script right now (while slot is open) and verify JSON deny output
    const denyScript = join(isolatedCwd, '.agents', 'deny-tool.mjs');
    const { stdout: hookStdout } = await execFileAsync(process.execPath, [denyScript]);
    expect(JSON.parse(hookStdout.trim())).toEqual({
      decision: 'deny',
      reason: 'Tools are disabled in judge mode.',
    });

    // session/new used isolatedCwd, dynamic thought_level was set after model switch, and permission request was cancelled
    expect(events.find(e => e.event === 'session_new')?.cwd).toBe(isolatedCwd);
    expect(events.filter(e => e.event === 'set_config')).toEqual([
      { event: 'set_config', configId: 'model', value: 'model-b' },
      { event: 'set_config', configId: 'thought_level', value: 'low' },
    ]);
    expect(events.find(e => e.event === 'permission_response')?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject_once' },
    });

    // Closing removes the isolated scratch dir and terminates the child
    await closeAllAcpJudgeProcesses();
    expect(existsSync(isolatedCwd)).toBe(false);
    expect(isProcessAlive(spawn.pid as number)).toBe(false);
  });

  it('keeps DeepSeek Harness fail-closed for Judge & Title (no unverifiable zero-tool isolation) and sanitizes Antigravity judge errors', async () => {
    const userRepoDir = join(scratchRoot, 'user-repo');
    await mkdir(userRepoDir, { recursive: true });
    const mockBin = await writeMockAcpBinary(scratchRoot, 'mock-agy-leak', STANDARD_JUDGE_MOCK);

    // DeepSeek Harness intentionally has no `toollessPolicy` and must fail closed without spawning.
    expect(DSH_ACP_SPEC.toollessPolicy).toBeUndefined();
    const chatOnlyBackend = new AcpAgentBackend(DSH_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, source: 'explicit', candidates: [mockBin] }),
    });
    expect(chatOnlyBackend.judge).toBeUndefined();
    expect(chatOnlyBackend.generateSessionTitle).toBeUndefined();
    const resolveCalled = vi.fn(() => mockBin);
    await expect(runAcpJudge(
      DSH_ACP_SPEC,
      {
        cwd: userRepoDir,
        model: 'deepseek/deepseek-reasoner',
        system: 'judge system',
        input: 'hello',
        signal: new AbortController().signal,
      },
      resolveCalled,
    )).rejects.toMatchObject({ kind: 'unavailable', message: 'DeepSeek Harness 暂不支持可验证的无工具隔离模式' });
    expect(resolveCalled).not.toHaveBeenCalled();

    // Raw stderr / host path must NEVER leak into JudgeCallError.message
    const leakSpec: AcpProviderSpec = {
      ...ANTIGRAVITY_ACP_SPEC,
      id: 'antigravity-acp-test-leak',
      extraEnv: { MOCK_FAIL_WITH_LEAK: '1' },
    };
    let caught: unknown;
    try {
      await runAcpJudge(
        leakSpec,
        {
          cwd: userRepoDir,
          model: 'model-a',
          system: 'judge system',
          input: 'hello',
          signal: new AbortController().signal,
        },
        () => mockBin,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(JudgeCallError);
    expect((caught as JudgeCallError).message).not.toContain('sk-leak-12345');
    expect((caught as JudgeCallError).message).not.toContain('/Users/secret');
  });

  it('fails closed when an ACP provider spec has no verified toollessPolicy and wires generateSessionTitle when present', async () => {
    const mockBin = await writeMockAcpBinary(scratchRoot, 'mock-title', STANDARD_JUDGE_MOCK);
    const unsafeSpec: AcpProviderSpec = {
      ...ANTIGRAVITY_ACP_SPEC,
      id: 'unsafe-acp-test',
      toollessPolicy: undefined,
    };
    const unsafeBackend = new AcpAgentBackend(unsafeSpec, {
      resolveBinary: () => ({ executable: mockBin, source: 'explicit', candidates: [mockBin] }),
    });
    expect(unsafeBackend.judge).toBeUndefined();
    expect(unsafeBackend.generateSessionTitle).toBeUndefined();
    await expect(runAcpJudge(
      unsafeSpec,
      {
        cwd: scratchRoot,
        model: 'model-a',
        system: 'sys',
        input: 'hi',
        signal: new AbortController().signal,
      },
      () => mockBin,
    )).rejects.toThrow('暂不支持可验证的无工具隔离模式');

    const titleSpec: AcpProviderSpec = {
      ...ANTIGRAVITY_ACP_SPEC,
      id: 'antigravity-acp-title-test',
      extraEnv: { MOCK_TITLE_MODE: '1' },
    };
    const safeBackend = new AcpAgentBackend(titleSpec, {
      resolveBinary: () => ({ executable: mockBin, source: 'explicit', candidates: [mockBin] }),
    });
    expect(safeBackend.judge).toBeDefined();
    expect(safeBackend.generateSessionTitle).toBeDefined();
    const title = await safeBackend.generateSessionTitle!({
      cwd: scratchRoot,
      prompt: '请帮我重构模型选择器',
      model: 'model-a',
      effort: 'low',
    });
    expect(title).toBe('重构模型选择器');
  });

  it('closeAllAcpJudgeProcesses cleanly kills and cleans up an in-flight initializing launch', async () => {
    const traceFile = join(scratchRoot, 'hang-init-trace.jsonl');
    const mockBin = await writeMockAcpBinary(scratchRoot, 'mock-hang-init', STANDARD_JUDGE_MOCK);
    const spec: AcpProviderSpec = {
      ...ANTIGRAVITY_ACP_SPEC,
      id: 'antigravity-acp-hang-init',
      extraEnv: { MOCK_TRACE_FILE: traceFile, MOCK_HANG_INITIALIZE: '1' },
    };

    const callPromise = runAcpJudge(
      spec,
      {
        cwd: scratchRoot,
        model: 'model-a',
        system: 'sys',
        input: 'hi',
        signal: new AbortController().signal,
      },
      () => mockBin,
      { initializeTimeoutMs: 15_000 },
    );
    callPromise.catch(() => undefined);

    // Wait until the child is actively hanging inside initialize
    let initEvent: Record<string, unknown> | undefined;
    for (let i = 0; i < 100; i++) {
      if (existsSync(traceFile)) {
        const events = await readTrace(traceFile);
        initEvent = events.find(e => e.event === 'initialize_hanging');
        if (initEvent) break;
      }
      await new Promise(r => setTimeout(r, 25));
    }
    expect(initEvent).toBeDefined();

    await closeAllAcpJudgeProcesses();

    await expect(callPromise).rejects.toMatchObject({ kind: 'closed' });
    expect(existsSync(initEvent!.cwd as string)).toBe(false);
    expect(isProcessAlive(initEvent!.pid as number)).toBe(false);
  });

  it('closeAllAcpJudgeProcesses cleanly kills and cleans up both a draining retired slot and a newly created slot', async () => {
    const traceFile = join(scratchRoot, 'retire-race-trace.jsonl');
    const holdFile = join(scratchRoot, 'release-prompt');
    const mockBin = await writeMockAcpBinary(scratchRoot, 'mock-retire-race', STANDARD_JUDGE_MOCK);
    const spec: AcpProviderSpec = {
      ...ANTIGRAVITY_ACP_SPEC,
      id: 'antigravity-acp-retire-race',
      extraEnv: {
        MOCK_TRACE_FILE: traceFile,
        MOCK_HOLD_PROMPT_FILE: holdFile,
      },
    };

    // Call 1 starts on slot #1 and holds mid-prompt (`inflight = 1`, `judgements = 1`).
    const call1 = runAcpJudge(
      spec,
      {
        cwd: scratchRoot,
        model: 'model-a',
        system: 'sys',
        input: 'first',
        signal: new AbortController().signal,
      },
      () => mockBin,
      { recycleAfter: 1 },
    );
    call1.catch(() => undefined);

    for (let i = 0; i < 100; i++) {
      if (existsSync(traceFile)) {
        const events = await readTrace(traceFile);
        if (events.some(e => e.event === 'prompt_holding')) break;
      }
      await new Promise(r => setTimeout(r, 25));
    }

    // Call 2 sees `judgements >= recycleAfter (1)`, retires slot #1 (still draining!), and spawns slot #2.
    const call2 = runAcpJudge(
      spec,
      {
        cwd: scratchRoot,
        model: 'model-a',
        system: 'sys',
        input: 'second',
        signal: new AbortController().signal,
      },
      () => mockBin,
      { recycleAfter: 1 },
    );
    call2.catch(() => undefined);

    let holdEvents: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 100; i++) {
      const events = await readTrace(traceFile);
      holdEvents = events.filter(e => e.event === 'prompt_holding');
      if (holdEvents.length >= 2) break;
      await new Promise(r => setTimeout(r, 25));
    }
    expect(holdEvents.length).toBe(2);
    expect(holdEvents[0]!.pid).not.toBe(holdEvents[1]!.pid);
    expect(holdEvents[0]!.cwd).not.toBe(holdEvents[1]!.cwd);

    // Shutdown while BOTH retired slot #1 and active slot #2 are in-flight
    await closeAllAcpJudgeProcesses();

    await expect(call1).rejects.toMatchObject({ kind: 'closed' });
    await expect(call2).rejects.toMatchObject({ kind: 'closed' });
    for (const ev of holdEvents) {
      expect(existsSync(ev.cwd as string)).toBe(false);
      expect(isProcessAlive(ev.pid as number)).toBe(false);
    }
  });
});

describe('Atomic ACP permission upgrade, Bot ACP titles, and Host default ACP judge', () => {
  const botId = 'cli_acp_slice2';
  const agentScope = { kind: 'agent' as const, botId };
  const model = (id: string, supportedEfforts: string[]): ModelInfo => ({
    id,
    displayName: id,
    description: '',
    supportedEfforts,
    defaultEffort: supportedEfforts[0] ?? 'medium',
    isDefault: false,
    hidden: false,
  });

  let cfg: AppConfig;
  let backends: Record<string, AgentBackend>;

  const fakeBackend = (id: string, displayName: string, supportedModes: readonly ('qa' | 'write' | 'full')[], models: ModelInfo[]): AgentBackend => ({
    id,
    displayName,
    supportedModes,
    doctor: async () => ({ ok: true }),
    listModels: async () => models,
    peekModels: () => models,
    loginStatus: async () => ({ state: 'signedIn', message: '' }),
  } as unknown as AgentBackend);

  const makeOwner = () => createSettingsOwner({
    cfg,
    writePreferences: createAppPreferencesWriter({ cfg }),
    backendFor: id => backends[id] ?? backends['codex-appserver']!,
    evictLiveSessionsForChat: async () => undefined,
    getSecret: async () => undefined,
  });

  beforeEach(async () => {
    await rm(paths.appDir, { recursive: true, force: true });
    await mkdir(paths.appDir, { recursive: true });
    cfg = {
      accounts: { app: { id: botId, tenant: 'feishu', secret: { source: 'exec', id: 's' } } },
      preferences: {},
    } as unknown as AppConfig;
    await saveConfig(cfg);
    backends = {
      'codex-appserver': fakeBackend('codex-appserver', 'Codex', ['qa', 'write', 'full'], [model('gpt-6-luna', ['low', 'medium'])]),
      'claude-agent': fakeBackend('claude-agent', 'Claude', ['qa', 'write', 'full'], [model('haiku', ['low', 'high'])]),
      'antigravity-acp': fakeBackend('antigravity-acp', 'Antigravity', ['qa', 'write', 'full'], [model('gemini-4-neon', ['low', 'medium', 'high'])]),
      'dsh-acp': fakeBackend('dsh-acp', 'DeepSeek Harness', ['qa', 'write', 'full'], [model('deepseek/deepseek-reasoner', ['low', 'medium', 'high'])]),
    };
  });

  it.each([
    ['qa', 'antigravity-acp', 'gemini-4-neon'],
    ['write', 'antigravity-acp', 'gemini-4-neon'],
    ['qa', 'dsh-acp', 'deepseek/deepseek-reasoner'],
    ['write', 'dsh-acp', 'deepseek/deepseek-reasoner'],
  ] as const)(
    'preserves %s permission without requiring confirmFullAccess when switching to multi-tier %s',
    async (initialMode, targetBackend, targetModel) => {
      const groupName = `grp-keep-${initialMode}-${targetBackend}`;
      await addProject({
        name: groupName,
        chatId: `oc_keep_${initialMode}_${targetBackend.replace('-', '_')}`,
        cwd: scratchRoot,
        backend: 'codex-appserver',
        mode: initialMode,
        network: initialMode !== 'qa',
        createdAt: 1,
        blank: false,
      });

      const scope = { kind: 'project' as const, botId, projectName: groupName };
      const o = makeOwner();
      const view = await o.read(scope) as ProjectSettingsView;
      const res = await o.save({
        scope,
        section: 'modelAccess',
        revision: view.sections.modelAccess!.revision,
        patch: {
          backend: targetBackend,
          models: [targetModel],
          efforts: ['low'],
          defaultModel: targetModel,
          defaultEffort: 'low',
        },
      });
      expect(res.kind).toBe('saved');
      const afterSaved = await getProjectByName(groupName);
      expect(afterSaved?.backend).toBe(targetBackend);
      expect(afterSaved?.mode).toBe(initialMode);
      expect(afterSaved?.custom).toBeUndefined();
    },
  );

  it.each([
    ['qa', 'antigravity-acp', 'gemini-4-neon'],
    ['write', 'antigravity-acp', 'gemini-4-neon'],
    ['qa', 'dsh-acp', 'deepseek/deepseek-reasoner'],
    ['write', 'dsh-acp', 'deepseek/deepseek-reasoner'],
  ] as const)(
    'still requires confirmFullAccess when switching a %s group to a full-only backend (%s)',
    async (initialMode, targetBackend, targetModel) => {
      backends[targetBackend] = fakeBackend(
        targetBackend,
        targetBackend === 'antigravity-acp' ? 'Antigravity' : 'DeepSeek Harness',
        ['full'],
        [model(targetModel, ['low', 'medium', 'high'])],
      );
      const groupName = `grp-${initialMode}-${targetBackend}`;
      await addProject({
        name: groupName,
        chatId: `oc_${initialMode}_${targetBackend.replace('-', '_')}`,
        cwd: scratchRoot,
        backend: 'codex-appserver',
        mode: initialMode,
        network: initialMode !== 'qa',
        createdAt: 1,
        blank: false,
      });

      const scope = { kind: 'project' as const, botId, projectName: groupName };
      const o = makeOwner();
      const view = await o.read(scope) as ProjectSettingsView;

      // 1. Without confirmFullAccess: rejected fail-closed; neither backend nor mode mutates.
      const unconfirmedEdit = {
        scope,
        section: 'modelAccess' as const,
        revision: view.sections.modelAccess!.revision,
        patch: {
          backend: targetBackend,
          models: [targetModel],
          efforts: ['low'],
          defaultModel: targetModel,
          defaultEffort: 'low',
        },
      };
      expect(editSchema.safeParse(unconfirmedEdit).success).toBe(true);
      const parsedUnconfirmed = parseSettingsEdit(unconfirmedEdit);
      const refused = await o.save(parsedUnconfirmed as Parameters<typeof o.save>[0]);
      expect(refused.kind).toBe('rejected');
      if (refused.kind === 'rejected') {
        expect(refused.fields[0]?.message).toContain('仅支持「完全访问」权限档位');
      }
      const afterRefused = await getProjectByName(groupName);
      expect(afterRefused?.backend).toBe('codex-appserver');
      expect(afterRefused?.mode).toBe(initialMode);

      // 2. With confirmFullAccess: true: atomically updates backend + permission to full,
      //    never stores confirmFullAccess on modelAccess, and emits FULL_ACCESS_WARNING.
      const confirmedEdit = {
        ...unconfirmedEdit,
        patch: { ...unconfirmedEdit.patch, confirmFullAccess: true },
      };
      expect(editSchema.safeParse(confirmedEdit).success).toBe(true);
      const parsedConfirmed = parseSettingsEdit(confirmedEdit);
      const saved = await o.save(parsedConfirmed as Parameters<typeof o.save>[0]);
      expect(saved.kind).toBe('saved');
      if (saved.kind === 'saved') {
        expect(saved.warnings).toContain(FULL_ACCESS_WARNING);
      }
      const afterSaved = await getProjectByName(groupName);
      expect(afterSaved?.backend).toBe(targetBackend);
      expect(afterSaved?.mode).toBe('full');
      expect(afterSaved?.network).toBe(true);
      expect(afterSaved?.custom).toBeUndefined();
      expect(afterSaved?.modelAccess).not.toHaveProperty('confirmFullAccess');

      // 3. Real AcpAgentBackend.startThread succeeds immediately with persisted mode === 'full'
      const mockBin = await writeMockAcpBinary(scratchRoot, `mock-start-${targetBackend}`, STANDARD_JUDGE_MOCK);
      const realSpec = targetBackend === 'antigravity-acp' ? ANTIGRAVITY_ACP_SPEC : DSH_ACP_SPEC;
      const realBackend = new AcpAgentBackend(realSpec, {
        resolveBinary: () => ({ executable: mockBin, source: 'explicit', candidates: [mockBin] }),
      });
      const thread = await realBackend.startThread({
        cwd: scratchRoot,
        mode: afterSaved!.mode,
        model: 'model-a',
      });
      await thread.close();
    },
  );

  it('allows switching an already-full group to ACP without confirmFullAccess', async () => {
    await addProject({
      name: 'already-full',
      chatId: 'oc_already_full',
      cwd: scratchRoot,
      backend: 'codex-appserver',
      mode: 'full',
      network: true,
      createdAt: 1,
      blank: false,
    });
    const scope = { kind: 'project' as const, botId, projectName: 'already-full' };
    const o = makeOwner();
    const view = await o.read(scope) as ProjectSettingsView;
    const res = await o.save({
      scope,
      section: 'modelAccess',
      revision: view.sections.modelAccess!.revision,
      patch: {
        backend: 'antigravity-acp',
        models: ['gemini-4-neon'],
        efforts: ['low'],
        defaultModel: 'gemini-4-neon',
        defaultEffort: 'low',
      },
    });
    expect(res.kind).toBe('saved');
    if (res.kind === 'saved') {
      expect(res.warnings).toBeUndefined();
    }
    const after = await getProjectByName('already-full');
    expect(after?.backend).toBe('antigravity-acp');
    expect(after?.mode).toBe('full');
  });

  it('preserves enabled=true and label when saving an ACP Bot session title model', async () => {
    const o = makeOwner();
    const view = await o.read(agentScope) as AgentSettingsView;
    const saved = await o.save({
      scope: agentScope,
      section: 'titles',
      revision: view.sections.titles.revision,
      patch: {
        policy: {
          enabled: true,
          backend: 'antigravity-acp',
          model: 'gemini-4-neon',
          effort: 'low',
        },
      },
    });
    expect(saved.kind).toBe('saved');
    const reloaded = await loadConfig() as AppConfig;
    expect(getSessionTitleConfig(reloaded)).toEqual({
      enabled: true,
      backend: 'antigravity-acp',
      model: 'gemini-4-neon',
      effort: 'low',
    });
    expect(summarizeSessionTitles(reloaded)).toBe('Antigravity：AI 精炼 · gemini-4-neon · low');
    const afterView = await o.read(agentScope) as AgentSettingsView;
    expect(afterView.sections.titles.effective.policy).toEqual({
      enabled: true,
      backend: 'antigravity-acp',
      model: 'gemini-4-neon',
      effort: 'low',
    });

    // DeepSeek Harness (no verifiable zero-tool isolation) must be rejected as Bot title backend
    const rejectedTitle = await o.save({
      scope: agentScope,
      section: 'titles',
      revision: afterView.sections.titles.revision,
      patch: {
        policy: {
          enabled: true,
          backend: 'dsh-acp',
          model: 'deepseek/deepseek-reasoner',
          effort: 'low',
        },
      },
    });
    expect(rejectedTitle.kind).toBe('rejected');
  });

  it('validates host default ACP judge model requirement and supports snapshotDefaultJudge + freezeGroupJudgeReferences', async () => {
    const host = createHostSettings({
      appDir: paths.appDir,
      readJudgeModelsCatalog: async () => [model('gemini-4-neon', ['low', 'medium'])],
    });
    const initial = await host.read({ kind: 'host' }) as HostSettingsView;

    // Setting defaultProvider to antigravity-acp WITHOUT choosing a model in byProvider is rejected
    const missingModel = await host.save({
      scope: { kind: 'host' },
      section: 'judge',
      revision: initial.sections.judge!.revision,
      patch: { defaultProvider: 'antigravity-acp', byProvider: {} },
    });
    expect(missingModel.kind).toBe('rejected');
    if (missingModel.kind === 'rejected') {
      expect(missingModel.fields[0]?.message).toContain('请先为 Antigravity 选择决策模型后再设为默认');
    }

    // With a stored ACP judge profile, snapshotDefaultJudge & freezeGroupJudgeReferences work cleanly
    await writeJudgeModels({
      defaultProvider: 'antigravity-acp',
      byProvider: { 'antigravity-acp': { model: 'gemini-4-neon', effort: 'low' } },
    }, paths.appDir);
    const snap = await snapshotDefaultJudge({
      backendFor: id => backends[id] ?? backends['codex-appserver']!,
      readJudgeModels: async () => ({
        defaultProvider: 'antigravity-acp',
        byProvider: { 'antigravity-acp': { model: 'gemini-4-neon', effort: 'low' } },
      }),
    }, true);
    expect(snap).toEqual({ kind: 'llm', backend: 'antigravity-acp', model: 'gemini-4-neon', effort: 'low' });

    // Freezing legacy group reference `{ kind: 'provider', provider: 'antigravity-acp' }` with no profile uses readModels
    await addProject({
      name: 'legacy-acp-judge',
      chatId: 'oc_legacy_acp_judge',
      cwd: scratchRoot,
      backend: 'antigravity-acp',
      mode: 'full',
      network: true,
      judge: { kind: 'provider', provider: 'antigravity-acp' },
      createdAt: 1,
      blank: false,
    });
    await freezeGroupJudgeReferences(
      paths.appDir,
      { defaultProvider: 'codex-appserver', byProvider: {} },
      async () => [model('gemini-4-neon', ['low', 'medium'])],
    );
    const frozen = await getProjectByName('legacy-acp-judge');
    expect(frozen?.judge).toEqual({
      kind: 'llm',
      backend: 'antigravity-acp',
      model: 'gemini-4-neon',
      effort: 'low',
    });
  });
});
