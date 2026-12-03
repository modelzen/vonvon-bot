import { homedir } from 'node:os';
import { log } from '../../core/logger';
import { JsonRpcError } from '../../provider/transport/jsonrpc';
import { runSetupChild } from '../codex-appserver/managed-install';
import type { ModelInfo, ReasoningEffort } from '../types';
import { AcpClient, denyAllPermissionOutcome } from './client';
import { acpChildEnv, fileFingerprint } from './locate';
import type { AcpAvailableModel, AcpConfigOption, AcpConfigOptionEntry, AcpProviderSpec, AcpSessionNewResult, AcpSetConfigOptionResult } from './types';

const DISCOVERY_TIMEOUT_MS = 25_000;
const RETRY_DELAY_MS = 600;
const MAX_EFFORT_PROBE_MODELS = 24;
const EFFORT_PROBE_BUDGET_MS = 5_000;
const EFFORT_PROBE_STEP_TIMEOUT_MS = 2_500;

export interface AcpCatalogState {
  models: ModelInfo[];
  configOptionIds: {
    model?: string;
    thoughtLevel?: string;
    mode?: string;
  };
  currentMode?: string;
  currentModelId?: string;
  supportedEfforts?: ReasoningEffort[];
  currentThoughtLevel?: ReasoningEffort;
  authError?: string;
}

const KNOWN_VENDORS: readonly [RegExp, string][] = [
  [/^(?:openai|gpt|o\d|codex)/i, 'OpenAI'],
  [/^(?:anthropic|claude)/i, 'Anthropic'],
  [/^(?:google|gemini)/i, 'Google'],
  [/^(?:deepseek)/i, 'DeepSeek'],
  [/^(?:zhipu|glm|zai)/i, 'Zhipu GLM'],
  [/^(?:moonshot|kimi)/i, 'Kimi'],
  [/^(?:qwen|alibaba|dashscope)/i, 'Qwen'],
  [/^(?:minimax)/i, 'MiniMax'],
  [/^(?:xai|grok)/i, 'xAI'],
  [/^(?:meta|llama)/i, 'Meta'],
  [/^(?:mistral)/i, 'Mistral'],
  [/^(?:openrouter)/i, 'OpenRouter'],
];

const EXACT_VENDOR_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  deepseek: 'DeepSeek',
  zhipu: 'Zhipu GLM',
  glm: 'Zhipu GLM',
  zai: 'Zhipu GLM',
  moonshot: 'Kimi',
  kimi: 'Kimi',
  qwen: 'Qwen',
  alibaba: 'Qwen',
  dashscope: 'Qwen',
  minimax: 'MiniMax',
  xai: 'xAI',
  meta: 'Meta',
  mistral: 'Mistral',
  openrouter: 'OpenRouter',
};

const OPAQUE_PREFIX_RE = /[[\]{}"'\s]/;

function normalizeVendorLabel(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return EXACT_VENDOR_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

/** Extract provider label from opaque JSON tuple IDs (e.g. DSH `["openrouter","openai/gpt-5"]`). */
function parseOpaqueTupleProvider(id: string): string | undefined {
  if (!id.startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(id);
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].trim()) {
      return normalizeVendorLabel(parsed[0]);
    }
  } catch {
    // Malformed bracketed string: fall back safely without slicing at '/'.
  }
  return undefined;
}

export function inferModelVendor(id: string, fallbackVendor?: string): string | undefined {
  const trimmed = id.trim();
  if (!trimmed) return fallbackVendor;
  if (trimmed.startsWith('[')) {
    return parseOpaqueTupleProvider(trimmed) ?? fallbackVendor;
  }
  if (trimmed.startsWith('{')) {
    return fallbackVendor;
  }
  const slash = trimmed.indexOf('/');
  const prefix = slash > 0 ? trimmed.slice(0, slash) : trimmed;
  if (slash > 0 && OPAQUE_PREFIX_RE.test(prefix)) {
    return fallbackVendor;
  }
  for (const [pattern, label] of KNOWN_VENDORS) {
    if (pattern.test(prefix) || (slash <= 0 && pattern.test(trimmed))) return label;
  }
  if (slash > 0 && prefix.trim()) return normalizeVendorLabel(prefix);
  return fallbackVendor;
}

function validEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 1000;
}

function findConfigOption(options: readonly AcpConfigOption[] | undefined, category: string, fallbackIds: readonly string[]): AcpConfigOption | undefined {
  if (!options?.length) return undefined;
  return options.find(opt => opt.category === category)
    ?? options.find(opt => fallbackIds.includes(opt.id));
}

interface FlattenedConfigOption {
  value: string;
  name?: string;
  description?: string;
  groupId?: string;
  groupName?: string;
}

/** Flatten both flat (`SessionConfigSelectOption[]`) and grouped (`SessionConfigSelectGroup[]`) ACP config options. */
function flattenConfigOptions(entries?: readonly AcpConfigOptionEntry[]): FlattenedConfigOption[] {
  if (!entries?.length) return [];
  const out: FlattenedConfigOption[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if ('options' in entry && Array.isArray(entry.options)) {
      const groupId = typeof entry.group === 'string' ? entry.group.trim() : undefined;
      const groupName = typeof entry.name === 'string' ? entry.name.trim() : undefined;
      for (const child of entry.options) {
        if (!child || typeof child !== 'object' || typeof child.value !== 'string') continue;
        out.push({
          value: child.value,
          name: child.name,
          description: child.description,
          groupId,
          groupName,
        });
      }
      continue;
    }
    if ('value' in entry && typeof entry.value === 'string') {
      out.push({
        value: entry.value,
        name: entry.name,
        description: entry.description,
      });
    }
  }
  return out;
}

const KNOWN_EFFORT_SUFFIXES: readonly ReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Derive per-model verified efforts from legacy `availableModels` variant suffixes (e.g. `claude-opus-5-5-high`). */
function verifiedEffortsFromAvailableModels(
  baseIds: readonly string[],
  availableModels: readonly AcpAvailableModel[] | undefined,
  knownEfforts: readonly ReasoningEffort[],
): Map<string, ReasoningEffort[]> {
  const out = new Map<string, ReasoningEffort[]>();
  if (!availableModels?.length || !baseIds.length) return out;
  const order = [...new Set([...knownEfforts, ...KNOWN_EFFORT_SUFFIXES])];
  const availableIds = new Set(availableModels.map(item => item.modelId?.trim()).filter((id): id is string => Boolean(id)));
  for (const baseId of baseIds) {
    const matched = order.filter(effort => availableIds.has(`${baseId}-${effort}`));
    if (matched.length > 0) out.set(baseId, matched);
  }
  return out;
}

/** Extract normalized Vonvon ModelInfo[] from ACP session/new configOptions or legacy models payload. */
export function extractAcpModels(
  session: Pick<AcpSessionNewResult, 'configOptions' | 'models'>,
  fallbackVendor?: string,
): AcpCatalogState {
  const modelOpt = findConfigOption(session.configOptions, 'model', ['model', 'models']);
  const thoughtOpt = findConfigOption(session.configOptions, 'thought_level', ['thought_level', 'reasoning_effort', 'effort', 'thinking']);
  const modeOpt = findConfigOption(session.configOptions, 'mode', ['mode']);
  const currentMode = modeOpt?.currentValue?.trim() || undefined;

  const flattenedEfforts = flattenConfigOptions(thoughtOpt?.options);
  const supportedEfforts = flattenedEfforts
    .map(opt => opt.value)
    .filter(validEffort);
  const currentThoughtLevel = validEffort(thoughtOpt?.currentValue) ? thoughtOpt.currentValue : undefined;
  const activeDefaultEffort: ReasoningEffort = currentThoughtLevel
    ?? (supportedEfforts.includes('medium') ? 'medium' : supportedEfforts[0] ?? 'medium');

  const models: ModelInfo[] = [];
  const flattenedModels = flattenConfigOptions(modelOpt?.options);
  let activeModelId: string | undefined;
  if (flattenedModels.length) {
    const currentId = modelOpt?.currentValue?.trim() || undefined;
    activeModelId = currentId ?? flattenedModels[0]?.value.trim();
    const baseIds = flattenedModels.map(opt => opt.value.trim()).filter(Boolean);
    const verifiedByModel = verifiedEffortsFromAvailableModels(baseIds, session.models?.availableModels, supportedEfforts);
    for (let i = 0; i < flattenedModels.length; i++) {
      const opt = flattenedModels[i]!;
      const id = opt.value.trim();
      if (!id) continue;
      const isCurrent = currentId ? id === currentId : i === 0;
      const modelEfforts = isCurrent
        ? [...supportedEfforts]
        : [...(verifiedByModel.get(id) ?? [])];
      const modelDefaultEffort: ReasoningEffort = isCurrent
        ? activeDefaultEffort
        : (modelEfforts.includes('medium') ? 'medium' : modelEfforts[0] ?? 'medium');
      const explicitGroupVendor = normalizeVendorLabel(opt.groupName) ?? normalizeVendorLabel(opt.groupId);
      models.push({
        id,
        displayName: opt.name?.trim() || id,
        description: opt.description?.trim() ?? '',
        supportedEfforts: modelEfforts,
        defaultEffort: modelDefaultEffort,
        isDefault: isCurrent,
        hidden: false,
        vendor: explicitGroupVendor ?? inferModelVendor(id, fallbackVendor),
      });
    }
  } else if (session.models?.availableModels?.length) {
    const currentId = session.models.currentModelId?.trim() || undefined;
    activeModelId = currentId ?? session.models.availableModels[0]?.modelId?.trim();
    for (let i = 0; i < session.models.availableModels.length; i++) {
      const raw = session.models.availableModels[i]!;
      const id = raw.modelId?.trim();
      if (!id) continue;
      const isCurrent = currentId ? id === currentId : i === 0;
      models.push({
        id,
        displayName: raw.name?.trim() || id,
        description: raw.description?.trim() ?? '',
        supportedEfforts: isCurrent ? [...supportedEfforts] : [],
        defaultEffort: isCurrent ? activeDefaultEffort : 'medium',
        isDefault: isCurrent,
        hidden: false,
        vendor: inferModelVendor(id, fallbackVendor),
      });
    }
  }

  if (models.length && !models.some(m => m.isDefault)) {
    models[0]!.isDefault = true;
  }

  return {
    models,
    configOptionIds: {
      ...(modelOpt?.id ? { model: modelOpt.id } : {}),
      ...(thoughtOpt?.id ? { thoughtLevel: thoughtOpt.id } : {}),
      ...(modeOpt?.id ? { mode: modeOpt.id } : {}),
    },
    ...(currentMode ? { currentMode } : {}),
    ...(activeModelId ? { currentModelId: activeModelId } : {}),
    supportedEfforts,
    ...(currentThoughtLevel ? { currentThoughtLevel } : {}),
  };
}

function jsonRpcErrorCode(error: unknown): number | undefined {
  if (error instanceof JsonRpcError) return error.code;
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'number') {
    return (error as { code: number }).code;
  }
  return undefined;
}

export function isAcpAuthError(error: unknown, message: string): boolean {
  const code = jsonRpcErrorCode(error);
  if (code === -32000 || code === 401) return true;
  return /401|unauthor|not.?logged.?in|login|sign.?in|authenticat|auth.?required|credential|api.?key|token.*(expired|invalid|missing)/i.test(message);
}

function isTransientInternalError(error: unknown, message: string): boolean {
  const code = jsonRpcErrorCode(error);
  if (code === -32603) return true;
  return /-32603|internal error|still starting|initializing/i.test(message);
}

/** Format a single-line internal diagnostic for local daemon logs only. Never expose directly to WebUI. */
export function sanitizeAcpError(error: unknown, stderr?: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const first = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '';
  const extra = stderr?.split(/\r?\n/).map(s => s.trim()).find(l => l && !first.includes(l));
  const combined = first || extra || 'Provider 探测失败';
  return combined.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 240);
}

/** Closed-set sanitized user-facing ACP error; safe to return to WebUI RPC callers. */
export class AcpPublicError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AcpPublicError';
  }
}

/** Map arbitrary ACP provider/stderr errors to a closed set of stable, sanitized user-facing messages. */
export function publicAcpError(
  spec: Pick<AcpProviderSpec, 'displayName' | 'authHint'>,
  error: unknown,
  stderr?: string,
  phase: 'probe' | 'session' = 'probe',
): string {
  if (error instanceof AcpPublicError) return error.message;
  const diag = sanitizeAcpError(error, stderr);
  if (isAcpAuthError(error, diag)) return spec.authHint;
  if (/timed?\s*out/i.test(diag)) return `连接 ${spec.displayName} 超时，请稍后重试。`;
  if (/ENOENT|EACCES|EPERM|\bspawn\b/i.test(diag)) {
    return `无法启动 ${spec.displayName} 可执行文件，请检查 Provider 路径设置。`;
  }
  if (/exited?\s+with\s+code|process\s+exited|closed\s+unexpectedly|EPIPE|broken\s+pipe/i.test(diag)) {
    return phase === 'session'
      ? `${spec.displayName} 进程意外退出，请稍后重试。`
      : `${spec.displayName} 启动失败，请检查本机配置或日志后重试。`;
  }
  return phase === 'session'
    ? `${spec.displayName} 会话执行失败，请稍后重试。`
    : `暂时无法读取 ${spec.displayName} 的实时模型列表，请检查本机配置或登录后重试。`;
}

export function acpCatalogCacheKey(spec: AcpProviderSpec, bin: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = homedir();
  const files = spec.configFiles?.(home, env) ?? [];
  return JSON.stringify([
    spec.id,
    bin,
    fileFingerprint(bin),
    ...files.map(file => [file, fileFingerprint(file)]),
  ]);
}

export async function discoverAcpModels(
  spec: AcpProviderSpec,
  bin: string,
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<AcpCatalogState> {
  const cwd = opts.cwd ?? homedir();
  const maxAttempts = 1 + (spec.modelListRetries ?? 0);
  let lastError: unknown;
  let lastStderr = '';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const client = new AcpClient({
      bin,
      args: spec.acpArgs,
      cwd,
      providerName: spec.displayName,
      env: spec.extraEnv ? { ...spec.extraEnv } : undefined,
      quietOutput: true,
      initializeTimeoutMs: DISCOVERY_TIMEOUT_MS,
      onPermissionRequest: denyAllPermissionOutcome,
    });
    let sessionId: string | undefined;
    try {
      await client.connect();
      const session = await client.request<AcpSessionNewResult>('session/new', {
        cwd,
        mcpServers: [],
      }, DISCOVERY_TIMEOUT_MS);
      sessionId = session?.sessionId;
      const extracted = extractAcpModels(session ?? { sessionId: '' }, spec.vendor);
      if (extracted.models.length > 0) {
        if (sessionId && extracted.configOptionIds.model && extracted.models.length > 1) {
          await probeAcpModelEfforts(client, sessionId, extracted.configOptionIds.model, extracted, spec.vendor);
        }
        return extracted;
      }
      // Some servers do not populate models in session/new; try native CLI list command if configured.
      if (spec.cliListModelsArgs && spec.parseCliModels) {
        const cliModels = await probeCliModels(spec, bin, cwd);
        if (cliModels.length > 0) {
          return { models: cliModels, configOptionIds: extracted.configOptionIds };
        }
      }
      return extracted;
    } catch (error) {
      lastError = error;
      lastStderr = client.recentStderr();
      const diag = sanitizeAcpError(error, lastStderr);
      if (isAcpAuthError(error, diag)) {
        log.warn('agent', 'acp-discovery-auth-error', { backend: spec.id, error: diag, code: jsonRpcErrorCode(error) });
        return { models: [], configOptionIds: {}, authError: spec.authHint };
      }
      if (attempt + 1 < maxAttempts && isTransientInternalError(error, diag)) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
        continue;
      }
      break;
    } finally {
      if (sessionId && !client.exited) {
        try {
          if (client.agentCapabilities.sessionCapabilities?.delete) {
            await client.request('session/delete', { sessionId }, 3_000);
          } else if (client.agentCapabilities.sessionCapabilities?.close) {
            await client.request('session/close', { sessionId }, 3_000);
          }
        } catch { /* best-effort cleanup */ }
      }
      await client.close(2_000).catch(err => log.fail('agent', err, { phase: 'acp-discovery-close', backend: spec.id }));
    }
  }

  // Fallback to native CLI models list if ACP session/new failed for non-auth reasons and CLI command is available.
  if (spec.cliListModelsArgs && spec.parseCliModels) {
    try {
      const cliModels = await probeCliModels(spec, bin, cwd);
      if (cliModels.length > 0) {
        return { models: cliModels, configOptionIds: {} };
      }
    } catch { /* preserve original error */ }
  }

  log.fail('agent', lastError ?? new Error('ACP discovery failed'), {
    backend: spec.id,
    phase: 'acp-discover-models',
    diagnostic: sanitizeAcpError(lastError, lastStderr),
  });
  throw new AcpPublicError(publicAcpError(spec, lastError, lastStderr, 'probe'), { cause: lastError });
}

async function probeAcpModelEfforts(
  client: AcpClient,
  sessionId: string,
  modelConfigId: string,
  state: AcpCatalogState,
  fallbackVendor?: string,
): Promise<void> {
  const deadline = Date.now() + EFFORT_PROBE_BUDGET_MS;
  let probed = 0;
  for (const model of state.models) {
    if (model.id === state.currentModelId) continue;
    if (probed >= MAX_EFFORT_PROBE_MODELS || Date.now() >= deadline) break;
    probed += 1;
    const remaining = Math.min(EFFORT_PROBE_STEP_TIMEOUT_MS, Math.max(500, deadline - Date.now()));
    try {
      const reply = await client.request<AcpSetConfigOptionResult | undefined>('session/set_config_option', {
        sessionId,
        configId: modelConfigId,
        value: model.id,
      }, remaining);
      if (!reply?.configOptions?.length) continue;
      const next = extractAcpModels({ configOptions: reply.configOptions }, fallbackVendor);
      if (next.currentModelId && next.currentModelId !== model.id) continue;
      const efforts = next.supportedEfforts ?? [];
      model.supportedEfforts = [...efforts];
      if (efforts.length > 0) {
        model.defaultEffort = next.currentThoughtLevel && efforts.includes(next.currentThoughtLevel)
          ? next.currentThoughtLevel
          : (efforts.includes('medium') ? 'medium' : efforts[0]!);
      }
    } catch {
      // Best-effort per model: keep already extracted metadata if a server rejects switching during discovery.
    }
  }
}

async function probeCliModels(spec: AcpProviderSpec, bin: string, cwd: string): Promise<ModelInfo[]> {
  if (!spec.cliListModelsArgs || !spec.parseCliModels) return [];
  const raw = await runSetupChild(bin, [...spec.cliListModelsArgs], {
    cwd,
    env: acpChildEnv(bin),
    signal: new AbortController().signal,
    timeoutMs: 12_000,
  });
  const parsed = spec.parseCliModels(raw);
  return parsed.map((item, idx) => ({
    id: item.id,
    displayName: item.displayName || item.id,
    description: item.description ?? '',
    supportedEfforts: [],
    defaultEffort: 'medium',
    isDefault: idx === 0,
    hidden: false,
    vendor: inferModelVendor(item.id, item.vendor ?? spec.vendor),
  }));
}
