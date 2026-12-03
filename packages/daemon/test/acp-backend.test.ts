import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverProviderModels } from '../src/admin/model-catalog';
import { AcpAgentBackend, clearAcpBackendCaches } from '../src/agent/acp/backend';
import { allowOncePermissionOutcome } from '../src/agent/acp/client';
import { acpChildEnv, parseAcpVersion } from '../src/agent/acp/locate';
import { acpCatalogCacheKey, extractAcpModels, inferModelVendor } from '../src/agent/acp/models';
import { ANTIGRAVITY_ACP_SPEC, DSH_ACP_SPEC } from '../src/agent/acp/presets';
import type { AcpProviderSpec } from '../src/agent/acp/types';
import { permissionTable } from '../src/agent/permission';
import { antigravityTable, parseAntigravityNative } from '../src/agent/permission/antigravity';
import { dshTable, parseDshNative } from '../src/agent/permission/dsh';
import { projectModelAllowed, projectModelCatalog, resolveModelPreference } from '../src/config/execution';
import { readProviderBin, readServiceCodexBin, saveProviderBins, saveServiceCodexBin } from '../src/service/codex-bin';
import { writeNodeExecutable } from './helpers/node-executable';

const MOCK_ACP_SERVER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const logFile = process.env.MOCK_ACP_LOG;
const patchFlagIdx = process.argv.indexOf('--patch');
const patchPath = patchFlagIdx >= 0 ? process.argv[patchFlagIdx + 1] : null;
const patchContent = patchPath && fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : null;
const record = (entry) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ argv: process.argv.slice(2), dshPermissionMode: process.env.DSH_PERMISSION_MODE ?? null, patchPath, patchContent, ...entry }) + '\n');
};
if (process.argv.includes('--version')) {
  if (process.env.MOCK_ACP_VERSION_STDOUT !== undefined) {
    process.stdout.write(process.env.MOCK_ACP_VERSION_STDOUT);
  } else {
    console.log('mock-acp 1.5.22');
  }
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
    if (process.env.MOCK_ACP_FAIL_ONCE_FILE && fs.existsSync(process.env.MOCK_ACP_FAIL_ONCE_FILE)) {
      fs.unlinkSync(process.env.MOCK_ACP_FAIL_ONCE_FILE);
      const errMsg = process.env.MOCK_ACP_FAIL_ONCE_MSG || 'Internal error: still starting';
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: errMsg } });
    }
    if (failOnce) {
      failOnce = false;
      const errMsg = process.env.MOCK_ACP_FAIL_ONCE_MSG || 'Internal error: still starting';
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: errMsg } });
    }
    if (process.env.MOCK_ACP_AUTH_ERR === '1') {
      process.stderr.write('SENSITIVE_STDERR /Users/secret/token=sk-live-99999\n');
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Unauthorized: leaked-secret-token-xyz /Users/private/key.pem' } });
    }
    if (process.env.MOCK_ACP_AGY_AUTH_REQUIRED === '1') {
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
    }
    if (process.env.MOCK_ACP_RAW_ERR === '1') {
      process.stderr.write('FATAL /Users/secret/internal.sock bearer=tok_secret_abc\n');
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32099, message: 'Arbitrary backend crash at /Users/secret/private-repo with sk-raw-12345' } });
    }
    const sessionId = 'acp-sess-' + (++nextSession);
    if (process.env.MOCK_ACP_DSH_MODE === '1') {
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId,
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: '["deepseek","deepseek-reasoner"]',
              options: [
                {
                  group: 'deepseek',
                  name: 'DeepSeek',
                  options: [
                    { value: '["deepseek","deepseek-reasoner"]', name: 'DeepSeek Reasoner' },
                    { value: '["deepseek","deepseek-chat"]', name: 'DeepSeek Chat' },
                  ],
                },
                {
                  group: 'openrouter',
                  name: 'OpenRouter',
                  options: [
                    { value: '["openrouter","openai/gpt-5"]', name: 'GPT-5' },
                    { value: '["openrouter","anthropic/claude-sonnet-4"]', name: 'Claude Sonnet 4' },
                  ],
                },
              ],
            },
            {
              id: 'reasoning_effort',
              category: 'thought_level',
              currentValue: 'medium',
              options: [
                { value: '', name: 'Default' },
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      });
    }
    if (process.env.MOCK_ACP_GROUPED_MODELS === '1') {
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId,
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: 'deepseek-official/deepseek-v4',
              options: [
                {
                  group: 'deepseek-official',
                  name: 'DeepSeek',
                  options: [
                    { value: 'deepseek-official/deepseek-v4', name: 'DeepSeek V4', description: 'Reasoning' },
                  ],
                },
                {
                  group: 'openai',
                  name: 'OpenAI',
                  options: [
                    { value: 'openai/gpt-5', name: 'GPT-5', description: 'Flagship' },
                  ],
                },
              ],
            },
          ],
        },
      });
    }
    if (process.env.MOCK_ACP_DYNAMIC_EFFORT === '1') {
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId,
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: 'base-fast',
              options: [
                { value: 'base-fast', name: 'Base Fast' },
                { value: 'reasoner-pro', name: 'Reasoner Pro' },
              ],
            },
          ],
        },
      });
    }
    const useEmpty = process.env.MOCK_ACP_EMPTY_MODELS === '1';
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId,
        configOptions: useEmpty ? [] : [
          {
            id: 'mode',
            category: 'mode',
            currentValue: 'default',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'accept-edits', name: 'Accept Edits' },
              { value: 'auto', name: 'Auto' },
              { value: 'plan', name: 'Plan' },
            ],
          },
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
  if (msg.method === 'session/load') {
    if (process.env.MOCK_ACP_DYNAMIC_EFFORT === '1') {
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: 'base-fast',
              options: [
                { value: 'base-fast', name: 'Base Fast' },
                { value: 'reasoner-pro', name: 'Reasoner Pro' },
              ],
            },
          ],
        },
      });
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'mode') {
      if (process.env.MOCK_ACP_FAIL_SET_MODE === '1') {
        return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'mode switch unsupported' } });
      }
      if (process.env.MOCK_ACP_EMPTY_SET_MODE === '1') {
        return send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
      const echoedMode = process.env.MOCK_ACP_MISMATCH_SET_MODE === '1' ? 'default' : msg.params.value;
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          configOptions: [
            {
              id: 'mode',
              category: 'mode',
              currentValue: echoedMode,
              options: [
                { value: 'default', name: 'Default' },
                { value: 'accept-edits', name: 'Accept Edits' },
                { value: 'auto', name: 'Auto' },
                { value: 'plan', name: 'Plan' },
              ],
            },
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
    if (process.env.MOCK_ACP_DYNAMIC_EFFORT === '1' && msg.params?.configId === 'model') {
      const nextModel = msg.params.value;
      const options = [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: nextModel,
          options: [
            { value: 'base-fast', name: 'Base Fast' },
            { value: 'reasoner-pro', name: 'Reasoner Pro' },
          ],
        },
      ];
      if (nextModel === 'reasoner-pro') {
        options.push({
          id: 'thought_level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        });
      }
      return send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: options } });
    }
    if (process.env.MOCK_ACP_DYNAMIC_EFFORT === '1' && msg.params?.configId === 'thought_level') {
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: 'reasoner-pro',
              options: [
                { value: 'base-fast', name: 'Base Fast' },
                { value: 'reasoner-pro', name: 'Reasoner Pro' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              type: 'select',
              currentValue: msg.params.value,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      });
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.method === 'session/close') {
    const delayMs = Number(process.env.MOCK_ACP_CLOSE_DELAY_MS || '0');
    if (delayMs > 0) {
      setTimeout(() => {
        record({ closedAfterDelay: true });
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }, delayMs);
      return;
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.method === 'session/set_model' || msg.method === 'session/delete') {
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map(p => p.text || '').join('\n');
    const permOptions = process.env.MOCK_ACP_ALLOW_ALWAYS_ONLY === '1'
      ? [{ optionId: 'opt-allow-always', kind: 'allow_always', name: 'Allow always' }]
      : [
          { optionId: 'opt-allow-once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'opt-allow-always', kind: 'allow_always', name: 'Allow always' },
          { optionId: 'opt-reject-once', kind: 'reject_once', name: 'Reject once' },
        ];
    const permId = 'perm-' + sid;
    send({
      jsonrpc: '2.0',
      id: permId,
      method: 'session/request_permission',
      params: {
        sessionId: sid,
        toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute' },
        options: permOptions,
      },
    });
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

describe('ACP backend engine (Antigravity & DeepSeek Harness)', () => {
  let dir: string;
  let mockBin: string;
  let logFile: string;

  const CLI_FALLBACK_SPEC: AcpProviderSpec = {
    ...ANTIGRAVITY_ACP_SPEC,
    id: 'cli-fallback-acp',
    displayName: 'CLI Fallback ACP',
    permissionStrategy: 'full-only',
    supportedModes: ['full'],
    modelListRetries: 2,
    cliListModelsArgs: ['models'],
    parseCliModels: raw => raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(id => ({ id, displayName: id })),
  };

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
    delete process.env.MOCK_ACP_FAIL_ONCE_FILE;
    delete process.env.MOCK_ACP_FAIL_ONCE_MSG;
    delete process.env.MOCK_ACP_AUTH_ERR;
    delete process.env.MOCK_ACP_AGY_AUTH_REQUIRED;
    delete process.env.MOCK_ACP_RAW_ERR;
    delete process.env.MOCK_ACP_EMPTY_MODELS;
    delete process.env.MOCK_ACP_GROUPED_MODELS;
    delete process.env.MOCK_ACP_DYNAMIC_EFFORT;
    delete process.env.MOCK_ACP_CLOSE_DELAY_MS;
    delete process.env.MOCK_ACP_ALLOW_ALWAYS_ONLY;
    delete process.env.MOCK_ACP_VERSION_STDOUT;
    delete process.env.MOCK_ACP_FAIL_SET_MODE;
    delete process.env.MOCK_ACP_MISMATCH_SET_MODE;
    delete process.env.MOCK_ACP_EMPTY_SET_MODE;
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
    expect(probe.version).toBe('1.5.22');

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

  it('enforces Antigravity 3-tier native permissions (qa/write/full + custom native) and fails closed if mode cannot be applied', async () => {
    process.env.MOCK_ACP_LOG = logFile;
    const backend = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    expect(backend.supportedModes).toEqual(['qa', 'write', 'full']);
    expect(backend.fullAccessOnly()).toBeUndefined();
    expect(permissionTable('antigravity-acp')).toBe(antigravityTable);
    expect(antigravityTable.matchTier(antigravityTable.expand('qa'))).toBe('qa');
    expect(antigravityTable.matchTier(antigravityTable.expand('write'))).toBe('write');
    expect(antigravityTable.matchTier(antigravityTable.expand('full'))).toBe('full');
    expect(antigravityTable.expand('write')).toEqual({ mode: 'accept-edits', sandbox: true });
    expect(antigravityTable.matchTier({ mode: 'auto', sandbox: true })).toBeUndefined();
    expect(antigravityTable.effect({ mode: 'accept-edits', sandbox: true })).toEqual({ mode: 'write', network: true });
    expect(antigravityTable.effect({ mode: 'plan', sandbox: true })).toEqual({ mode: 'qa', network: true });
    expect(() => parseAntigravityNative({ mode: 'invalid' })).toThrow(/Antigravity 高级设置无效/);

    // 1. qa tier -> --sandbox + mode=default + denyAllPermissionOutcome
    const qaThread = await backend.startThread({ cwd: dir, mode: 'qa', model: 'gemini-4-flash', effort: 'low' });
    try {
      for await (const _e of qaThread.runStreamed({ text: 'hello' }).events) { /* drain */ }
      const logs = readLog();
      expect(logs.every(e => JSON.stringify(e.argv) === JSON.stringify(['acp', '--sandbox']))).toBe(true);
      const setCalls = logs
        .map(e => e.incoming as { method?: string; params?: { configId?: string; value?: string } } | undefined)
        .filter(m => m?.method === 'session/set_config_option')
        .map(m => `${m!.params?.configId}=${m!.params?.value}`);
      expect(setCalls).toEqual(['mode=default', 'model=gemini-4-flash', 'thought_level=low']);
      const perm = logs.find(e => e.permissionAnswer);
      expect(perm?.permissionAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-reject-once' } });
    } finally {
      await qaThread.close();
    }

    // 2. write tier -> --sandbox + mode=accept-edits + denyAllPermissionOutcome
    writeFileSync(logFile, '');
    const writeThread = await backend.startThread({ cwd: dir, mode: 'write' });
    try {
      for await (const _e of writeThread.runStreamed({ text: 'hello' }).events) { /* drain */ }
      const logs = readLog();
      expect(logs.every(e => JSON.stringify(e.argv) === JSON.stringify(['acp', '--sandbox']))).toBe(true);
      const modeCall = logs
        .map(e => e.incoming as { method?: string; params?: { configId?: string; value?: string } } | undefined)
        .find(m => m?.method === 'session/set_config_option' && m.params?.configId === 'mode');
      expect(modeCall?.params?.value).toBe('accept-edits');
      expect(logs.find(e => e.permissionAnswer)?.permissionAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-reject-once' } });
    } finally {
      await writeThread.close();
    }

    // 3. custom native (auto, sandbox: false) -> no --sandbox + mode=auto + denyAll
    writeFileSync(logFile, '');
    const customThread = await backend.startThread({ cwd: dir, mode: 'write', native: { mode: 'auto', sandbox: false } });
    try {
      const logs = readLog();
      expect(logs.every(e => JSON.stringify(e.argv) === JSON.stringify(['acp']))).toBe(true);
      const modeCall = logs
        .map(e => e.incoming as { method?: string; params?: { configId?: string; value?: string } } | undefined)
        .find(m => m?.method === 'session/set_config_option' && m.params?.configId === 'mode');
      expect(modeCall?.params?.value).toBe('auto');
    } finally {
      await customThread.close();
    }

    // 4. full tier -> --dangerously-skip-permissions + allow_once + full streaming events
    writeFileSync(logFile, '');
    const fullThread = await backend.startThread({ cwd: dir, mode: 'full', model: 'gemini-4-flash', effort: 'low' });
    try {
      const events = [];
      for await (const event of fullThread.runStreamed({ text: 'hello' }).events) events.push(event);
      expect(events.some(e => e.type === 'thinking_delta' && e.delta.includes('思考'))).toBe(true);
      expect(events.some(e => e.type === 'tool_use' && e.kind === 'command' && e.title === 'ls -la')).toBe(true);
      expect(events.some(e => e.type === 'tool_result' && e.exitCode === 0)).toBe(true);
      expect(events.some(e => e.type === 'text_delta' && e.delta.includes('ACP 回复'))).toBe(true);
      expect(events.some(e => e.type === 'done')).toBe(true);

      const logs = readLog();
      expect(logs.every(e => JSON.stringify(e.argv) === JSON.stringify(['acp', '--dangerously-skip-permissions']))).toBe(true);
      expect(logs.find(e => e.permissionAnswer)?.permissionAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-allow-once' } });
    } finally {
      await fullThread.close();
    }

    // 5. Fail-closed if setting restricted mode fails, returns mismatched currentValue, or omits configOptions
    process.env.MOCK_ACP_FAIL_SET_MODE = '1';
    await expect(backend.startThread({ cwd: dir, mode: 'qa' })).rejects.toThrow(/无法应用权限模式「default」/);
    delete process.env.MOCK_ACP_FAIL_SET_MODE;

    process.env.MOCK_ACP_MISMATCH_SET_MODE = '1';
    await expect(backend.startThread({ cwd: dir, mode: 'write' })).rejects.toThrow(/无法应用权限模式「accept-edits」/);
    delete process.env.MOCK_ACP_MISMATCH_SET_MODE;

    process.env.MOCK_ACP_EMPTY_SET_MODE = '1';
    await expect(backend.startThread({ cwd: dir, mode: 'write' })).rejects.toThrow(/无法应用权限模式「accept-edits」/);
    delete process.env.MOCK_ACP_EMPTY_SET_MODE;

    // 6. Full-only custom spec still fails closed for qa/write
    const fullOnlyBackend = new AcpAgentBackend(CLI_FALLBACK_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    expect(fullOnlyBackend.fullAccessOnly()).toContain('完全访问');
    await expect(fullOnlyBackend.startThread({ cwd: dir, mode: 'qa' })).rejects.toThrow(/完全访问/);
    await expect(fullOnlyBackend.startThread({ cwd: dir, mode: 'write' })).rejects.toThrow(/完全访问/);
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

  it('falls back to CLI models command when session/new returns no models', async () => {
    process.env.MOCK_ACP_EMPTY_MODELS = '1';
    const backend = new AcpAgentBackend(CLI_FALLBACK_SPEC, {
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
    saveProviderBins({ 'dsh-acp': null }, dir);
    expect(readServiceCodexBin(dir)).toBe('/usr/local/bin/codex');
    expect(readProviderBin('antigravity-acp', dir)).toBe(mockBin);
    expect(readProviderBin('dsh-acp', dir)).toBeNull();

    // Explicitly clearing codexBin persists null while retaining providerBins.
    saveServiceCodexBin(null, dir);
    expect(readServiceCodexBin(dir)).toBeNull();
    expect(readProviderBin('antigravity-acp', dir)).toBe(mockBin);
    const raw = JSON.parse(readFileSync(join(dir, 'service-environment.json'), 'utf8'));
    expect(raw.version).toBe(1);
    expect(raw.codexBin).toBeNull();
    writeFileSync(join(dir, 'touch'), '');
  });

  it('extracts grouped ACP configOptions model lists and applies newly available thought_level after model switch', async () => {
    process.env.MOCK_ACP_GROUPED_MODELS = '1';
    const backend = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    const grouped = await backend.listModels({ refresh: true });
    expect(grouped.map(m => m.id)).toEqual(['deepseek-official/deepseek-v4', 'openai/gpt-5']);
    expect(grouped.map(m => m.vendor)).toEqual(['DeepSeek', 'OpenAI']);
    expect(grouped[0]?.isDefault).toBe(true);

    // Dynamic thought_level appearing on discovery (eager per-model probe), startThread, resumeThread, and turn-level model switch:
    delete process.env.MOCK_ACP_GROUPED_MODELS;
    process.env.MOCK_ACP_DYNAMIC_EFFORT = '1';
    process.env.MOCK_ACP_LOG = logFile;
    clearAcpBackendCaches();

    const eagerDiscovered = await backend.listModels({ refresh: true });
    expect(eagerDiscovered.find(m => m.id === 'base-fast')).toMatchObject({ isDefault: true, supportedEfforts: [] });
    expect(eagerDiscovered.find(m => m.id === 'reasoner-pro')).toMatchObject({
      isDefault: false,
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });

    // Empty modelEfforts[id] residue falls back to access.efforts instead of dropping the selected model.
    const dshGroup = {
      cwd: dir,
      backend: 'dsh-acp',
      defaultModel: '["deepseek-official","deepseek-flash"]',
      modelAccess: {
        backend: 'dsh-acp',
        models: ['["deepseek-official","deepseek-v4-flash"]', '["deepseek-official","deepseek-flash"]'],
        efforts: ['off', 'low', 'high', 'max'],
        defaultModel: '["deepseek-official","deepseek-flash"]',
        modelEfforts: {
          '["deepseek-official","deepseek-v4-flash"]': ['off', 'low', 'high', 'max'],
          '["deepseek-official","deepseek-flash"]': [],
        },
      },
    };
    const dshLiveCatalog = [
      { id: '["deepseek-official","deepseek-v4-flash"]', displayName: 'V4 Flash', description: '', supportedEfforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', isDefault: true, hidden: false },
      { id: '["deepseek-official","deepseek-flash"]', displayName: 'V4.1 Flash', description: '', supportedEfforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', isDefault: false, hidden: false },
    ];
    expect(projectModelCatalog(dshGroup, 'dsh-acp', dshLiveCatalog).map(m => m.id)).toEqual([
      '["deepseek-official","deepseek-v4-flash"]',
      '["deepseek-official","deepseek-flash"]',
    ]);
    expect(projectModelAllowed(dshGroup, 'dsh-acp', '["deepseek-official","deepseek-flash"]', 'high', dshLiveCatalog)).toBe(true);
    expect(resolveModelPreference({ group: dshGroup }, 'dsh-acp')).toMatchObject({
      model: '["deepseek-official","deepseek-flash"]',
      effort: 'off',
    });

    clearAcpBackendCaches();
    writeFileSync(logFile, '');

    const started = await backend.startThread({ cwd: dir, mode: 'full', model: 'reasoner-pro', effort: 'high' });
    await started.close();
    const startSetCalls = readLog()
      .map(e => e.incoming as { method?: string; params?: { configId?: string; value?: string } } | undefined)
      .filter(m => m?.method === 'session/set_config_option')
      .map(m => `${m!.params?.configId}=${m!.params?.value}`);
    expect(startSetCalls).toEqual(['model=reasoner-pro', 'thought_level=high']);

    writeFileSync(logFile, '');
    const resumed = await backend.resumeThread({ cwd: dir, mode: 'full', sessionId: 'acp-sess-1', model: 'reasoner-pro', effort: 'high' });
    // Now switch to base-fast (no effort) and back to reasoner-pro with effort=high on a turn:
    for await (const _e of resumed.runStreamed({ text: 'turn 1' }, { model: 'base-fast', effort: 'high' }).events) { /* drain */ }
    for await (const _e of resumed.runStreamed({ text: 'turn 2' }, { model: 'reasoner-pro', effort: 'high' }).events) { /* drain */ }
    await resumed.close();
    const resumeAndTurnCalls = readLog()
      .map(e => e.incoming as { method?: string; params?: { configId?: string; value?: string } } | undefined)
      .filter(m => m?.method === 'session/set_config_option')
      .map(m => `${m!.params?.configId}=${m!.params?.value}`);
    expect(resumeAndTurnCalls).toEqual([
      'model=reasoner-pro',
      'thought_level=high',
      'model=base-fast',
      'model=reasoner-pro',
      'thought_level=high',
    ]);

    // Verify per-session model/effort selection NEVER mutates the shared catalog's default model,
    // NEVER leaks efforts onto other models, and NEVER overwrites a model's native defaultEffort
    // even when different sessions choose different efforts (high vs low).
    const secondSession = await backend.startThread({ cwd: dir, mode: 'full', model: 'reasoner-pro', effort: 'low' });
    await secondSession.close();
    const cachedAfterSession = await backend.listModels();
    const basicAfter = cachedAfterSession.find(m => m.id === 'base-fast');
    const reasonerAfter = cachedAfterSession.find(m => m.id === 'reasoner-pro');
    expect(basicAfter).toMatchObject({ isDefault: true, supportedEfforts: [] });
    expect(reasonerAfter).toMatchObject({ isDefault: false, supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' });

    // Verify extractAcpModels scopes thought_level strictly to verified models (active model + explicit availableModels variants).
    const extracted = extractAcpModels({
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            { value: 'gemini-pro-orchestrator', name: 'Orchestrator' },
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
            { value: 'xhigh', name: 'Extra' },
          ],
        },
      ],
      models: {
        availableModels: [
          { modelId: 'gemini-4-neon-low' },
          { modelId: 'gemini-4-neon-medium' },
          { modelId: 'gemini-4-neon-high' },
          { modelId: 'gemini-4-neon-xhigh' },
          { modelId: 'claude-opus-5-5-low' },
          { modelId: 'claude-opus-5-5-medium' },
          { modelId: 'claude-opus-5-5-high' },
          { modelId: 'gemini-pro-orchestrator' },
        ],
      },
    }, 'Google');
    expect(extracted.models.find(m => m.id === 'gemini-4-neon')?.supportedEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(extracted.models.find(m => m.id === 'claude-opus-5-5')?.supportedEfforts).toEqual(['low', 'medium', 'high']);
    expect(extracted.models.find(m => m.id === 'gemini-pro-orchestrator')?.supportedEfforts).toEqual([]);
  });

  it('retries numeric JSON-RPC -32603 without code text and classifies ACP -32000 Authentication required cleanly', async () => {
    process.env.MOCK_ACP_LOG = logFile;
    const marker = join(dir, 'fail-once.marker');
    writeFileSync(marker, '1');
    process.env.MOCK_ACP_FAIL_ONCE_FILE = marker;
    process.env.MOCK_ACP_FAIL_ONCE_MSG = 'transient startup hiccup';
    const retryingBackend = new AcpAgentBackend(CLI_FALLBACK_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    const models = await retryingBackend.listModels({ refresh: true });
    expect(models.map(m => m.id)).toEqual(['gemini-4-neon', 'gemini-4-flash']);
    const sessionNewCount = readLog()
      .map(e => (e.incoming as { method?: string } | undefined)?.method)
      .filter(m => m === 'session/new').length;
    expect(sessionNewCount).toBe(2);

    // Real Antigravity 1.5.22 unauthenticated payload: { code: -32000, message: "Authentication required" }
    delete process.env.MOCK_ACP_FAIL_ONCE;
    delete process.env.MOCK_ACP_FAIL_ONCE_FILE;
    delete process.env.MOCK_ACP_FAIL_ONCE_MSG;
    process.env.MOCK_ACP_AGY_AUTH_REQUIRED = '1';
    const agy = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    const discovered = await discoverProviderModels('antigravity-acp', () => agy, true);
    expect(discovered.models).toEqual([]);
    expect(discovered.message).toBe(ANTIGRAVITY_ACP_SPEC.authHint);
    const login = await agy.loginStatus({ refresh: true });
    expect(login).toEqual({ state: 'signedOut', message: ANTIGRAVITY_ACP_SPEC.authHint });
  });

  it('cancels instead of selecting allow_always when provider does not offer allow_once', async () => {
    expect(allowOncePermissionOutcome({
      options: [{ optionId: 'opt-allow-always', kind: 'allow_always', name: 'Allow always' }],
    })).toEqual({ outcome: 'cancelled' });

    process.env.MOCK_ACP_LOG = logFile;
    process.env.MOCK_ACP_ALLOW_ALWAYS_ONLY = '1';
    const backend = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    const thread = await backend.startThread({ cwd: dir, mode: 'full' });
    try {
      for await (const _e of thread.runStreamed({ text: 'check perm' }).events) { /* drain */ }
      const perm = readLog().find(e => e.permissionAnswer);
      expect(perm?.permissionAnswer).toEqual({ outcome: { outcome: 'cancelled' } });
    } finally {
      await thread.close();
    }
  });

  it('extracts only controlled version tokens and ignores diagnostic lines from --version', async () => {
    expect(parseAcpVersion('WARN: config deprecated\nmock-acp 1.5.22\n')).toBe('1.5.22');
    expect(parseAcpVersion('1.5.22\n')).toBe('1.5.22');
    expect(parseAcpVersion('dsh v0.2.1-rc.2 (darwin-arm64)\n')).toBe('0.2.1-rc.2');
    expect(parseAcpVersion('WARN: failed connecting to 127.0.0.1:8080\n')).toBeNull();
    expect(parseAcpVersion('Config notice: missing /Users/secret/settings.json\n')).toBeNull();

    const backend = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    process.env.MOCK_ACP_VERSION_STDOUT = 'INFO: migrating cache at /Users/secret/cache\nmock-acp 1.5.22\n';
    expect((await backend.doctor({ force: true })).version).toBe('1.5.22');

    process.env.MOCK_ACP_VERSION_STDOUT = 'Config notice: missing /Users/secret/settings.json\n';
    expect((await backend.doctor({ force: true })).version).toBeNull();
  });

  it('shares a single close promise across concurrent AcpThread.close() calls', async () => {
    process.env.MOCK_ACP_LOG = logFile;
    process.env.MOCK_ACP_CLOSE_DELAY_MS = '150';
    const backend = new AcpAgentBackend(ANTIGRAVITY_ACP_SPEC, {
      resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
    });
    const thread = await backend.startThread({ cwd: dir, mode: 'full' });
    const start = Date.now();
    let secondResolvedAt = 0;
    const first = thread.close();
    const second = thread.close().then(() => { secondResolvedAt = Date.now() - start; });
    await Promise.all([first, second]);
    expect(secondResolvedAt).toBeGreaterThanOrEqual(120);
    expect(readLog().some(e => e.closedAfterDelay === true)).toBe(true);
  });

  it('supports DeepSeek Harness (dsh-acp): --profile acp, opaque JSON tuple model grouping, DSH_HOME, empty reasoning_effort filtering, and DSH_PERMISSION_MODE only on chat sessions', async () => {
    const savedDshMode = process.env.DSH_PERMISSION_MODE;
    delete process.env.DSH_PERMISSION_MODE;
    process.env.MOCK_ACP_DSH_MODE = '1';
    process.env.MOCK_ACP_LOG = logFile;
    try {
      const backend = new AcpAgentBackend(DSH_ACP_SPEC, {
        resolveBinary: () => ({ executable: mockBin, candidates: [mockBin], source: 'explicit' }),
      });
      expect(DSH_ACP_SPEC.configFiles?.('/fake-home', {})).toEqual([
        '/fake-home/.dsh/settings.yaml',
        '/fake-home/.dsh/.credentials.yaml',
      ]);

      // Respect DSH_HOME for config discovery, search dirs, and catalog cache invalidation.
      const customDshHome = join(dir, 'custom-dsh-home');
      mkdirSync(customDshHome, { recursive: true });
      expect(DSH_ACP_SPEC.configFiles?.('/fake-home', { DSH_HOME: customDshHome })).toEqual([
        join(customDshHome, 'settings.yaml'),
        join(customDshHome, '.credentials.yaml'),
      ]);
      expect(DSH_ACP_SPEC.extraSearchDirs('/fake-home', { DSH_HOME: customDshHome })[0]).toBe(join(customDshHome, 'bin'));
      const keyBefore = acpCatalogCacheKey(DSH_ACP_SPEC, mockBin, { DSH_HOME: customDshHome });
      writeFileSync(join(customDshHome, 'settings.yaml'), 'providers:\n  openrouter: {}\n');
      const keyAfter = acpCatalogCacheKey(DSH_ACP_SPEC, mockBin, { DSH_HOME: customDshHome });
      expect(keyAfter).not.toBe(keyBefore);

      // Discovery runs `--profile acp` WITHOUT DSH_PERMISSION_MODE=danger-full-access.
      const models = await backend.listModels({ refresh: true });
      expect(models.map(m => m.id)).toEqual([
        '["deepseek","deepseek-reasoner"]',
        '["deepseek","deepseek-chat"]',
        '["openrouter","openai/gpt-5"]',
        '["openrouter","anthropic/claude-sonnet-4"]',
      ]);
      expect(models.map(m => m.vendor)).toEqual(['DeepSeek', 'DeepSeek', 'OpenRouter', 'OpenRouter']);
      expect(models.some(m => m.vendor?.includes('['))).toBe(false);
      // Empty "" option in reasoning_effort is filtered out; concrete levels are retained for active model.
      expect(models[0]?.supportedEfforts).toEqual(['low', 'medium', 'high']);
      expect(models[0]?.defaultEffort).toBe('medium');

      // Explicit ACP group metadata takes priority over ID inference, and opaque JSON/bracketed IDs never split at '/'.
      const explicitGrouped = extractAcpModels({
        configOptions: [{
          id: 'model',
          category: 'model',
          currentValue: '["my-gateway","openai/gpt-5"]',
          options: [{
            group: 'my-gateway',
            name: 'My Gateway',
            options: [
              { value: '["my-gateway","openai/gpt-5"]', name: 'Gateway GPT-5' },
              { value: '["my-gateway","anthropic/claude-sonnet-4"]', name: 'Gateway Claude' },
            ],
          }],
        }],
      }, 'DeepSeek');
      expect(explicitGrouped.models.map(m => ({ id: m.id, vendor: m.vendor }))).toEqual([
        { id: '["my-gateway","openai/gpt-5"]', vendor: 'My Gateway' },
        { id: '["my-gateway","anthropic/claude-sonnet-4"]', vendor: 'My Gateway' },
      ]);
      expect(inferModelVendor('["openrouter","openai/gpt-5"]', 'DeepSeek')).toBe('OpenRouter');
      expect(inferModelVendor('["openrouter","anthropic/claude-sonnet-4"]', 'DeepSeek')).toBe('OpenRouter');
      expect(inferModelVendor('["openrouter","openai/gpt-5"', 'DeepSeek')).toBe('DeepSeek');
      expect(inferModelVendor('{"route":"openai/gpt-5"}', 'DeepSeek')).toBe('DeepSeek');

      const discoveryLogs = readLog();
      expect(discoveryLogs.length).toBeGreaterThan(0);
      expect(discoveryLogs.every(entry => JSON.stringify(entry.argv) === JSON.stringify(['--profile', 'acp']))).toBe(true);
      expect(discoveryLogs.every(entry => entry.dshPermissionMode === null)).toBe(true);

      // listThreads also omits DSH_PERMISSION_MODE=danger-full-access.
      writeFileSync(logFile, '');
      await backend.listThreads(dir, 5);
      const listLogs = readLog();
      expect(listLogs.length).toBeGreaterThan(0);
      expect(listLogs.every(entry => entry.dshPermissionMode === null)).toBe(true);

      // DSH permission table maps qa/write/full cleanly, exposes webTools native custom switch, and rejects unknown fields.
      expect(backend.supportedModes).toEqual(['qa', 'write', 'full']);
      expect(backend.fullAccessOnly()).toBeUndefined();
      expect(permissionTable('dsh-acp')).toBe(dshTable);
      expect(dshTable.matchTier(dshTable.expand('qa'))).toBe('qa');
      expect(dshTable.matchTier(dshTable.expand('write'))).toBe('write');
      expect(dshTable.matchTier(dshTable.expand('full'))).toBe('full');
      expect(dshTable.matchTier({ sandbox: 'workspace-write', webTools: false })).toBeUndefined();
      expect(dshTable.describe({ sandbox: 'workspace-write', webTools: false })).toContain('内置联网工具：关');
      expect(parseDshNative({ sandbox: 'read-only' })).toEqual({ sandbox: 'read-only', webTools: true });
      expect(() => parseDshNative({ sandbox: 'invalid' })).toThrow(/DeepSeek Harness 高级设置无效/);

      // qa (read-only) & write (workspace-write) pass valid Cordis YAML-list --patch disabling permission presets + matching DSH_PERMISSION_MODE + denyAll, and clean up scratch dir on close.
      for (const [tier, expectedSandbox] of [['qa', 'read-only'], ['write', 'workspace-write']] as const) {
        writeFileSync(logFile, '');
        const restricted = await backend.startThread({ cwd: dir, mode: tier });
        let patchPath = '';
        try {
          for await (const _e of restricted.runStreamed({ text: 'check perm' }).events) { /* drain */ }
          const logs = readLog();
          expect(logs.length).toBeGreaterThan(0);
          patchPath = String(logs[0]?.patchPath ?? '');
          expect(patchPath).toContain('permission.patch.yml');
          expect(logs.every(entry => JSON.stringify(entry.argv) === JSON.stringify(['--profile', 'acp', '--patch', patchPath]))).toBe(true);
          expect(logs.every(entry => entry.dshPermissionMode === expectedSandbox)).toBe(true);
          const parsedPatch = JSON.parse(String(logs[0]?.patchContent ?? '')) as Array<Record<string, unknown>>;
          expect(Array.isArray(parsedPatch)).toBe(true);
          expect(parsedPatch).toEqual([
            { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: expectedSandbox } },
            { id: 'approval', name: '@deepseek-ai/dsh-user-approval', config: { policy: 'ask' } },
            { id: 'permission', name: '@deepseek-ai/dsh-permission-presets', disabled: true },
            { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', disabled: false },
          ]);
          expect(logs.find(e => e.permissionAnswer)?.permissionAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-reject-once' } });
        } finally {
          await restricted.close();
        }
        expect(existsSync(dirname(patchPath))).toBe(false);
      }

      // Custom native DSH setting (webTools: false) disables @deepseek-ai/dsh-tool-web in the Cordis patch list.
      writeFileSync(logFile, '');
      const customWebOff = await backend.startThread({ cwd: dir, mode: 'write', native: { sandbox: 'workspace-write', webTools: false } });
      try {
        const logs = readLog();
        const parsedPatch = JSON.parse(String(logs[0]?.patchContent ?? '')) as Array<Record<string, unknown>>;
        expect(parsedPatch).toEqual([
          { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write' } },
          { id: 'approval', name: '@deepseek-ai/dsh-user-approval', config: { policy: 'ask' } },
          { id: 'permission', name: '@deepseek-ai/dsh-permission-presets', disabled: true },
          { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', disabled: true },
        ]);
      } finally {
        await customWebOff.close();
      }

      // Full-access interactive chat sessions (startThread & resumeThread) pass valid Cordis list --patch (danger-full-access + approval: never),
      // DSH_PERMISSION_MODE=danger-full-access, allow_once, round-trip opaque JSON tuple model IDs verbatim, and clean up scratch dirs.
      writeFileSync(logFile, '');
      const started = await backend.startThread({
        cwd: dir,
        mode: 'full',
        model: '["openrouter","openai/gpt-5"]',
        effort: 'high',
      });
      for await (const _e of started.runStreamed({ text: 'full perm' }).events) { /* drain */ }
      await started.close();
      const startLogs = readLog();
      expect(startLogs.length).toBeGreaterThan(0);
      const fullPatchPath = String(startLogs[0]?.patchPath ?? '');
      expect(fullPatchPath).toContain('permission.patch.yml');
      expect(existsSync(dirname(fullPatchPath))).toBe(false);
      expect(startLogs.every(entry => JSON.stringify(entry.argv) === JSON.stringify(['--profile', 'acp', '--patch', fullPatchPath]))).toBe(true);
      expect(startLogs.every(entry => entry.dshPermissionMode === 'danger-full-access')).toBe(true);
      expect(JSON.parse(String(startLogs[0]?.patchContent ?? ''))).toEqual([
        { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'danger-full-access' } },
        { id: 'approval', name: '@deepseek-ai/dsh-user-approval', config: { policy: 'never' } },
        { id: 'permission', name: '@deepseek-ai/dsh-permission-presets', disabled: true },
        { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', disabled: false },
      ]);
      expect(startLogs.find(e => e.permissionAnswer)?.permissionAnswer).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-allow-once' } });
      const setCalls = startLogs
        .map(e => e.incoming as { method?: string; params?: { configId?: string; value?: string } } | undefined)
        .filter(m => m?.method === 'session/set_config_option')
        .map(m => `${m!.params?.configId}=${m!.params?.value}`);
      expect(setCalls).toEqual(['model=["openrouter","openai/gpt-5"]', 'reasoning_effort=high']);

      writeFileSync(logFile, '');
      const resumed = await backend.resumeThread({
        cwd: dir,
        mode: 'full',
        sessionId: 'acp-sess-1',
      });
      await resumed.close();
      const resumeLogs = readLog();
      expect(resumeLogs.length).toBeGreaterThan(0);
      expect(resumeLogs.every(entry => entry.dshPermissionMode === 'danger-full-access')).toBe(true);
      expect(existsSync(dirname(String(resumeLogs[0]?.patchPath ?? '')))).toBe(false);

      // acpChildEnv prepends dirname(bin) ahead of /usr/local/bin when a sibling `node` exists (e.g. nvm launchd PATH).
      if (process.platform !== 'win32') {
        const nvmBinDir = join(dir, 'nvm-v24', 'bin');
        mkdirSync(nvmBinDir, { recursive: true });
        const dshBin = writeNodeExecutable(nvmBinDir, 'dsh', 'console.log("ok");').bin;
        writeNodeExecutable(nvmBinDir, 'node', 'console.log("v24");');
        const childEnv = acpChildEnv(dshBin, { PATH: '/usr/bin:/bin:/usr/local/bin' });
        expect(childEnv.PATH?.split(':')[0]).toBe(nvmBinDir);
      }
    } finally {
      delete process.env.MOCK_ACP_DSH_MODE;
      if (savedDshMode === undefined) delete process.env.DSH_PERMISSION_MODE;
      else process.env.DSH_PERMISSION_MODE = savedDshMode;
    }
  });
});
