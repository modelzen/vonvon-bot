import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { paths } from '../config/paths';
import { acquireMutex, closeMutex } from '../config/data-access';
import { parseModelId } from '../agent/model-id';
import { acceptsBackendEffort } from '../config/schema';
import { discoverProviderModels } from './model-catalog';
import { decisionProvider } from '../judge/decision';
import { JUDGE_PROVIDERS, effectiveJudgeModels, readJudgeModels, writeJudgeModels, type JudgeModels } from '../judge/global-models';
import { getSecret } from '../config/keystore';
import { requireDecisionKey } from '../project/initial-settings';
import { freezeGroupJudgeReferences } from '../project/judge-snapshots';
import { backendLabel, decisionEndpointProblem, isAcpBackendId } from '@vonvon/protocol';
import { readProviderBins, readServiceCodexBin, saveProviderBins, saveServiceCodexBin } from '../service/codex-bin';
import { clearAcpBackendCaches } from '../agent/acp/backend';
import { fallbackWorkingDirectory } from '../platform/fallback-cwd';
import type { ApplyEffect, HostSettings, HostSettingsView, SettingsSave, SettingsSectionView } from './settings-types';

export function createHostSettings(options: {
  appDir?: string;
  readonly?: boolean;
  runningCodexBin?: string | null;
  getSecret?: typeof getSecret;
  readJudgeModelsCatalog?: Parameters<typeof freezeGroupJudgeReferences>[2];
} = {}): Pick<HostSettings, 'read' | 'save'> {
  const appDir = options.appDir ?? paths.appDir;
  const runningCodexBin = options.runningCodexBin === undefined
    ? process.env.CODEX_BIN || null
    : options.runningCodexBin;
  let writes: Promise<unknown> = Promise.resolve();
  const effect: ApplyEffect = { fields: ['codexBin'], when: 'restart', detail: '已保存，下次启动 daemon 时使用；当前会话保持原来的执行程序。' };
  const judgeEffect: ApplyEffect = { fields: ['byProvider', 'defaultProvider'], when: 'next-message', detail: '新群聊使用此默认值，已有群聊保持各自的决策模型。' };
  async function view(): Promise<HostSettingsView> {
    const stored = readServiceCodexBin(appDir);
    const providerBins = readProviderBins(appDir);
    const judge = await readJudgeModels(appDir);
    return {
      scope: { kind: 'host' },
      sections: {
        execution: {
          stored: { codexBin: stored ?? null, ...(Object.keys(providerBins).length ? { providerBins } : {}) },
          effective: { codexBin: runningCodexBin, ...(Object.keys(providerBins).length ? { providerBins } : {}) },
          revision: createHash('sha256').update(JSON.stringify({ configured: stored !== undefined, codexBin: stored ?? null, providerBins })).digest('hex'),
          access: options.readonly
            ? { kind: 'readonly', reason: 'preview', message: '只读预览不能更改执行程序，请先启动 daemon。' }
            : { kind: 'writable' },
          apply: [effect],
        },
        judge: {
          stored: judge,
          effective: effectiveJudgeModels(judge),
          revision: createHash('sha256').update(JSON.stringify(judge)).digest('hex'),
          access: options.readonly
            ? { kind: 'readonly', reason: 'preview', message: '只读预览不能更改决策模型。' }
            : { kind: 'writable' },
          apply: [judgeEffect],
        },
      },
      runtime: {
        codexBin: runningCodexBin,
        ...(Object.keys(providerBins).length ? { providerBins } : {}),
        fallbackCwd: fallbackWorkingDirectory(),
        platform: process.platform,
      },
    };
  }
  const section = (current: HostSettingsView, name: 'execution' | 'judge'): SettingsSectionView =>
    name === 'execution' ? { scope: { kind: 'host' }, section: name, value: current.sections.execution }
      : { scope: { kind: 'host' }, section: name, value: current.sections.judge };
  async function validateJudge(value: JudgeModels, prior: JudgeModels): Promise<string | undefined> {
    const selected = value.defaultProvider ?? 'codex-appserver';
    if (isAcpBackendId(selected) && !value.byProvider[selected]?.model?.trim()) {
      return `请先为 ${backendLabel(selected)} 选择决策模型后再设为默认。`;
    }
    if (decisionProvider(selected) || (value.byProvider.typesafe && JSON.stringify(value.byProvider.typesafe)!==JSON.stringify(prior.byProvider.typesafe))) {
      try { await requireDecisionKey(decisionProvider(selected) ? selected : 'typesafe', options.getSecret, async () => value); }
      catch (error) { return error instanceof Error ? error.message : '无法验证决策模型密钥'; }
    }
    for (const [provider, choice] of Object.entries(value.byProvider)) {
      if (!JUDGE_PROVIDERS.includes(provider as typeof JUDGE_PROVIDERS[number])) {
        if (JSON.stringify(choice) === JSON.stringify(prior.byProvider[provider])) continue;
        return `不认识决策 Provider ${provider}`;
      }
      // An unrelated unchanged profile must not prevent switching away from an unavailable provider.
      if (JSON.stringify(choice) === JSON.stringify(prior.byProvider[provider])) continue;
      const parsed = parseModelId(choice.model);
      if (!parsed.ok) return parsed.message;
      if (choice.endpoint !== undefined) {
        if (provider !== 'custom') return '只有自定义决策接口可以修改地址。';
        const problem = decisionEndpointProblem(choice.endpoint);
        if (problem) return problem;
      }
      const api = decisionProvider(provider);
      if (api) {
        if (choice.effort) return `${api.displayName} 不支持 Effort`;
        if (provider === 'typesafe' && !choice.custom && !api.models.some(model => model.id === choice.model)) return 'TypeSafe 没有这个模型；手填模型请启用 custom';
        continue;
      }
      if (choice.effort && !acceptsBackendEffort(provider, choice.effort)) return `${provider} 不支持这个 Effort`;
      if (choice.custom) continue;
      const catalog = await discoverProviderModels(provider);
      if (!catalog.models.length) return catalog.message || `${provider} 的实时模型列表不可用`;
      const info = catalog.models.find(item => item.id === choice.model && !item.hidden);
      if (!info) return `${provider} 的可用列表没有这个模型`;
      if (choice.effort && (!info.supportedEfforts.length || !info.supportedEfforts.includes(choice.effort))) return '这个模型不支持所选 Effort';
    }
  }
  return {
    async read(scope) {
      if (scope.kind !== 'host') throw new Error('Host settings require the host scope');
      return view();
    },
    save(edit) {
      const run = writes.then(async (): Promise<SettingsSave> => {
        if (edit.scope.kind !== 'host' || (edit.section !== 'execution' && edit.section !== 'judge')) throw new Error('Unsupported host section');
        let current = await view();
        if (edit.section === 'judge') {
          const patch = edit.patch as Partial<JudgeModels>;
          if (current.sections.judge.access.kind === 'readonly') return { kind: 'unavailable', reason: current.sections.judge.access };
          if ((patch.byProvider !== undefined && (!patch.byProvider || typeof patch.byProvider !== 'object' || Array.isArray(patch.byProvider))) || (patch.byProvider === undefined && patch.defaultProvider === undefined))
            return { kind: 'rejected', fields: [{ field: 'byProvider', message: '请提供各 Provider 的模型设置。' }] };
          if (patch.defaultProvider !== undefined && !JUDGE_PROVIDERS.includes(patch.defaultProvider))
            return { kind: 'rejected', fields: [{ field: 'defaultProvider', message: '请选择有效的默认决策 Provider。' }] };
          // Older clients do not send this field; their model edits must preserve the current default.
          const defaultProvider = patch.defaultProvider ?? current.sections.judge.stored.defaultProvider;
          const proposed: JudgeModels = { ...(defaultProvider ? { defaultProvider } : {}), byProvider: patch.byProvider ?? current.sections.judge.stored.byProvider };
          const unchanged=JSON.stringify(current.sections.judge.stored) === JSON.stringify(proposed);
          if (!unchanged && current.sections.judge.revision !== edit.revision) return { kind: 'conflict', current: section(current, 'judge') };
          const message = await validateJudge(proposed, current.sections.judge.stored);
          if (message) return { kind: 'rejected', fields: [{ field: 'byProvider', message }] };
          if (unchanged) return { kind: 'saved', section: section(current, 'judge'), effects: [] };
          const mutex = await acquireMutex(appDir, 'judge-models', 3000);
          try {
            current = await view();
            if (current.sections.judge.revision !== edit.revision) return { kind: 'conflict', current: section(current, 'judge') };
            // A newer daemon may have added another provider. Preserve it when this client saves known choices.
            const newer = Object.fromEntries(Object.entries(current.sections.judge.stored.byProvider)
              .filter(([provider]) => !JUDGE_PROVIDERS.includes(provider as typeof JUDGE_PROVIDERS[number])));
            try { await freezeGroupJudgeReferences(appDir,current.sections.judge.stored,options.readJudgeModelsCatalog); }
            catch { return {kind:'rejected',fields:[{field:'defaultProvider',message:'无法保留现有群聊的决策模型，默认值未更改。请检查 Provider 与群聊数据后重试。'}]}; }
            await writeJudgeModels({ ...proposed, byProvider: { ...newer, ...proposed.byProvider } }, appDir);
          } finally { await closeMutex(mutex); }
          return { kind: 'saved', section: section(await view(), 'judge'), effects: [judgeEffect] };
        }
        if (current.sections.execution.access.kind === 'readonly') return { kind: 'unavailable', reason: current.sections.execution.access };
        const value = edit.patch.codexBin;
        const nextProviderBins = edit.patch.providerBins;
        if (value === undefined && nextProviderBins === undefined) return { kind: 'rejected', fields: [{ field: 'codexBin', message: '请选择执行程序或恢复自动查找。' }] };
        const existingProviderBins = readProviderBins(appDir);
        const codexUnchanged = value === undefined || readServiceCodexBin(appDir) === value;
        const providersUnchanged = nextProviderBins === undefined
          || Object.entries(nextProviderBins).every(([k, v]) => (k === 'codex-appserver' ? readServiceCodexBin(appDir) === v : (existingProviderBins[k] ?? null) === v));
        const unchanged = codexUnchanged && providersUnchanged;
        if (!unchanged && current.sections.execution.revision !== edit.revision) return { kind: 'conflict', current: section(current, 'execution') };
        const validateExecutablePath = async (field: string, binPath: string | null): Promise<SettingsSave | undefined> => {
          if (binPath === null) return undefined;
          if (!isAbsolute(binPath) || /[\r\n\0]/.test(binPath)) {
            return { kind: 'rejected', fields: [{ field, message: '执行程序必须是有效的绝对文件路径。' }] };
          }
          try {
            if (!(await stat(binPath)).isFile()) throw new Error('not a file');
            await access(binPath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
          } catch {
            return { kind: 'rejected', fields: [{ field, message: '所选执行程序不存在或不可执行，请重新选择。' }] };
          }
          return undefined;
        };
        if (value !== undefined) {
          const problem = await validateExecutablePath('codexBin', value);
          if (problem) return problem;
        }
        if (nextProviderBins !== undefined) {
          for (const [providerId, binPath] of Object.entries(nextProviderBins)) {
            if (!/^[a-z][a-z0-9-]{0,79}$/.test(providerId)) {
              return { kind: 'rejected', fields: [{ field: 'providerBins', message: `无效的 Provider ID：${providerId}` }] };
            }
            const problem = await validateExecutablePath(`providerBins.${providerId}`, binPath);
            if (problem) return problem;
          }
        }
        if (unchanged) return { kind: 'saved', section: section(current, 'execution'), effects: [] };
        current = await view();
        if (current.sections.execution.revision !== edit.revision) return { kind: 'conflict', current: section(current, 'execution') };
        if (value !== undefined) saveServiceCodexBin(value, appDir);
        if (nextProviderBins !== undefined) {
          saveProviderBins(nextProviderBins, appDir);
          for (const providerId of Object.keys(nextProviderBins)) clearAcpBackendCaches(providerId);
        }
        const appliedEffect: ApplyEffect = nextProviderBins !== undefined && value === undefined
          ? { fields: ['providerBins'], when: 'immediate', detail: '已保存 Provider 路径设置，重新检测后立即生效。' }
          : effect;
        return { kind: 'saved', section: section(await view(), 'execution'), effects: [appliedEffect] };
      });
      writes = run.catch(() => undefined);
      return run;
    },
  };
}
