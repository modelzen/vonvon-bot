import {ArrowUpRight, Check} from 'lucide-react';
import {
  BUILTIN_PROVIDERS,
  DECISION_API_PROVIDERS,
  NATIVE_JUDGE_BACKEND_IDS,
  backendLabel,
  decisionApiProviderLabel,
  defaultBackendDecisionModel,
  type CollaborationReply,
  type DecisionReasoningEffort,
} from '@vonvon/protocol';
import {effortChoices} from '../management/decisionEffort';
import {isDecisionApiProvider} from './decision-helpers';
import {MagpieModelPicker, type MagpiePickerOption, type MagpiePickerProvider} from './MagpieModelPicker';
import './decision-picker.css';

export {isDecisionApiProvider};
export type DecisionCatalogs = Partial<Record<string, Extract<CollaborationReply, {kind: 'providerModels'}>>>;
export type DecisionPickerValue = {provider: string; model: string; effort?: DecisionReasoningEffort; custom?: boolean};
export type DecisionKeyState = 'ready' | 'missing' | 'invalid' | 'unreadable' | 'loading';
type ServiceModel = {id: string; displayName: string};
export type DecisionPickerService = {provider: string; displayName?: string; models: readonly ServiceModel[]; keyState: DecisionKeyState; endpointConfigured?: boolean};
export const decisionApiModels: Record<typeof DECISION_API_PROVIDERS[number], readonly ServiceModel[]> = {
  typesafe: [{id: 'jev-latest', displayName: 'Jev'}],
  openrouter: [{id: 'typesafe/jev-1.14', displayName: 'Jev'}],
  vercel: [{id: 'typesafe-ai/jev', displayName: 'Jev'}],
  custom: [{id: 'jev-latest', displayName: 'Jev / System One'}],
};
export type DecisionPickerModel = {
  id: string;
  provider: string;
  model: string;
  name: string;
  detail?: string;
  vendor?: string;
  efforts: DecisionReasoningEffort[];
  recommended?: boolean;
  unavailable?: boolean;
};
export const decisionNativeProviders = BUILTIN_PROVIDERS
  .filter(provider => (NATIVE_JUDGE_BACKEND_IDS as readonly string[]).includes(provider.backendId))
  .map(provider => ({
    id: provider.backendId,
    name: provider.displayName,
  }));

const modelId = (provider: string, model: string) => JSON.stringify([provider, model]);
const providerName = (provider: string) => isDecisionApiProvider(provider) ? decisionApiProviderLabel(provider) : backendLabel(provider);
const claudeAliases: Record<string, string> = {
  haiku: 'Haiku',
  sonnet: 'Sonnet',
  opus: 'Opus',
  opusplan: 'Opus Plan',
  'haiku[1m]': 'Haiku · 1M',
  'sonnet[1m]': 'Sonnet · 1M',
  'opus[1m]': 'Opus · 1M',
};

/** An alias is the persisted choice; a gateway may map several aliases to the same target. */
function decisionModelLabel(provider: string, model: ServiceModel & {source?: string}) {
  const alias = provider === 'claude-agent' && Object.hasOwn(claudeAliases, model.id) ? claudeAliases[model.id] : undefined;
  const name = alias ?? model.displayName;
  const detail = model.source
    ? model.source
    : alias && model.displayName.toLocaleLowerCase() !== alias.toLocaleLowerCase() && model.displayName !== model.id
      ? model.displayName
      : undefined;
  return {name, ...(detail ? {detail} : {})};
}

/** Build from live catalogs, retaining a saved value even when discovery no longer lists it. */
export function decisionPickerModels({catalogs, jevModels = decisionApiModels.typesafe, decisionServices, value}: {
  catalogs: DecisionCatalogs;
  jevModels?: readonly ServiceModel[];
  decisionServices?: readonly DecisionPickerService[];
  value?: DecisionPickerValue;
}): DecisionPickerModel[] {
  const models: DecisionPickerModel[] = decisionNativeProviders.flatMap(provider => {
    const catalog = catalogs[provider.id];
    const visible = catalog?.models.filter(model => !model.hidden) ?? [];
    const recommended = defaultBackendDecisionModel(provider.id, visible);
    return visible.map(model => ({
      id: modelId(provider.id, model.id),
      provider: provider.id,
      model: model.id,
      ...decisionModelLabel(provider.id, model),
      vendor: model.vendor,
      efforts: model.supportedEfforts,
      recommended: model.id === recommended,
      unavailable: catalog?.state !== 'ready',
    }));
  });
  for (const service of decisionServices ?? [{provider: 'typesafe', models: jevModels}]) {
    models.push(...service.models.map(model => ({
      id: modelId(service.provider, model.id),
      provider: service.provider,
      model: model.id,
      name: model.displayName,
      efforts: [],
    })));
  }
  if (value && !models.some(model => model.id === modelId(value.provider, value.model))) {
    models.push({
      id: modelId(value.provider, value.model),
      provider: value.provider,
      model: value.model,
      name: value.model,
      efforts: [],
      unavailable: true,
    });
  }
  // Unknown catalog IDs remain truthful, but repeated display names must still be distinguishable.
  return models.map(model => models.some(other => other.id !== model.id && other.provider === model.provider && other.name === model.name)
    ? {...model, detail: model.detail ? `${model.detail} · ${model.model}` : model.model}
    : model);
}

export function chosenDecisionModel(model: DecisionPickerModel): DecisionPickerValue {
  if (isDecisionApiProvider(model.provider)) return {provider: model.provider, model: model.model};
  const choice = effortChoices({provider: model.provider, model: model.model, efforts: model.efforts, catalogReady: true});
  const effort = model.efforts.find(item => item === choice.value);
  return {provider: model.provider, model: model.model, ...(effort ? {effort} : {})};
}

/** Magpie-style dual-pane Decision Model picker shared by Host Default & Group Smart Mode. */
export function DecisionPicker({
  value,
  catalogs,
  jevModels,
  decisionServices,
  keyState = 'loading',
  context,
  disabled = false,
  refreshing = false,
  availableProviders,
  onChange,
  onManageKey,
  onOpenProviders,
  onRefresh,
}: {
  value?: DecisionPickerValue;
  catalogs: DecisionCatalogs;
  jevModels?: readonly ServiceModel[];
  decisionServices?: readonly DecisionPickerService[];
  keyState?: DecisionKeyState;
  context: 'global' | 'group';
  disabled?: boolean;
  refreshing?: boolean;
  availableProviders?: readonly string[];
  onChange: (value: DecisionPickerValue) => void;
  onManageKey?: (provider?: string) => void;
  onOpenProviders?: () => void;
  onRefresh?: () => void;
}) {
  const models = decisionPickerModels({catalogs, jevModels, decisionServices, value});
  const selectedId = value ? modelId(value.provider, value.model) : null;
  const current = models.find(model => selectedId !== null && model.id === selectedId);
  const providerLabel = (provider: string) => decisionServices?.find(service => service.provider === provider)?.displayName ?? providerName(provider);
  const serviceKeyState = (provider: string): DecisionKeyState => decisionServices?.find(service => service.provider === provider)?.keyState ?? (provider === 'typesafe' ? keyState : 'unreadable');
  const keyProblem = (provider: string) => isDecisionApiProvider(provider) && serviceKeyState(provider) !== 'ready';
  const connectionProblem = (provider: string) => provider === 'custom' && decisionServices?.find(service => service.provider === provider)?.endpointConfigured === false;
  const setupProblem = (provider: string) => keyProblem(provider) || connectionProblem(provider);
  const keyText = (provider: string) => {
    const state = serviceKeyState(provider);
    return state === 'missing' ? '未配置 API 密钥' : state === 'invalid' ? 'API 密钥不可用' : state === 'loading' ? '正在读取密钥…' : '密钥读取失败';
  };
  const setupText = (provider: string) => connectionProblem(provider) ? '接口地址未配置' : keyText(provider);

  const native = Boolean(value && decisionNativeProviders.some(provider => provider.id === value.provider));
  const efforts = current?.efforts ?? [];
  const catalogReady = Boolean(value && catalogs[value.provider]?.state === 'ready' && current && !current.unavailable);
  const control = value && native ? effortChoices({
    provider: value.provider,
    model: value.model,
    stored: value.effort,
    efforts,
    custom: value.custom,
    catalogReady,
  }) : undefined;
  const showEffort = Boolean(native && control && control.options.length > 0);
  const unavailable = (model: DecisionPickerModel) =>
    Boolean(model.unavailable || (!isDecisionApiProvider(model.provider) && availableProviders !== undefined && !availableProviders.includes(model.provider)));

  const groupIds = [...new Set([
    ...decisionNativeProviders.map(provider => provider.id),
    ...(decisionServices?.map(service => service.provider) ?? ['typesafe']),
    ...models.map(model => model.provider),
  ])];

  const pickerProviders: MagpiePickerProvider[] = groupIds.map(id => {
    if (isDecisionApiProvider(id)) {
      const problem = setupProblem(id);
      const state = serviceKeyState(id);
      return {
        id,
        label: providerLabel(id),
        status: state === 'loading' ? 'loading' : problem ? 'needs-setup' : 'ready',
        statusNote: problem ? setupText(id) : undefined,
        onAction: problem && onManageKey ? () => onManageKey(id) : undefined,
        actionLabel: context === 'group' ? '前往设置' : id === 'custom' ? '配置接口' : state === 'missing' ? '添加密钥' : '检查密钥',
      };
    }
    const catalog = catalogs[id];
    const providerUsable = availableProviders === undefined || availableProviders.includes(id);
    const status: MagpiePickerProvider['status'] = !catalog
      ? 'loading'
      : !providerUsable
        ? 'needs-setup'
        : catalog.state === 'ready' && catalog.models.length > 0
          ? 'ready'
          : 'unavailable';
    return {
      id,
      label: providerLabel(id),
      status,
      statusNote: catalog?.message || (providerUsable ? '当前未读取到可用模型。' : 'Provider 尚未配置就绪。'),
      groupByVendor: id === 'opencode-acp',
      onAction: !providerUsable && onOpenProviders ? onOpenProviders : undefined,
      actionLabel: '配置 Provider',
    };
  });

  const pickerOptions: MagpiePickerOption[] = models.map(model => {
    const needsKey = setupProblem(model.provider);
    const isUnavailable = unavailable(model);
    return {
      id: model.id,
      provider: model.provider,
      model: model.model,
      name: model.name,
      detail: needsKey ? setupText(model.provider) : model.detail ?? (isUnavailable ? '已保存' : undefined),
      vendor: model.vendor,
      badge: model.recommended ? '推荐' : undefined,
      disabled: !needsKey && isUnavailable,
      needsAction: needsKey,
      actionLabel: context === 'group' ? '前往设置' : model.provider === 'custom' ? '配置接口' : serviceKeyState(model.provider) === 'missing' ? '添加密钥' : '检查密钥',
      onAction: needsKey && onManageKey ? () => onManageKey(model.provider) : undefined,
    };
  });

  const selectedProviderNote = value && catalogs[value.provider]?.note;

  return <div className="decision-picker">
    <MagpieModelPicker
      label="选择决策模型"
      effortLabel="决策 Effort"
      selectedId={selectedId}
      selectedProvider={value?.provider}
      selectedName={current?.name ?? value?.model ?? '选择模型'}
      selectedDetail={current?.detail}
      selectedProviderLabel={value ? (setupProblem(value.provider) ? setupText(value.provider) : providerLabel(value.provider)) : undefined}
      selectedVendor={current?.vendor}
      providers={pickerProviders}
      options={pickerOptions}
      efforts={showEffort && control ? control.options : []}
      effortValue={control?.value}
      effortDisabled={!value || (!value.custom && catalogs[value.provider]?.state !== 'ready')}
      disabled={disabled}
      refreshing={refreshing}
      onRefresh={onRefresh}
      onOpenProviders={onOpenProviders}
      onSelect={option => {
        if (disabled) return;
        const chosen = models.find(model => model.id === option.id);
        if (!chosen) return;
        if (setupProblem(chosen.provider)) {
          onManageKey?.(chosen.provider);
          return;
        }
        if (unavailable(chosen)) return;
        if (value?.provider === chosen.provider && value.model === chosen.model && !value.custom) return;
        onChange(chosenDecisionModel(chosen));
      }}
      onEffortChange={next => {
        if (!value || disabled) return;
        if (!value.custom && catalogs[value.provider]?.state !== 'ready') return;
        if (next && !efforts.some(item => item === next)) return;
        const {effort: _old, ...rest} = value;
        const effort = efforts.find(item => item === next);
        onChange({...rest, ...(effort ? {effort} : {})});
      }}
    />
    {selectedProviderNote && <p className="gd-model-compact-note" role="note">{selectedProviderNote}</p>}
    {context === 'group' && value && isDecisionApiProvider(value.provider) && !setupProblem(value.provider) && (
      <div className="decision-picker-key-note">
        <span><Check size={13} aria-hidden="true"/>密钥已配置</span>
        {onManageKey && (
          <button type="button" onClick={() => onManageKey(value.provider)}>
            前往设置管理密钥 <ArrowUpRight size={13} aria-hidden="true"/>
          </button>
        )}
      </div>
    )}
  </div>;
}
