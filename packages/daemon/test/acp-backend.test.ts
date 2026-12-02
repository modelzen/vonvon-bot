import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverProviderModels } from '../src/admin/model-catalog';
import { AcpAgentBackend, clearAcpBackendCaches } from '../src/agent/acp/backend';
import { ANTIGRAVITY_ACP_SPEC, OPENCODE_ACP_SPEC } from '../src/agent/acp/presets';
import { readProviderBin, readServiceCodexBin, saveProviderBins, saveServiceCodexBin } from '../src/service/codex-bin';
import { writeNodeExecutable } from './helpers/node-executable';

const MOCK_ACP_SERVER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const logFile = process.env.MOCK_ACP_LOG;
const record = (entry) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ argv: process.argv.slice(2), ...entry }) + '\n');
};
if (process.argv.includes('--version')) {
  console.log('mock-acp 1.5.22');
  process.exit(0);
}
if (process.argv.includes('models')) {
  console.log('openai/gpt-5\nanthropic/claude-sonnet-4-5\ndeepseek/deepseek-v4\n');
  process.exit(0);
}

let nextSession = 0;
let failOnce = process.env.MOCK_ACP_FAIL_ONCE === '1';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({ incoming: msg });
  if (msg.method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Mock ACP Server', version: '1.5.22' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { close: {}, delete: {}, list: {} },
        },
      },
    });
  }
  if (msg.method === 'session/new') {
    if (failOnce) {
      failOnce = false;
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error: still starting' } });
    }
    if (process.env.MOCK_ACP_AUTH_ERR === '1') {
      process.stderr.write('SENSITIVE_STDERR /Users/secret/token=sk-live-99999\n');
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Unauthorized: leaked-secret-token-xyz /Users/private/key.pem' } });
    }
    if (process.env.MOCK_ACP_RAW_ERR === '1') {
      process.stderr.write('FATAL /Users/secret/internal.sock bearer=tok_secret_abc\n');
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32099, message: 'Arbitrary backend crash at /Users/secret/private-repo with sk-raw-12345' } });
    }
    const sessionId = 'acp-sess-' + (++nextSession);
    const useEmpty = process.env.MOCK_ACP_EMPTY_MODELS === '1';
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId,
        configOptions: useEmpty ? [] : [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'Flagship' },
              { value: 'gemini-4-flash', name: 'Gemini 4 Flash', description: 'Fast' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra High' },
            ],
          },
        ],
      },
    });
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model' || msg.method === 'session/close' || msg.method === 'session/delete') {
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map(p => p.text || '').join('\n');
    // Ask client for permission first to verify allow_once (interactive) vs reject_once (judge).
    const permId = 'perm-' + sid;
    send({
      jsonrpc: '2.0',
      id: permId,
      method: 'session/request_permission',
      params: {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute' },
        options: [
          { optionId: 'opt-allow-once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'opt-allow-always', kind: 'allow_always', name: 'Allow always' },
          { optionId: 'opt-reject-once', kind: 'reject_once', name: 'Reject once' },
        ],
      },
    });
    // Wait for permission reply stored on next line? In mock, emit reply on permission response below.
    global.__pendingPrompt = { id: msg.id, sid, text };
    return;
  }
  if (msg.id && typeof msg.id === 'string' && msg.id.startsWith('perm-') && global.__pendingPrompt) {
    const { id, sid, text } = global.__pendingPrompt;
    global.__pendingPrompt = null;
    record({ permissionAnswer: msg.result });
    if (text.includes('只输出一个 JSON 对象')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"decision":"main","anchor":"m0","reason":"用户在直接提问"}' } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 18 } } });
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考中...' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'ls -la', kind: 'execute' } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', content: { type: 'text', text: 'ok' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好，这是 ACP 回复' } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 25 } } });
  }
  if (msg.method === 'session/cancel') {
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`;

describe('ACP backend engine (Antigravity & OpenCode)', () => {
  let dir: string;
  let mockBin: string;
  let logFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vonvon-acp-test-'));
    logFile = join(dir, 'acp-log.jsonl');
    mockBin = writeNodeExecutable(dir, 'agy', MOCK_ACP_SERVER).bin;
    clearAcpBackendCaches();
  });

  afterEach(async () => {
    clearAcpBackendCaches();
    delete process.env.MOCK_ACP_LOG;
    delete process.env.MOCK_ACP_FAIL_ONCE;
    delete process.env.MOCK_ACP_AUTH_ERR;
    delete process.env.MOCK_ACP_RAW_ERR;
    delete process.env.MOCK_ACP_EMPTY_MODELS;
    rmSync(dir, { recursive: true, force: true });
  });

  function readLog(): Array<Record<string, unknown>> {
    try {
      return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    } catch {
      return [];
    }
  }

  it('discovers native ACP models & thought_level configOptions and cleans up ephemeral session', async () => {
    process.env.MOCK_ACP_LOG = logFile;
    const backend = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    const probe = await backend.doctor({ force: true });
    expect(probe.ok).toBe(true);
    expect(probe.version).toBe('mock-acp 1.5.22');

    const models = await backend.listModels({ refresh: true });
    expect(models.map(m => m.id)).toEqual(['gemini-4-neon', 'gemini-4-flash']);
    expect(models[0]).toMatchObject({
      displayName: 'Gemini 4 Neon',
      isDefault: true,
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      vendor: 'Google',
    });
    expect(backend.peekModels()?.length).toBe(2);

    const methods = readLog().map(e => (e.incoming as { method?: string } | undefined)?.method).filter(Boolean);
    expect(methods).toContain('session/new');
    expect(methods).toContain('session/delete');
  });

  it('enforces Option A strictly honest permissions (full-only) and streams events with allow_once', async () => {
    process.env.MOCK_ACP_LOG = logFile;
    const backend = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    expect(backend.supportedModes).toEqual(['full']);
    await expect(backend.startThread({ cwd: dir, mode: 'qa' })).rejects.toThrow(/完全访问/);
    await expect(backend.startThread({ cwd: dir, mode: 'write' })).rejects.toThrow(/完全访问/);

    const thread = await backend.startThread({ cwd: dir, mode: 'full', model: 'gemini-4-flash', effort: 'low' });
    try {
      const events = [];
      for await (const event of thread.runStreamed({ text: 'hello' }).events) events.push(event);
      expect(events.some(e => e.type === 'thinking_delta' && e.delta.includes('思考'))).toBe(true);
      expect(events.some(e => e.type === 'tool_use' && e.kind === 'command' && e.title === 'ls -la')).toBe(true);
      expect(events.some(e => e.type === 'tool_result' && e.exitCode === 0)).toBe(true);
      expect(events.some(e => e.type === 'text_delta' && e.delta.includes('ACP 回复'))).toBe(true);
      expect(events.some(e => e.type === 'done')).toBe(true);

      const perm = readLog().find(e => e.permissionAnswer);
      expect(perm?.permissionAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-allow-once' } });
    } finally {
      await thread.close();
    }
  });

  it('never leaks raw ACP provider error text or stderr into model discovery or login status', async () => {
    const backend = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });

    process.env.MOCK_ACP_RAW_ERR = '1';
    const rawResult = await discoverProviderModels('antigravity-acp', () => backend, true);
    expect(rawResult.models).toEqual([]);
    expect(rawResult.message).toBe('暂时无法读取 Antigravity 的实时模型列表，请检查本机配置或登录后重试。');
    expect(rawResult.message).not.toContain('/Users/secret');
    expect(rawResult.message).not.toContain('sk-raw-12345');
    expect(rawResult.message).not.toContain('tok_secret_abc');
    expect(backend.lastModelError()).toBe(rawResult.message);

    const rawLogin = await backend.loginStatus({ refresh: true });
    expect(rawLogin.state).toBe('unknown');
    expect(rawLogin.message).not.toContain('/Users/secret');
    expect(rawLogin.message).not.toContain('sk-raw-12345');

    delete process.env.MOCK_ACP_RAW_ERR;
    process.env.MOCK_ACP_AUTH_ERR = '1';
    clearAcpBackendCaches();
    const authResult = await discoverProviderModels('antigravity-acp', () => backend, true);
    expect(authResult.models).toEqual([]);
    expect(authResult.message).toBe(ANTIGRAVITY_ACP_SPEC.authHint);
    expect(authResult.message).not.toContain('leaked-secret-token');
    expect(authResult.message).not.toContain('sk-live-99999');

    const authLogin = await backend.loginStatus({ refresh: true });
    expect(authLogin.state).toBe('signedOut');
    expect(authLogin.message).toBe(ANTIGRAVITY_ACP_SPEC.authHint);
    expect(authLogin.message).not.toContain('leaked-secret-token');
  });

  it('retries OpenCode cold-start -32603 and falls back to `opencode models` CLI when session/new lists no models', async () => {
    process.env.MOCK_ACP_EMPTY_MODELS = '1';
    const backend = new AcpAgentBackend(OPENCODE_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    const models = await backend.listModels({ refresh: true });
    expect(models.map(m => m.id)).toEqual(['openai/gpt-5', 'anthropic/claude-sonnet-4-5', 'deepseek/deepseek-v4']);
    expect(models.map(m => m.vendor)).toEqual(['OpenAI', 'Anthropic', 'DeepSeek']);
    expect(models[0]?.supportedEfforts).toEqual([]);
  });

  it('persists per-provider binary paths without mutating unset codexBin into explicit null', () => {
    // First-time save of an ACP path when codexBin was never configured must leave codexBin undefined (unset).
    saveProviderBins({ 'antigravity-acp': mockBin }, dir);
    expect(readServiceCodexBin(dir)).toBeUndefined();
    expect(readProviderBin('antigravity-acp', dir)).toBe(mockBin);
    const firstRaw = JSON.parse(readFileSync(join(dir, 'service-environment.json'), 'utf8'));
    expect(firstRaw).toEqual({ version: 1, providerBins: { 'antigravity-acp': mockBin } });

    // Saving an explicit Codex path keeps providerBins intact.
    saveServiceCodexBin('/usr/local/bin/codex', dir);
    expect(readServiceCodexBin(dir)).toBe('/usr/local/bin/codex');
    expect(readProviderBin('antigravity-acp', dir)).toBe(mockBin);

    // Updating another ACP provider preserves the explicit Codex path.
    saveProviderBins({ 'opencode-acp': null }, dir);
    expect(readServiceCodexBin(dir)).toBe('/usr/local/bin/codex');
    expect(readProviderBin('antigravity-acp', dir)).toBe(mockBin);
    expect(readProviderBin('opencode-acp', dir)).toBeNull();

    // Explicitly clearing codexBin persists null while retaining providerBins.
    saveServiceCodexBin(null, dir);
    expect(readServiceCodexBin(dir)).toBeNull();
    expect(readProviderBin('antigravity-acp', dir)).toBe(mockBin);
    const raw = JSON.parse(readFileSync(join(dir, 'service-environment.json'), 'utf8'));
    expect(raw.version).toBe(1);
    expect(raw.codexBin).toBeNull();
    writeFileSync(join(dir, 'touch'), '');
  });
});
