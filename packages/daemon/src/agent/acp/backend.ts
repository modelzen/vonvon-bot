import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '../../core/logger';
import { antigravityTable, parseAntigravityNative } from '../permission/antigravity';
import { dshTable, parseDshNative, type DshNative } from '../permission/dsh';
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
import { acpCatalogCacheKey, AcpPublicError, discoverAcpModels, extractAcpModels, publicAcpError, sanitizeAcpError } from './models';
import { AcpThread } from './thread';
import type {
  AcpConfigOption,
  AcpPermissionOutcome,
  AcpPermissionRequestParams,
  AcpProviderSpec,
  AcpSessionListItem,
  AcpSessionNewResult,
  AcpSetConfigOptionResult,
} from './types';

interface ModelCacheEntry {
  key: string;
  refresh: boolean;
  models?: ModelInfo[];
  configOptionIds?: { model?: string; thoughtLevel?: string; mode?: string };
  lastError?: string;
  authError?: string;
  flight?: Promise<ModelInfo[]>;
}

interface PreparedSessionLaunch {
  args: string[];
  env: Record<string, string>;
  onPermissionRequest: (params: AcpPermissionRequestParams) => AcpPermissionOutcome | Promise<AcpPermissionOutcome>;
  desiredMode?: string;
  cleanup?: () => Promise<void>;
}

const modelCaches = new Map<string, ModelCacheEntry>();
const loginCaches = new Map<string, { key: string; value: BackendLogin; observedAt: number }>();

const LOGIN_CACHE_TTL_MS = 60_000;

export interface DshCordisPatchEntry {
  id: string;
  name: string;
  config?: Record<string, unknown>;
  disabled?: boolean;
}

/** Build a valid Cordis top-level YAML/JSON list patch file for DeepSeek Harness (`--patch`). */
export function buildDshPermissionPatchEntries(resolved: DshNative): DshCordisPatchEntry[] {
  const approvalPolicy = resolved.sandbox === 'danger-full-access' ? 'never' : 'ask';
  return [
    {
      id: 'sandbox-policy',
      name: '@deepseek-ai/dsh-sandbox-policy',
      config: { mode: resolved.sandbox },
    },
    {
      id: 'approval',
      name: '@deepseek-ai/dsh-user-approval',
      config: { policy: approvalPolicy },
    },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: true,
    },
    {
      id: 'tool-web',
      name: '@deepseek-ai/dsh-tool-web',
      disabled: !resolved.webTools,
    },
  ];
}

export function buildDshPermissionPatch(resolved: DshNative): string {
  return `${JSON.stringify(buildDshPermissionPatchEntries(resolved), null, 2)}\n`;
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
  readonly judge?: (call: JudgeCall) => Promise<JudgeCallOutput>;
  readonly generateSessionTitle?: (opts: GenerateSessionTitleOptions) => Promise<string | undefined>;

  constructor(readonly spec: AcpProviderSpec, deps: AcpBackendDeps = {}) {
    this.id = spec.id;
    this.displayName = spec.displayName;
    this.supportedModes = spec.supportedModes;
    this.resolveBinary = deps.resolveBinary ?? (() => resolveAcpBinary(spec));
    this.probeVersion = deps.probeVersion ?? ((bin, opts) => acpVersionAsync(bin, spec.versionArgs, opts));
    if (spec.toollessPolicy) {
      this.judge = (call: JudgeCall) => runAcpJudge(this.spec, call, () => this.resolveBinary().executable);
      this.generateSessionTitle = async (opts: GenerateSessionTitleOptions): Promise<string | undefined> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        timer.unref?.();
        try {
          const res = await runAcpJudge(
            this.spec,
            {
              cwd: opts.cwd,
              model: opts.model,
              effort: opts.effort,
              system: '根据下面的对话首句生成一个简短的会话标题。只输出纯文本标题本身，不要调用任何工具，不要加引号、前缀或解释。',
              input: opts.prompt,
              signal: controller.signal,
            },
            () => this.resolveBinary().executable,
          );
          return res.text.trim() || undefined;
        } finally {
          clearTimeout(timer);
        }
      };
    }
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
        const value: BackendLogin = { state: 'signedOut', message: this.spec.authHint };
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
          ? { state: 'signedOut', message: this.spec.authHint }
          : { state: 'unknown', message: latestEntry?.lastError || this.spec.authHint };
      loginCaches.set(this.id, { key, value, observedAt: Date.now() });
      return value;
    } catch (error) {
      log.fail('agent', error, { backend: this.id, phase: 'acp-loginStatus' });
      const value: BackendLogin = { state: 'unknown', message: publicAcpError(this.spec, error, undefined, 'probe') };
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
          entry.authError = this.spec.authHint;
          entry.lastError = this.spec.authHint;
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
        log.fail('agent', error, { backend: this.id, phase: 'acp-listModels' });
        if (modelCaches.get(this.id) === entry) {
          entry.lastError = publicAcpError(this.spec, error, undefined, 'probe');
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

  private async prepareSessionLaunch(
    mode: PermissionMode | undefined,
    native: Readonly<Record<string, unknown>> | undefined,
    profileEnv?: Record<string, string>,
  ): Promise<PreparedSessionLaunch> {
    const strategy = this.spec.permissionStrategy;
    if (strategy === 'antigravity-mode-sandbox') {
      const resolved = parseAntigravityNative(native ?? antigravityTable.expand(mode ?? 'full'));
      this.assertModeSupported(antigravityTable.effect(resolved).mode);
      if (resolved.mode === 'bypass') {
        return {
          args: [...this.spec.acpArgs, ...(this.spec.fullAccessArgs ?? [])],
          env: {
            ...(this.spec.extraEnv ?? {}),
            ...(this.spec.fullAccessEnv ?? {}),
            ...(profileEnv ?? {}),
          },
          onPermissionRequest: allowOncePermissionOutcome,
        };
      }
      return {
        args: [...this.spec.acpArgs, ...(resolved.sandbox ? ['--sandbox'] : [])],
        env: {
          ...(this.spec.extraEnv ?? {}),
          ...(profileEnv ?? {}),
        },
        onPermissionRequest: denyAllPermissionOutcome,
        desiredMode: resolved.mode,
      };
    }

    if (strategy === 'dsh-sandbox-patch') {
      const resolved = parseDshNative(native ?? dshTable.expand(mode ?? 'full'));
      this.assertModeSupported(dshTable.effect(resolved).mode);
      const rawDir = await mkdtemp(join(tmpdir(), 'vonvon-dsh-perm-'));
      if (process.platform !== 'win32') {
        await chmod(rawDir, 0o700).catch(() => undefined);
      }
      const scratchDir = await realpath(rawDir).catch(() => rawDir);
      let cleanupPromise: Promise<void> | undefined;
      const cleanup = () => {
        cleanupPromise ??= rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
        return cleanupPromise;
      };
      try {
        const patchPath = join(scratchDir, 'permission.patch.yml');
        const patchYaml = buildDshPermissionPatch(resolved);
        await writeFile(patchPath, patchYaml, { encoding: 'utf8', mode: 0o600 });
        return {
          args: [...this.spec.acpArgs, '--patch', patchPath],
          env: {
            ...(this.spec.extraEnv ?? {}),
            ...(profileEnv ?? {}),
            DSH_PERMISSION_MODE: resolved.sandbox,
          },
          onPermissionRequest: resolved.sandbox === 'danger-full-access'
            ? allowOncePermissionOutcome
            : denyAllPermissionOutcome,
          cleanup,
        };
      } catch (error) {
        await cleanup();
        throw error;
      }
    }

    this.assertModeSupported(mode);
    return {
      args: [...this.spec.acpArgs, ...(this.spec.fullAccessArgs ?? [])],
      env: {
        ...(this.spec.extraEnv ?? {}),
        ...(this.spec.fullAccessEnv ?? {}),
        ...(profileEnv ?? {}),
      },
      onPermissionRequest: allowOncePermissionOutcome,
    };
  }

  /**
   * Seed the shared model cache ONLY from a fresh unmodified `session/new` before any
   * per-session model/effort overrides are applied. Never clobber an already discovered catalog.
   */
  private seedCatalogFromFreshSession(bin: string, session: Pick<AcpSessionNewResult, 'configOptions' | 'models'>): void {
    const key = acpCatalogCacheKey(this.spec, bin);
    const existing = modelCaches.get(this.id);
    if (existing?.key === key && existing.models?.length) return;
    const extracted = extractAcpModels(session, this.spec.vendor);
    if (!extracted.models.length) return;
    modelCaches.set(this.id, {
      key,
      refresh: false,
      models: extracted.models,
      configOptionIds: extracted.configOptionIds,
    });
  }

  /**
   * Observe per-session configOptions updates WITHOUT mutating the shared catalog's `isDefault`
   * OR overwriting an already-discovered `defaultEffort` with a session's chosen effort.
   * Updates only verified `supportedEfforts` for the currently active model, and initializes
   * `defaultEffort` only on first observation after switching to a model whose efforts were unknown.
   */
  private observeSessionModelEfforts(
    bin: string,
    configOptions: AcpConfigOption[],
    allowInitialDefault = false,
  ): void {
    const key = acpCatalogCacheKey(this.spec, bin);
    const existing = modelCaches.get(this.id);
    if (!existing || existing.key !== key || !existing.models?.length) return;
    const extracted = extractAcpModels({ configOptions }, this.spec.vendor);
    const activeId = extracted.currentModelId;
    if (!activeId) return;
    const nextEfforts = extracted.supportedEfforts ?? [];
    const discoveredDefault = extracted.currentThoughtLevel
      ?? (nextEfforts.includes('medium') ? 'medium' : nextEfforts[0] ?? 'medium');
    existing.models = existing.models.map(model => {
      if (model.id !== activeId) return model;
      const keepExistingDefault = !allowInitialDefault || model.supportedEfforts.length > 0;
      return {
        ...model,
        supportedEfforts: [...nextEfforts],
        ...(keepExistingDefault ? {} : { defaultEffort: discoveredDefault }),
      };
    });
  }

  async startThread(opts: StartThreadOptions): Promise<AgentThread> {
    const bin = this.resolveBinary().executable;
    if (!bin) throw new Error(this.spec.installHint);
    const launch = await this.prepareSessionLaunch(opts.mode, opts.native, opts.profile?.env);

    const client = new AcpClient({
      bin,
      args: launch.args,
      cwd: opts.cwd,
      providerName: this.displayName,
      env: launch.env,
      onPermissionRequest: launch.onPermissionRequest,
    });
    if (launch.cleanup) {
      client.onExit(() => { void launch.cleanup?.(); });
    }
    try {
      await client.connect();
      const session = await client.request<AcpSessionNewResult>('session/new', {
        cwd: opts.cwd,
        mcpServers: [],
      }, 25_000);
      if (!session?.sessionId) throw new Error(`${this.displayName} 未返回会话 ID`);
      const extracted = extractAcpModels(session, this.spec.vendor);
      this.seedCatalogFromFreshSession(bin, session);

      const applied = await this.applyInitialConfig(
        client,
        session.sessionId,
        extracted.configOptionIds,
        extracted.supportedEfforts,
        launch.desiredMode,
        opts.model,
        opts.effort,
        (options, allowInitialDefault) => this.observeSessionModelEfforts(bin, options, allowInitialDefault),
      );
      return new AcpThread({
        spec: this.spec,
        client,
        sessionId: session.sessionId,
        configOptionIds: applied.configOptionIds,
        supportedEfforts: applied.supportedEfforts,
        currentModel: applied.model,
        currentEffort: applied.effort,
        pendingInstructions: opts.profile?.instructions,
        onConfigOptionsObserved: (options, allowInitialDefault) => this.observeSessionModelEfforts(bin, options, allowInitialDefault),
        onCloseCleanup: launch.cleanup,
      });
    } catch (error) {
      await client.close(2_000).catch(() => undefined);
      await launch.cleanup?.();
      log.fail('agent', error, { backend: this.id, phase: 'acp-startThread', diagnostic: sanitizeAcpError(error, client.recentStderr()) });
      throw new Error(publicAcpError(this.spec, error, client.recentStderr(), 'session'));
    }
  }

  async resumeThread(opts: ResumeThreadOptions): Promise<AgentThread> {
    const bin = this.resolveBinary().executable;
    if (!bin) throw new Error(this.spec.installHint);
    const launch = await this.prepareSessionLaunch(opts.mode, opts.native, opts.profile?.env);

    const client = new AcpClient({
      bin,
      args: launch.args,
      cwd: opts.cwd,
      providerName: this.displayName,
      env: launch.env,
      onPermissionRequest: launch.onPermissionRequest,
    });
    if (launch.cleanup) {
      client.onExit(() => { void launch.cleanup?.(); });
    }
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
        this.observeSessionModelEfforts(bin, session.configOptions);
      }
      const cachedConfigIds = modelCaches.get(this.id)?.configOptionIds ?? {};
      const initialConfigIds = session.configOptions?.length
        ? extracted.configOptionIds
        : { ...cachedConfigIds, ...extracted.configOptionIds };
      const initialSupportedEfforts = session.configOptions?.length ? extracted.supportedEfforts : undefined;
      const applied = await this.applyInitialConfig(
        client,
        opts.sessionId,
        initialConfigIds,
        initialSupportedEfforts,
        launch.desiredMode,
        opts.model,
        opts.effort,
        (options, allowInitialDefault) => this.observeSessionModelEfforts(bin, options, allowInitialDefault),
      );
      return new AcpThread({
        spec: this.spec,
        client,
        sessionId: opts.sessionId,
        configOptionIds: applied.configOptionIds,
        supportedEfforts: applied.supportedEfforts,
        currentModel: applied.model,
        currentEffort: applied.effort,
        onConfigOptionsObserved: (options, allowInitialDefault) => this.observeSessionModelEfforts(bin, options, allowInitialDefault),
        onCloseCleanup: launch.cleanup,
      });
    } catch (error) {
      await client.close(2_000).catch(() => undefined);
      await launch.cleanup?.();
      log.fail('agent', error, { backend: this.id, phase: 'acp-resumeThread', diagnostic: sanitizeAcpError(error, client.recentStderr()) });
      throw new Error(publicAcpError(this.spec, error, client.recentStderr(), 'session'));
    }
  }

  private async applyInitialConfig(
    client: AcpClient,
    sessionId: string,
    configOptionIds: { model?: string; thoughtLevel?: string; mode?: string },
    initialSupportedEfforts: string[] | undefined,
    desiredMode?: string,
    model?: string,
    effort?: string,
    onConfigOptionsObserved?: (options: AcpConfigOption[], allowInitialDefault?: boolean) => void,
  ): Promise<{
    model?: string;
    effort?: string;
    configOptionIds: { model?: string; thoughtLevel?: string; mode?: string };
    supportedEfforts?: string[];
  }> {
    let appliedModel: string | undefined;
    let appliedEffort: string | undefined;
    let effectiveConfigIds = { ...configOptionIds };
    let supportedEfforts = initialSupportedEfforts ? [...initialSupportedEfforts] : undefined;

    if (desiredMode) {
      try {
        if (effectiveConfigIds.mode) {
          const reply = await client.request<AcpSetConfigOptionResult | undefined>('session/set_config_option', {
            sessionId,
            configId: effectiveConfigIds.mode,
            value: desiredMode,
          }, 10_000);
          const refreshed = reply?.configOptions?.length
            ? extractAcpModels({ configOptions: reply.configOptions }, this.spec.vendor)
            : undefined;
          if (refreshed?.currentMode !== desiredMode) {
            throw new Error(`mode mismatch: expected ${desiredMode}, got ${refreshed?.currentMode ?? 'unset'}`);
          }
          effectiveConfigIds = {
            ...(refreshed.configOptionIds.model ?? effectiveConfigIds.model ? { model: refreshed.configOptionIds.model ?? effectiveConfigIds.model } : {}),
            ...(refreshed.configOptionIds.thoughtLevel ?? effectiveConfigIds.thoughtLevel ? { thoughtLevel: refreshed.configOptionIds.thoughtLevel ?? effectiveConfigIds.thoughtLevel } : {}),
            ...(refreshed.configOptionIds.mode ?? effectiveConfigIds.mode ? { mode: refreshed.configOptionIds.mode ?? effectiveConfigIds.mode } : {}),
          };
          if (refreshed.supportedEfforts?.length) supportedEfforts = refreshed.supportedEfforts;
        } else {
          await client.request('session/set_mode', {
            sessionId,
            modeId: desiredMode,
          }, 10_000);
        }
      } catch (err) {
        throw new AcpPublicError(`${this.displayName} 无法应用权限模式「${desiredMode}」，已拒绝启动会话。`, { cause: err });
      }
    }

    if (model) {
      if (effectiveConfigIds.model) {
        const reply = await client.request<AcpSetConfigOptionResult | undefined>('session/set_config_option', {
          sessionId,
          configId: effectiveConfigIds.model,
          value: model,
        }, 10_000);
        if (reply?.configOptions?.length) {
          const refreshed = extractAcpModels({ configOptions: reply.configOptions }, this.spec.vendor);
          effectiveConfigIds = {
            ...(refreshed.configOptionIds.model ?? effectiveConfigIds.model ? { model: refreshed.configOptionIds.model ?? effectiveConfigIds.model } : {}),
            ...(refreshed.configOptionIds.thoughtLevel ? { thoughtLevel: refreshed.configOptionIds.thoughtLevel } : {}),
            ...(refreshed.configOptionIds.mode ?? effectiveConfigIds.mode ? { mode: refreshed.configOptionIds.mode ?? effectiveConfigIds.mode } : {}),
          };
          supportedEfforts = refreshed.supportedEfforts;
          onConfigOptionsObserved?.(reply.configOptions, true);
        }
      } else {
        await client.request('session/set_model', {
          sessionId,
          modelId: model,
        }, 10_000);
      }
      appliedModel = model;
    }
    const effortSupported = !supportedEfforts || supportedEfforts.includes(effort ?? '');
    if (effort && effectiveConfigIds.thoughtLevel && effortSupported) {
      await client.request<AcpSetConfigOptionResult | undefined>('session/set_config_option', {
        sessionId,
        configId: effectiveConfigIds.thoughtLevel,
        value: effort,
      }, 10_000).then(reply => {
        appliedEffort = effort;
        if (reply?.configOptions?.length) {
          const refreshed = extractAcpModels({ configOptions: reply.configOptions }, this.spec.vendor);
          effectiveConfigIds = {
            ...(refreshed.configOptionIds.model ?? effectiveConfigIds.model ? { model: refreshed.configOptionIds.model ?? effectiveConfigIds.model } : {}),
            ...(refreshed.configOptionIds.thoughtLevel ? { thoughtLevel: refreshed.configOptionIds.thoughtLevel } : {}),
            ...(refreshed.configOptionIds.mode ?? effectiveConfigIds.mode ? { mode: refreshed.configOptionIds.mode ?? effectiveConfigIds.mode } : {}),
          };
          supportedEfforts = refreshed.supportedEfforts;
          onConfigOptionsObserved?.(reply.configOptions, false);
        }
      }).catch(err => {
        log.warn('agent', 'acp-initial-effort-failed', { backend: this.id, effort, error: sanitizeAcpError(err) });
      });
    }
    return { model: appliedModel, effort: appliedEffort, configOptionIds: effectiveConfigIds, supportedEfforts };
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
