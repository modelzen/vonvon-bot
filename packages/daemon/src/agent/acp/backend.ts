import { homedir } from 'node:os';
import { log } from '../../core/logger';
import type {
  AgentBackend,
  AgentCapabilities,
  AgentThread,
  BackendLogin,
  BackendProbe,
  GenerateSessionTitleOptions,
  JudgeCall,
  JudgeCallOutput,
  ModelInfo,
  PermissionMode,
  ResumeThreadOptions,
  StartThreadOptions,
  ThreadHistory,
  ThreadSummary,
} from '../types';
import { AcpClient, allowOncePermissionOutcome, denyAllPermissionOutcome } from './client';
import { runAcpJudge } from './judge-process';
import { acpVersionAsync, resolveAcpBinary, type AcpBinaryResolution } from './locate';
import { acpCatalogCacheKey, discoverAcpModels, extractAcpModels, sanitizeAcpError } from './models';
import { AcpThread } from './thread';
import type {
  AcpConfigOption,
  AcpPromptResult,
  AcpProviderSpec,
  AcpSessionListItem,
  AcpSessionNewResult,
  AcpSessionUpdateParams,
} from './types';

interface ModelCacheEntry {
  key: string;
  refresh: boolean;
  models?: ModelInfo[];
  configOptionIds?: { model?: string; thoughtLevel?: string };
  lastError?: string;
  authError?: string;
  flight?: Promise<ModelInfo[]>;
}

const modelCaches = new Map<string, ModelCacheEntry>();
const loginCaches = new Map<string, { key: string; value: BackendLogin; observedAt: number }>();

const LOGIN_CACHE_TTL_MS = 60_000;
const TITLE_TIMEOUT_MS = 25_000;

function parseGeneratedTitle(text: string): string | undefined {
  const clean = text.trim();
  if (!clean) return undefined;
  try {
    const parsed = JSON.parse(clean) as { title?: unknown };
    if (typeof parsed.title === 'string') return parsed.title.trim() || undefined;
  } catch { /* plain text title fallback */ }
  const firstLine = clean.split(/\r?\n/).map(s => s.trim()).find(Boolean);
  return firstLine ? firstLine.replace(/^["'`《「]+|["'`》」]+$/g, '').slice(0, 36) : undefined;
}

export interface AcpBackendDeps {
  resolveBinary?: () => AcpBinaryResolution;
  probeVersion?: (bin: string, opts?: { force?: boolean }) => Promise<string | null>;
}

export class AcpAgentBackend implements AgentBackend {
  readonly id: string;
  readonly displayName: string;
  readonly supportedModes: readonly PermissionMode[];
  readonly capabilities: AgentCapabilities = {
    goal: false,
    steer: false,
    compact: false,
    resume: true,
    approvals: false,
  };

  private readonly resolveBinary: () => AcpBinaryResolution;
  private readonly probeVersion: (bin: string, opts?: { force?: boolean }) => Promise<string | null>;

  constructor(readonly spec: AcpProviderSpec, deps: AcpBackendDeps = {}) {
    this.id = spec.id;
    this.displayName = spec.displayName;
    this.supportedModes = spec.supportedModes;
    this.resolveBinary = deps.resolveBinary ?? (() => resolveAcpBinary(spec));
    this.probeVersion = deps.probeVersion ?? ((bin, opts) => acpVersionAsync(bin, spec.versionArgs, opts));
  }

  fullAccessOnly(): string | undefined {
    if (this.supportedModes.length === 1 && this.supportedModes[0] === 'full') {
      return `${this.displayName} 暂不支持系统级沙箱隔离，仅开放「完全访问」权限。`;
    }
    return undefined;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.doctor()).ok;
  }

  async doctor(opts?: { force?: boolean; permissions?: boolean }): Promise<BackendProbe> {
    const resolution = this.resolveBinary();
    if (!resolution.executable) {
      return {
        ok: false,
        version: null,
        installable: false,
        depState: 'external-missing',
        hint: resolution.source === 'explicit'
          ? `指定的 ${this.displayName} 可执行文件不存在或不可执行，请检查 Provider 路径设置。`
          : this.spec.installHint,
      };
    }
    const version = await this.probeVersion(resolution.executable, { force: opts?.force });
    return {
      ok: true,
      version,
      location: resolution.executable,
      installable: false,
      depState: 'installed',
      hint: this.spec.authHint,
    };
  }

  async loginStatus(opts?: { refresh?: boolean }): Promise<BackendLogin> {
    const resolution = this.resolveBinary();
    if (!resolution.executable) {
      return { state: 'unknown', message: this.spec.installHint };
    }
    const key = acpCatalogCacheKey(this.spec, resolution.executable);
    const cached = loginCaches.get(this.id);
    if (!opts?.refresh && cached && cached.key === key && Date.now() - cached.observedAt < LOGIN_CACHE_TTL_MS) {
      return cached.value;
    }
    // Re-use already discovered models when fresh and not forcing refresh
    const modelEntry = modelCaches.get(this.id);
    if (!opts?.refresh && modelEntry?.key === key) {
      if (modelEntry.models?.length) {
        const value: BackendLogin = { state: 'signedIn', message: `已读取本机 ${this.displayName} 配置与模型目录。` };
        loginCaches.set(this.id, { key, value, observedAt: Date.now() });
        return value;
      }
      if (modelEntry.authError) {
        const value: BackendLogin = { state: 'signedOut', message: `${this.spec.authHint}（${modelEntry.authError}）` };
        loginCaches.set(this.id, { key, value, observedAt: Date.now() });
        return value;
      }
    }

    try {
      const models = await this.listModels({ refresh: opts?.refresh });
      const latestEntry = modelCaches.get(this.id);
      const value: BackendLogin = models.length > 0
        ? { state: 'signedIn', message: `已读取本机 ${this.displayName} 配置（${models.length} 个模型）。` }
        : latestEntry?.authError
          ? { state: 'signedOut', message: `${this.spec.authHint}（${latestEntry.authError}）` }
          : { state: 'unknown', message: latestEntry?.lastError || this.spec.authHint };
      loginCaches.set(this.id, { key, value, observedAt: Date.now() });
      return value;
    } catch (error) {
      const msg = sanitizeAcpError(error);
      const value: BackendLogin = { state: 'unknown', message: msg };
      loginCaches.set(this.id, { key, value, observedAt: Date.now() });
      return value;
    }
  }

  lastModelError(): string | undefined {
    const entry = modelCaches.get(this.id);
    return entry?.authError ?? entry?.lastError;
  }

  peekModels(): ModelInfo[] | undefined {
    const resolution = this.resolveBinary();
    if (!resolution.executable) return undefined;
    const entry = modelCaches.get(this.id);
    const key = acpCatalogCacheKey(this.spec, resolution.executable);
    return entry?.key === key && entry.models?.length ? entry.models : undefined;
  }

  async listModels(opts: { refresh?: boolean } = {}): Promise<ModelInfo[]> {
    const resolution = this.resolveBinary();
    if (!resolution.executable) {
      modelCaches.set(this.id, { key: '', refresh: false, lastError: this.spec.installHint });
      return [];
    }
    const bin = resolution.executable;
    const key = acpCatalogCacheKey(this.spec, bin);
    const existing = modelCaches.get(this.id);
    if (existing?.key === key) {
      if (existing.flight && (!opts.refresh || existing.refresh)) return existing.flight;
      if (!opts.refresh && existing.models?.length) return existing.models;
    }

    const entry: ModelCacheEntry = { key, refresh: opts.refresh === true };
    modelCaches.set(this.id, entry);
    entry.flight = discoverAcpModels(this.spec, bin)
      .then(result => {
        if (modelCaches.get(this.id) !== entry) return result.models;
        entry.configOptionIds = result.configOptionIds;
        if (result.authError) {
          entry.authError = result.authError;
          entry.lastError = `${this.spec.authHint}（${result.authError}）`;
          entry.models = undefined;
          return [];
        }
        if (!result.models.length) {
          entry.lastError = `${this.displayName} 未返回可用模型，请检查本机配置或登录后重试。`;
          entry.models = undefined;
          return [];
        }
        entry.models = result.models;
        entry.lastError = undefined;
        entry.authError = undefined;
        return result.models;
      })
      .catch(error => {
        const msg = sanitizeAcpError(error);
        log.fail('agent', error, { backend: this.id, phase: 'acp-listModels' });
        if (modelCaches.get(this.id) === entry) {
          entry.lastError = msg;
          entry.models = undefined;
        }
        return [];
      })
      .finally(() => {
        entry.flight = undefined;
      });
    return entry.flight;
  }

  private assertModeSupported(mode?: PermissionMode): void {
    const effective = mode ?? 'full';
    if (!this.supportedModes.includes(effective)) {
      throw new Error(`${this.displayName} 暂不支持系统级沙箱隔离，仅可在「完全访问」权限下运行。`);
    }
  }

  private launchArgs(): string[] {
    return [...this.spec.acpArgs, ...(this.spec.fullAccessArgs ?? [])];
  }

  private rememberObservedConfigOptions(bin: string, configOptions: AcpConfigOption[]): void {
    const extracted = extractAcpModels({ configOptions }, this.spec.vendor);
    if (!extracted.models.length) return;
    const key = acpCatalogCacheKey(this.spec, bin);
    modelCaches.set(this.id, {
      key,
      refresh: false,
      models: extracted.models,
      configOptionIds: extracted.configOptionIds,
    });
  }

  async startThread(opts: StartThreadOptions): Promise<AgentThread> {
    this.assertModeSupported(opts.mode);
    const bin = this.resolveBinary().executable;
    if (!bin) throw new Error(this.spec.installHint);

    const client = new AcpClient({
      bin,
      args: this.launchArgs(),
      cwd: opts.cwd,
      providerName: this.displayName,
      env: { ...(this.spec.extraEnv ?? {}), ...(opts.profile?.env ?? {}) },
      onPermissionRequest: allowOncePermissionOutcome,
    });
    try {
      await client.connect();
      const session = await client.request<AcpSessionNewResult>('session/new', {
        cwd: opts.cwd,
        mcpServers: [],
      }, 25_000);
      if (!session?.sessionId) throw new Error(`${this.displayName} 未返回会话 ID`);
      const extracted = extractAcpModels(session, this.spec.vendor);
      if (session.configOptions?.length) {
        this.rememberObservedConfigOptions(bin, session.configOptions);
      }

      const appliedModel = await this.applyInitialConfig(client, session.sessionId, extracted.configOptionIds, opts.model, opts.effort);
      return new AcpThread({
        spec: this.spec,
        client,
        sessionId: session.sessionId,
        configOptionIds: extracted.configOptionIds,
        currentModel: appliedModel.model,
        currentEffort: appliedModel.effort,
        pendingInstructions: opts.profile?.instructions,
        onConfigOptionsObserved: options => this.rememberObservedConfigOptions(bin, options),
      });
    } catch (error) {
      await client.close(2_000).catch(() => undefined);
      throw new Error(sanitizeAcpError(error, client.recentStderr()));
    }
  }

  async resumeThread(opts: ResumeThreadOptions): Promise<AgentThread> {
    this.assertModeSupported(opts.mode);
    const bin = this.resolveBinary().executable;
    if (!bin) throw new Error(this.spec.installHint);

    const client = new AcpClient({
      bin,
      args: this.launchArgs(),
      cwd: opts.cwd,
      providerName: this.displayName,
      env: { ...(this.spec.extraEnv ?? {}), ...(opts.profile?.env ?? {}) },
      onPermissionRequest: allowOncePermissionOutcome,
    });
    try {
      await client.connect();
      const caps = client.agentCapabilities;
      let session: Partial<AcpSessionNewResult> = {};
      if (caps.loadSession || caps.sessionCapabilities?.load) {
        session = await client.request<Partial<AcpSessionNewResult>>('session/load', {
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          mcpServers: [],
        }, 25_000);
      } else if (caps.sessionCapabilities?.resume) {
        session = await client.request<Partial<AcpSessionNewResult>>('session/resume', {
          sessionId: opts.sessionId,
          cwd: opts.cwd,
        }, 25_000);
      } else {
        throw new Error(`${this.displayName} 暂不支持恢复已有会话`);
      }
      const extracted = extractAcpModels(session, this.spec.vendor);
      if (session.configOptions?.length) {
        this.rememberObservedConfigOptions(bin, session.configOptions);
      }
      const cachedConfigIds = modelCaches.get(this.id)?.configOptionIds ?? {};
      const configOptionIds = { ...cachedConfigIds, ...extracted.configOptionIds };
      const applied = await this.applyInitialConfig(client, opts.sessionId, configOptionIds, opts.model, opts.effort);
      return new AcpThread({
        spec: this.spec,
        client,
        sessionId: opts.sessionId,
        configOptionIds,
        currentModel: applied.model,
        currentEffort: applied.effort,
        onConfigOptionsObserved: options => this.rememberObservedConfigOptions(bin, options),
      });
    } catch (error) {
      await client.close(2_000).catch(() => undefined);
      throw new Error(sanitizeAcpError(error, client.recentStderr()));
    }
  }

  private async applyInitialConfig(
    client: AcpClient,
    sessionId: string,
    configOptionIds: { model?: string; thoughtLevel?: string },
    model?: string,
    effort?: string,
  ): Promise<{ model?: string; effort?: string }> {
    let appliedModel: string | undefined;
    let appliedEffort: string | undefined;
    if (model) {
      if (configOptionIds.model) {
        await client.request('session/set_config_option', {
          sessionId,
          configId: configOptionIds.model,
          value: model,
        }, 10_000);
      } else {
        await client.request('session/set_model', {
          sessionId,
          modelId: model,
        }, 10_000);
      }
      appliedModel = model;
    }
    if (effort && configOptionIds.thoughtLevel) {
      await client.request('session/set_config_option', {
        sessionId,
        configId: configOptionIds.thoughtLevel,
        value: effort,
      }, 10_000).then(() => { appliedEffort = effort; }).catch(err => {
        log.warn('agent', 'acp-initial-effort-failed', { backend: this.id, effort, error: sanitizeAcpError(err) });
      });
    }
    return { model: appliedModel, effort: appliedEffort };
  }

  async listThreads(cwd: string, limit = 15): Promise<ThreadSummary[]> {
    const bin = this.resolveBinary().executable;
    if (!bin) return [];
    const client = new AcpClient({
      bin,
      args: this.spec.acpArgs,
      cwd,
      providerName: this.displayName,
      env: this.spec.extraEnv ? { ...this.spec.extraEnv } : undefined,
      quietOutput: true,
      onPermissionRequest: denyAllPermissionOutcome,
    });
    try {
      await client.connect();
      if (!client.agentCapabilities.sessionCapabilities?.list) return [];
      const reply = await client.request<{ sessions?: AcpSessionListItem[] }>('session/list', { cwd }, 10_000);
      const items = Array.isArray(reply?.sessions) ? reply.sessions : [];
      return items
        .map(item => {
          const updatedAt = item.updatedAt ? Math.floor(Date.parse(item.updatedAt) / 1000) : Math.floor(Date.now() / 1000);
          const createdAt = item.createdAt ? Math.floor(Date.parse(item.createdAt) / 1000) : updatedAt;
          return {
            sessionId: item.sessionId,
            preview: item.title || item.sessionId,
            ...(item.title ? { name: item.title } : {}),
            createdAt: Number.isFinite(createdAt) ? createdAt : 0,
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
          };
        })
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit);
    } catch (err) {
      log.fail('agent', err, { backend: this.id, phase: 'acp-listThreads' });
      return [];
    } finally {
      await client.close(2_000).catch(() => undefined);
    }
  }

  async readHistory(_cwd: string, _sessionId: string, _maxTurns = 10): Promise<ThreadHistory> {
    return { turns: [], totalTurns: 0 };
  }

  async generateSessionTitle(opts: GenerateSessionTitleOptions): Promise<string | undefined> {
    const bin = this.resolveBinary().executable;
    if (!bin) throw new Error(this.spec.installHint);
    const client = new AcpClient({
      bin,
      args: this.spec.acpArgs,
      cwd: opts.cwd || homedir(),
      providerName: `${this.displayName} Title`,
      env: this.spec.extraEnv ? { ...this.spec.extraEnv } : undefined,
      quietOutput: true,
      initializeTimeoutMs: TITLE_TIMEOUT_MS,
      onPermissionRequest: denyAllPermissionOutcome,
    });
    let sessionId: string | undefined;
    try {
      await client.connect();
      const session = await client.request<AcpSessionNewResult>('session/new', {
        cwd: opts.cwd || homedir(),
        mcpServers: [],
      }, TITLE_TIMEOUT_MS);
      sessionId = session?.sessionId;
      if (!sessionId) return undefined;
      const extracted = extractAcpModels(session, this.spec.vendor);
      await this.applyInitialConfig(client, sessionId, extracted.configOptionIds, opts.model, opts.effort);
      const chunks: string[] = [];
      const unsub = client.onSessionUpdate((params: AcpSessionUpdateParams) => {
        if (params.sessionId && params.sessionId !== sessionId) return;
        const update = params.update;
        if (!update || update.sessionUpdate !== 'agent_message_chunk') return;
        const content = update.content as { text?: unknown } | undefined;
        if (typeof content?.text === 'string') chunks.push(content.text);
      });
      try {
        await client.request<AcpPromptResult>('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: opts.prompt }],
        }, TITLE_TIMEOUT_MS);
        return parseGeneratedTitle(chunks.join(''));
      } finally {
        unsub();
      }
    } finally {
      if (sessionId && !client.exited) {
        if (client.agentCapabilities.sessionCapabilities?.delete) {
          await client.request('session/delete', { sessionId }, 3_000).catch(() => undefined);
        } else if (client.agentCapabilities.sessionCapabilities?.close) {
          await client.request('session/close', { sessionId }, 3_000).catch(() => undefined);
        }
      }
      await client.close(2_000).catch(() => undefined);
    }
  }

  judge(call: JudgeCall): Promise<JudgeCallOutput> {
    return runAcpJudge(this.spec, call, () => this.resolveBinary().executable);
  }
}

export function clearAcpBackendCaches(id?: string): void {
  if (id) {
    modelCaches.delete(id);
    loginCaches.delete(id);
  } else {
    modelCaches.clear();
    loginCaches.clear();
  }
}
