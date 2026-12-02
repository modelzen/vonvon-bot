import {BUILTIN_PROVIDERS, backendLabel, type ModelCatalog, type ModelSelection} from '@vonvon/protocol';
import {formatEffortLabel} from './decision-helpers';
import {MagpieModelPicker, type MagpiePickerOption, type MagpiePickerProvider} from './MagpieModelPicker';
import './decision-picker.css';
import './native-model-picker.css';

export type NativeModelValue = {backend: string; selection: ModelSelection};
export const nativeModelProviders = BUILTIN_PROVIDERS.map(provider => ({
  id: provider.backendId,
  name: provider.displayName,
}));

type Effort = Extract<ModelSelection, {kind: 'explicit'}>['effort'];
type Item = {
  id: string;
  backend: string;
  name: string;
  model?: ModelCatalog['models'][number];
  detail?: string;
  vendor?: string;
  saved?: boolean;
  unavailable?: boolean;
};

const aliases: Record<string, string> = {
  haiku: 'Haiku',
  sonnet: 'Sonnet',
  opus: 'Opus',
  opusplan: 'Opus Plan',
  'haiku[1m]': 'Haiku · 1M',
  'sonnet[1m]': 'Sonnet · 1M',
  'opus[1m]': 'Opus · 1M',
};
const itemId = (backend: string, model?: string) => JSON.stringify([backend, model ?? null]);
const catalogUsable = (catalog?: ModelCatalog) => catalog?.state === 'ready' || catalog?.state === 'fallback';

/** A provider and model are one Magpie-style choice; settings-section Save owns persistence. */
export function NativeModelPicker({
  label,
  value,
  catalogs,
  providerIds,
  allowDefault = false,
  disabled = false,
  refreshing = false,
  onChange,
  onRetry,
  inherited,
}: {
  label: string;
  value: NativeModelValue;
  catalogs: Partial<Record<string, ModelCatalog>>;
  providerIds?: readonly string[];
  allowDefault?: boolean;
  /** Deprecated: native providers strictly mirror CLI catalogs; retained only for call-site type compatibility. */
  allowCustom?: boolean;
  disabled?: boolean;
  refreshing?: boolean;
  onChange: (value: NativeModelValue) => void;
  onRetry?: () => void;
  inherited?: NativeModelValue;
}) {
  const providers = nativeModelProviders.filter(provider => !providerIds || providerIds.includes(provider.id));
  const matchingCatalog = (backend: string) => catalogs[backend]?.backend === backend ? catalogs[backend] : undefined;

  const items: Item[] = providers.flatMap(provider => {
    const catalog = matchingCatalog(provider.id);
    const models = catalog?.models.filter(model => !model.hidden) ?? [];
    return [
      ...(allowDefault ? [{id: itemId(provider.id), backend: provider.id, name: '使用 Bot 默认模型'}] : []),
      ...models.map(model => {
        const alias = provider.id === 'claude-agent' ? aliases[model.id] : undefined;
        const name = alias ?? model.displayName;
        const duplicate = models.some(other => other.id !== model.id && other.displayName === model.displayName);
        const detail = model.source
          ? model.source
          : alias && model.displayName !== model.id && model.displayName.toLowerCase() !== alias.toLowerCase()
            ? model.displayName
            : duplicate
              ? model.id
              : undefined;
        return {
          id: itemId(provider.id, model.id),
          backend: provider.id,
          name,
          model,
          detail,
          vendor: model.vendor,
          unavailable: !catalogUsable(catalog),
        };
      }),
    ];
  });

  const selection = value.selection;
  const selectedId = selection.kind === 'explicit' ? itemId(value.backend, selection.model) : allowDefault ? itemId(value.backend) : null;
  if (selection.kind === 'explicit' && !items.some(item => item.id === selectedId)) {
    items.push({
      id: selectedId!,
      backend: value.backend,
      name: selection.model,
      saved: true,
      unavailable: true,
      detail: '已保存，当前目录未列出',
    });
  }

  const current = items.find(item => item.id === selectedId);
  const catalog = matchingCatalog(value.backend);
  const efforts = current?.model?.supportedEfforts ?? [];
  const effortOptions: {value: string; label: string; disabled?: boolean}[] = efforts.map(effort => ({
    value: effort,
    label: formatEffortLabel(effort),
  }));
  if (selection.kind === 'explicit' && efforts.length > 0 && !effortOptions.some(option => option.value === selection.effort)) {
    effortOptions.push({value: selection.effort, label: `${formatEffortLabel(selection.effort)} · 已保存`, disabled: true});
  }
  const effortDisabled = disabled || !providers.some(provider => provider.id === value.backend) || !catalogUsable(catalog) || !current?.model;
  const showEffort = selection.kind === 'explicit' && effortOptions.length > 0;

  const groupIds = [...new Set([...providers.map(provider => provider.id), ...items.map(item => item.backend)])];
  const pickerProviders: MagpiePickerProvider[] = groupIds.map(backend => {
    const providerCatalog = matchingCatalog(backend);
    const usable = catalogUsable(providerCatalog);
    const hasModels = Boolean(providerCatalog?.models.some(model => !model.hidden));
    return {
      id: backend,
      label: backendLabel(backend),
      status: !providerCatalog ? 'loading' : usable && hasModels ? 'ready' : 'unavailable',
      statusNote: providerCatalog ? providerCatalog.error || '当前未读取到可用模型。' : '正在读取模型…',
      groupByVendor: backend === 'opencode-acp' || backend === 'dsh-acp',
    };
  });

  const pickerOptions: MagpiePickerOption[] = items.map(item => ({
    id: item.id,
    provider: item.backend,
    model: item.model?.id ?? '',
    name: item.name,
    detail: item.detail,
    vendor: item.vendor,
    disabled: item.unavailable,
  }));

  return <div className="decision-picker native-model-picker">
    <MagpieModelPicker
      label={`选择${label}`}
      effortLabel={`${label}思考强度`}
      selectedId={selectedId}
      selectedProvider={selectedId ? value.backend : undefined}
      selectedName={current?.name ?? '选择模型'}
      selectedDetail={current?.detail}
      selectedProviderLabel={selectedId ? backendLabel(value.backend) : undefined}
      selectedVendor={current?.vendor}
      providers={pickerProviders}
      options={pickerOptions}
      efforts={showEffort ? effortOptions : []}
      effortValue={selection.kind === 'explicit' ? selection.effort : undefined}
      effortDisabled={effortDisabled}
      disabled={disabled}
      refreshing={refreshing}
      onRefresh={onRetry}
      onSelect={option => {
        if (disabled) return;
        const item = items.find(entry => entry.id === option.id);
        if (!item || item.unavailable || !providers.some(provider => provider.id === item.backend)) return;
        if (selectedId === option.id && !(selection.kind === 'explicit' && selection.custom)) return;
        const defaultEffort = (item.model?.defaultEffort || item.model?.supportedEfforts[0] || 'medium') as Effort;
        onChange({
          backend: item.backend,
          selection: item.model
            ? {kind: 'explicit', model: item.model.id, effort: defaultEffort}
            : {kind: 'default'},
        });
      }}
      onEffortChange={next => {
        if (selection.kind !== 'explicit' || effortDisabled) return;
        const effort = efforts.find(entry => entry === next);
        if (effort && effort !== selection.effort) {
          onChange({...value, selection: {...selection, effort}});
        }
      }}
    />
    {selection.kind === 'default' && allowDefault && inherited?.selection.kind === 'explicit' && (
      <p className="native-model-picker-note">
        {`当前使用 ${backendLabel(inherited.backend)} · ${inherited.selection.model} · ${formatEffortLabel(inherited.selection.effort)}，随 Bot 默认模型设置更新。`}
      </p>
    )}
  </div>;
}
