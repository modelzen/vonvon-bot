import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { expandHome } from '../../platform/home-path';
import { REASONING_EFFORTS, type ModelInfo, type ReasoningEffort } from '../types';
import { inferModelVendor } from '../acp/models';
import { binFingerprint, withModelDiscoveryClient } from './client-pool';
import { codexVersionAsync } from './locate';

interface RawModel {
  id: string;
  model?: string;
  displayName?: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: ReasoningEffort }[];
  defaultReasoningEffort?: ReasoningEffort;
  serviceTiers?: { id: string; name: string; description: string }[];
  /** Older Codex catalogs predate serviceTiers. */
  additionalSpeedTiers?: string[];
}

interface ModelConfig {
  model?: string | null;
  model_reasoning_effort?: string | null;
  model_catalog_json?: string | null;
  model_provider?: string;
  model_providers?: Record<string, unknown>;
  profiles?: Record<string, { model?: string | null; model_reasoning_effort?: string | null } | undefined> | null;
  cli_auth_credentials_store?: string;
  features?: Record<string, boolean>;
}

type Requirements = { requirements?: { featureRequirements?: Record<string, boolean> | null } | null; supportsIndependentSpeedModes?: boolean };
type RemoteCatalog = { fetched_at: string; client_version: string; identity: string; models: { slug: string; service_tiers?: RawModel['serviceTiers']; additional_speed_tiers?: string[] }[] };
export const MODEL_CATALOG_TTL_MS = 300_000;

function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

function fileVersion(path: string): string {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  } catch { return 'missing'; }
}

/** Config/auth contents never enter the cache key or logs. A changed catalog
 * invalidates even when config.toml still points at the same file. */
export function codexModelCacheKey(bin: string, catalogPath?: string): string {
  const home = codexHome();
  return JSON.stringify([bin, binFingerprint(bin), home,
    fileVersion(join(home, 'config.toml')), fileVersion(join(home, 'auth.json')),
    fileVersion(join(home, 'requirements.toml')),
    process.env.ProgramData ? fileVersion(join(process.env.ProgramData, 'OpenAI', 'Codex', 'requirements.toml')) : '',
    catalogPath, catalogPath ? fileVersion(catalogPath) : '']);
}

export function codexRemoteCacheKey(): string {
  return fileVersion(join(codexHome(), 'models_cache.json'));
}

type Catalog = Awaited<ReturnType<typeof discoverCodexModels>>;
/** Process-wide metadata, shared by Provider details and the Bot's pickers.
 * Keep discovered model identities until explicit refresh or input changes.
 * Expired account evidence only removes speed tiers; it never starts a process. */
export function createCodexCatalogCache(discover: typeof discoverCodexModels = discoverCodexModels) {
  let cached: { bin: string; key: string; remote: string; value: Catalog } | undefined;
  let knownCatalogPath: string | undefined;
  let lastError: string | undefined;
  let flight: { bin: string; key: string; remote: string; refresh: boolean; promise: Promise<ModelInfo[]> } | undefined;
  const currentKey = (bin: string, catalogPath?: string) => codexModelCacheKey(bin, catalogPath);
  const peek = (bin: string): ModelInfo[] | undefined => {
    if (!cached || cached.bin !== bin || cached.key !== currentKey(bin, cached.value.catalogPath) || cached.remote !== codexRemoteCacheKey()) return;
    return cached.value.expiresAt > Date.now() ? cached.value.models : cached.value.models.map(({serviceTiers: _tiers, ...model}) => model);
  };
  const peekNote = (bin: string): string | undefined => {
    if (!cached || cached.bin !== bin || cached.key !== currentKey(bin, cached.value.catalogPath)) return undefined;
    return cached.value.note;
  };
  const peekError = (): string | undefined => lastError;
  return {
    peek,
    peekNote,
    peekError,
    async read(bin: string, refresh = false): Promise<ModelInfo[]> {
      const hit = peek(bin);
      if (!refresh && hit) return hit;
      const priorPath = knownCatalogPath;
      const key = currentKey(bin, priorPath);
      const remote = codexRemoteCacheKey();
      if (flight?.bin === bin && flight.key === key && flight.remote === remote) {
        if (!refresh || flight.refresh) return flight.promise;
        // A manual refresh starts now rather than waiting for a slow ordinary
        // discovery. Its result owns the cache even if the old read finishes last.
      }
      cached = undefined;
      const entry = { bin, key, remote, refresh, promise: Promise.resolve([] as ModelInfo[]) };
      entry.promise = (async () => {
        try {
          const value = await discover(bin);
          if (key !== currentKey(bin, priorPath)) throw new Error('Codex configuration changed during discovery');
          if (flight !== entry) throw new Error('Codex model discovery was superseded');
          cached = { bin, key: currentKey(bin, value.catalogPath), remote: codexRemoteCacheKey(), value };
          knownCatalogPath = value.catalogPath;
          lastError = undefined;
          return peek(bin) ?? [];
        } catch (error) {
          if (flight === entry) {
            const raw = error instanceof Error ? error.message : String(error ?? '');
            lastError = /timeout|timed out/i.test(raw)
              ? 'Codex 模型列表读取超时，请检查本机 Codex 是否正常运行。'
              : /exit|closed/i.test(raw)
                ? 'Codex 进程异常退出，请在终端运行 `codex` 检查配置与登录状态。'
                : '无法读取 Codex 模型列表，请检查本机 Codex 配置（config.toml）与登录状态。';
          }
          throw error;
        }
      })().finally(() => { if (flight === entry) flight = undefined; });
      flight = entry;
      return entry.promise;
    },
  };
}

export const codexCatalogCache = createCodexCatalogCache();

function officialRouting(config: ModelConfig): boolean {
  const provider = config.model_provider ?? 'openai';
  return !config.model_catalog_json && provider === 'openai' && !config.model_providers?.[provider];
}

function enabledTier(id: string, config: ModelConfig, requirements: Requirements): boolean {
  const flags = requirements.requirements?.featureRequirements ?? {};
  const fast = config.features?.fast_mode !== false && flags.fast_mode !== false;
  return id === 'fast' ? fast : config.features?.ultrafast_mode !== false && flags.ultrafast_mode !== false
    && (requirements.supportsIndependentSpeedModes === true || fast);
}

/** Project config can narrow global account access, never expand it. */
export async function constrainCodexModelTiers(bin: string, models: ModelInfo[], cwd: string): Promise<ModelInfo[]> {
  const ordinary = () => models.map(({ serviceTiers: _tiers, ...model }) => model);
  if (!models.some(model => model.serviceTiers?.length)) return models;
  try {
    return await withModelDiscoveryClient(bin, async client => {
      const reply = await client.request<{config?: ModelConfig}>('config/read', {includeLayers: false, cwd});
      const requirements = await client.request<Requirements>('configRequirements/read');
      if (!reply.config || !Object.hasOwn(requirements, 'requirements')) throw new Error('Unconfirmed session configuration');
      if (!officialRouting(reply.config)) return ordinary();
      return models.map(model => ({ ...model, serviceTiers: model.serviceTiers?.filter(tier => enabledTier(tier.id, reply.config!, requirements)) }));
    });
  } catch { throw new Error('无法确认会话的加速权限'); }
}

/** A bundled/offline catalog is model capability data, not account access.
 * Native caches are account-bound; also reject entries older than this login,
 * keychain-only auth, custom catalogs, and custom OpenAI routes. Never read tokens. */
function remoteCatalog(config: ModelConfig, version: string | null): RemoteCatalog | undefined {
  if (!officialRouting(config)
    || !version || (config.cli_auth_credentials_store && config.cli_auth_credentials_store !== 'file')) return;
  let fd: number | undefined;
  try {
    const auth = statSync(join(codexHome(), 'auth.json'));
    if (!auth.isFile()) return;
    fd = openSync(join(codexHome(), 'models_cache.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) return;
    const cache = JSON.parse(readFileSync(fd, 'utf8')) as RemoteCatalog;
    const fetched = Date.parse(cache.fetched_at);
    if (!Number.isFinite(fetched) || fetched > Date.now() + 1000 || Date.now() - fetched >= MODEL_CATALOG_TTL_MS
      || fetched < Math.floor(Math.max(auth.mtimeMs, auth.ctimeMs))
      || cache.client_version !== version.match(/\b\d+\.\d+\.\d+\b/)?.[0] || typeof cache.identity !== 'string' || !cache.identity
      || !Array.isArray(cache.models)) return;
    return cache;
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function normalizedTiers(model: Pick<RawModel, 'serviceTiers' | 'additionalSpeedTiers'>): NonNullable<ModelInfo['serviceTiers']> {
  const tiers = model.serviceTiers ?? model.additionalSpeedTiers?.map(id => ({ id, name: id, description: '' })) ?? [];
  return tiers.flatMap(tier => tier.id === 'priority' || tier.id === 'fast'
    ? [{ ...tier, id: 'fast', name: 'Fast' }]
    : tier.id === 'ultrafast' ? [{ ...tier, name: 'Ultrafast' }] : []);
}

function nativeEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 1000;
}

function mapModel(model: RawModel): ModelInfo {
  const supportedEfforts = (model.supportedReasoningEfforts ?? [])
    .map(effort => effort.reasoningEffort)
    .filter(nativeEffort);
  const id = model.model || model.id;
  return {
    // Native picker IDs and the model sent to inference need not be identical.
    id,
    displayName: model.displayName ?? model.model ?? model.id,
    description: model.description ?? '',
    hidden: model.hidden ?? false,
    isDefault: model.isDefault ?? false,
    supportedEfforts,
    defaultEffort: nativeEffort(model.defaultReasoningEffort) ? model.defaultReasoningEffort : supportedEfforts[0] ?? 'medium',
    vendor: inferModelVendor(id, 'OpenAI'),
  };
}

/**
 * When a user configures a third-party/custom `model_provider` in `~/.codex/config.toml`
 * without `model_catalog_json`, Codex's `model/list` still only returns bundled OpenAI
 * presets and omits the user's configured `model` / `profiles.*.model`.
 * Mirror those configured models at the top so third-party Codex users immediately see
 * the exact models they configured in Codex without hand-typing custom IDs in Vonvon.
 */
function withCustomProviderConfiguredModels(
  models: ModelInfo[],
  config: ModelConfig,
  hiddenIds: ReadonlySet<string>,
): { models: ModelInfo[]; note?: string } {
  if (officialRouting(config) || config.model_catalog_json || !models.length) return { models };
  const extras: ModelInfo[] = [];
  const existingIds = new Set(models.map(m => m.id));
  const added = new Set<string>();
  const addConfigured = (rawId: string | null | undefined, rawEffort: string | null | undefined, isPrimary: boolean, sourceLabel: string) => {
    const id = rawId?.trim();
    if (!id || added.has(id) || existingIds.has(id) || hiddenIds.has(id)) return;
    added.add(id);
    const effort: ReasoningEffort = nativeEffort(rawEffort) ? rawEffort : 'medium';
    extras.push({
      id,
      displayName: id,
      description: sourceLabel,
      hidden: false,
      isDefault: isPrimary,
      supportedEfforts: [...REASONING_EFFORTS],
      defaultEffort: effort,
      source: sourceLabel,
      vendor: inferModelVendor(id),
    });
  };
  addConfigured(config.model, config.model_reasoning_effort, true, '来自 Codex config.toml');
  if (config.profiles && typeof config.profiles === 'object') {
    for (const [profileName, profile] of Object.entries(config.profiles)) {
      if (!profile || typeof profile !== 'object') continue;
      addConfigured(profile.model, profile.model_reasoning_effort, false, `来自 Codex profile (${profileName})`);
    }
  }
  const providerLabel = config.model_provider && config.model_provider !== 'openai'
    ? config.model_provider
    : '自定义接口';
  const note = `当前 Codex 使用第三方接口（${providerLabel}），已同步 config.toml 中配置的模型；如需在 Codex /model 和 Vonvon 中列出全部中转模型，可在 Codex 配置 model_catalog_json。`;
  if (!extras.length) return { models, note };
  const hasPrimary = extras.some(m => m.isDefault);
  const rest = hasPrimary ? models.map(m => ({ ...m, isDefault: false })) : models;
  return { models: [...extras, ...rest], note };
}

/** Mirror the CLI /model catalog: fetch native presets, hide non-picker rows,
 * and preserve native order, names, capabilities and default flags. Official
 * routing keeps strict /model parity; third-party model_providers without a
 * model_catalog_json also surface config.model and profile models from config.toml. */
export async function discoverCodexModels(bin: string): Promise<{ models: ModelInfo[]; catalogPath?: string; expiresAt: number; note?: string }> {
  return withModelDiscoveryClient(bin, async client => {
    const reply = await client.request<{ config?: ModelConfig }>('config/read', { includeLayers: false, cwd: homedir() });
    const config = reply.config ?? {};
    const path = config.model_catalog_json;
    const catalogPath = path ? resolve(codexHome(), expandHome(path, homedir())) : undefined;
    const catalogVersion = catalogPath ? fileVersion(catalogPath) : undefined;
    const rawModels: RawModel[] = [];
    const hiddenIds = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      // The TUI also fetches hidden rows and applies !hidden before rendering.
      const page = await client.request<{ data?: RawModel[]; nextCursor?: string | null }>('model/list', { limit: 50, includeHidden: true, ...(cursor ? { cursor } : {}) });
      for (const raw of page.data ?? []) {
        if (raw.hidden) {
          if (raw.model) hiddenIds.add(raw.model);
          if (raw.id) hiddenIds.add(raw.id);
        } else {
          rawModels.push(raw);
        }
      }
      cursor = page.nextCursor || undefined;
      if ((cursor && cursors.has(cursor)) || rawModels.length > 1000 || cursors.size >= 100) throw new Error('Invalid Codex model catalog pagination');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (catalogPath && fileVersion(catalogPath) !== catalogVersion) throw new Error('Codex model catalog changed during discovery');
    let cache: RemoteCatalog | undefined;
    let requirements: Requirements | undefined;
    try {
      const account = await client.request<{ requiresOpenaiAuth?: boolean; account?: { type?: string } | null }>('account/read', { refreshToken: false });
      if (account.requiresOpenaiAuth === true && account.account?.type === 'chatgpt') {
        requirements = await client.request<Requirements>('configRequirements/read');
        if (Object.hasOwn(requirements, 'requirements')) cache = remoteCatalog(config, await codexVersionAsync(bin));
      }
    } catch { /* Unknown access never exposes an acceleration option. */ }
    const baseModels = rawModels.map(raw => {
      const model = mapModel(raw);
      const observed = cache?.models.find(item => item.slug === model.id);
      if (!observed) return model;
      const declared = normalizedTiers({ serviceTiers: observed.service_tiers, additionalSpeedTiers: observed.additional_speed_tiers });
      model.serviceTiers = normalizedTiers(raw).filter(tier => declared.some(item => item.id === tier.id)
        && requirements && enabledTier(tier.id, config, requirements));
      return model;
    });
    const { models, note } = withCustomProviderConfiguredModels(baseModels, config, hiddenIds);
    if (catalogPath && fileVersion(catalogPath) !== catalogVersion) throw new Error('Codex model catalog changed during discovery');
    return {
      models,
      ...(catalogPath ? { catalogPath } : {}),
      ...(note ? { note } : {}),
      expiresAt: cache ? Date.parse(cache.fetched_at) + MODEL_CATALOG_TTL_MS : Date.now() + 30_000,
    };
  });
}
