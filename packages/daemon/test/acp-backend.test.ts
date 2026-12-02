import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AcpAgentBackend, clearAcpBackendCaches } from '../src/agent/acp/backend';
import { closeAllAcpJudgeProcesses } from '../src/agent/acp/judge-process';
import { ANTIGRAVITY_ACP_SPEC, OPENCODE_ACP_SPEC } from '../src/agent/acp/presets';
import { parseVerdict } from '../src/judge/prompt';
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
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Unauthorized: please login first' } });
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
    await closeAllAcpJudgeProcesses();
    clearAcpBackendCaches();
    delete process.env.MOCK_ACP_LOG;
    delete process.env.MOCK_ACP_FAIL_ONCE;
    delete process.env.MOCK_ACP_AUTH_ERR;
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

  it('supports stateless tool-less Smart-Mode Judge over ACP, rejecting all permissions and cleaning up session', async () => {
    process.env.MOCK_ACP_LOG = logFile;
    const backend = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    const ac = new AbortController();
    const out = await backend.judge({
      system: '你只做判断，不调用任何工具。\n只输出一个 JSON 对象：{"decision":"skip 或 main","anchor":"m0","reason":"原因"}',
      input: '【要判断的消息】\nm0 10:00 张三：帮我看看这个问题',
      model: 'gemini-4-flash',
      effort: 'low',
      schema: {},
      cwd: dir,
      signal: ac.signal,
    });
    const verdict = parseVerdict('main', out);
    expect(verdict).toEqual({ decision: 'main', reason: '用户在直接提问' });

    const entries = readLog();
    // Judge process must NEVER pass --dangerously-skip-permissions
    expect(entries.every(e => !((e.argv as string[] | undefined)?.includes('--dangerously-skip-permissions')))).toBe(true);
    // Judge process must ALWAYS reject permission requests
    const perm = entries.find(e => e.permissionAnswer);
    expect(perm?.permissionAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-reject-once' } });
    // Ephemeral session must be deleted after judgement
    expect(entries.some(e => (e.incoming as { method?: string } | undefined)?.method === 'session/delete')).toBe(true);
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

  it('persists per-provider binary paths in service-environment.json without breaking codexBin', () => {
    saveServiceCodexBin('/usr/local/bin/codex', dir);
    saveProviderBins({ 'antigravity-acp': mockBin, 'opencode-acp': null }, dir);
    expect(readServiceCodexBin(dir)).toBe('/usr/local/bin/codex');
    expect(readProviderBin('antigravity-acp', dir)).toBe(mockBin);
    expect(readProviderBin('opencode-acp', dir)).toBeNull();
    // Updating codexBin preserves providerBins
    saveServiceCodexBin(null, dir);
    expect(readServiceCodexBin(dir)).toBeNull();
    expect(readProviderBin('antigravity-acp', dir)).toBe(mockBin);
    // Verify file content still has version: 1
    const raw = JSON.parse(readFileSync(join(dir, 'service-environment.json'), 'utf8'));
    expect(raw.version).toBe(1);
    writeFileSync(join(dir, 'touch'), '');
  });
});
