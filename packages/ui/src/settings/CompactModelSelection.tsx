import {useId, useMemo, useState, type ReactNode} from 'react';
import {Popover} from '@base-ui/react/popover';
import {Check, ChevronDown, RefreshCw, Search, Star, Zap} from 'lucide-react';
import type {ModelCatalog} from '@vonvon/protocol';
import type {CatalogControls} from './SettingsPanel';
import {VendorMark} from './ProviderBadge';
import {formatEffortLabel, formatEffortShort} from './decision-helpers';
import {allowedEfforts, editModelAccess, modelAccessDefault, type CatalogModel, type ModelAccess, type ModelAccessAction} from './model-access-draft';
import './compact-model-selection.css';

function DefaultBadge() {
  return <span className="gd-default-badge" title="新话题默认"><Star size={11} fill="currentColor" aria-hidden="true"/>默认</span>;
}

function CheckLabel({label, checked, mixed, disabled, onChange, children}: {
  label: string;
  checked: boolean;
  mixed?: boolean;
  disabled: boolean;
  onChange: () => void;
  children: ReactNode;
}) {
  return (
    <label className="gd-model-check">
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        ref={input => {if (input) input.indeterminate = Boolean(mixed);}}
        onChange={onChange}
      />
      <span className="gd-model-check-mark" aria-hidden="true">{checked ? <Check size={12}/> : mixed ? '−' : null}</span>
      {children}
    </label>
  );
}

/**
 * Unified single-entry Model selector for Group / DM Model Settings:
 * One compact trigger opens one menu to configure:
 * 1. Allowed models & default model for new topics
 * 2. Per-model allowed reasoning efforts & default effort for the default model
 * 3. Per-model acceleration tiers (Fast / UltraFast) when supported
 */
export function CompactModelSelection({value, onChange, catalog, catalogControls, disabled, errors = {}}: {
  errors?: {models?: string; efforts?: string};
  value: ModelAccess;
  onChange: (value: ModelAccess) => void;
  catalog?: ModelCatalog;
  catalogControls?: CatalogControls;
  disabled: boolean;
}) {
  const errorId = useId();
  const [openBackend, setOpenBackend] = useState<string>();
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState<string>();

  const current = catalog?.backend === value.backend ? catalog : undefined;
  const models = current?.models.filter(m => !m.hidden) ?? [];
  const ready = current?.state === 'ready' && !catalogControls?.loading;
  const readonly = disabled || !ready;
  const missing = value.models.filter(id => !models.some(m => m.id === id));
  const rows: CatalogModel[] = [
    ...models,
    ...missing.map(id => ({
      id,
      displayName: id,
      description: '',
      hidden: false,
      isDefault: false,
      supportedEfforts: [],
      defaultEffort: '',
    })),
  ];

  const {id: defaultId, model: defaultModel, effort: defaultEffort} = modelAccessDefault(value, models);
  const status = catalogControls?.loading
    ? '正在刷新，原选择仍保留…'
    : catalogControls?.error ?? (!ready ? current?.error || '当前仅可查看，已保存的选择仍保留。' : undefined);
  const combinedError = [errors.models, errors.efforts].filter(Boolean).join('；') || undefined;
  const normalizedQuery = query.trim().toLocaleLowerCase();

  const filteredRows = useMemo(() => {
    if (!normalizedQuery) return rows;
    return rows.filter(m => `${m.displayName} ${m.id} ${m.vendor ?? ''} ${m.source ?? ''}`.toLocaleLowerCase().includes(normalizedQuery));
  }, [rows, normalizedQuery]);

  const vendorGroups = useMemo(() => {
    if (value.backend !== 'dsh-acp') return null;
    const distinct = [...new Set(filteredRows.map(m => m.vendor).filter((vendor): vendor is string => Boolean(vendor)))];
    if (distinct.length <= 1) return null;
    const grouped: Array<{vendor?: string; items: CatalogModel[]}> = distinct.map(vendor => ({
      vendor,
      items: filteredRows.filter(m => m.vendor === vendor),
    }));
    const ungrouped = filteredRows.filter(m => !m.vendor);
    if (ungrouped.length) grouped.push({items: ungrouped});
    return grouped;
  }, [value.backend, filteredRows]);

  const edit = (action: ModelAccessAction) => {
    if (readonly) return;
    const result = editModelAccess(value, models, action);
    setNotice(result.notice);
    if (result.value) onChange(result.value);
  };

  const triggerName = defaultModel?.displayName ?? defaultId ?? (catalogControls?.loading ? '正在加载模型…' : '选择模型');
  const triggerEffort = defaultModel?.supportedEfforts.length && defaultEffort ? formatEffortShort(defaultEffort) : undefined;
  const triggerCount = ready && missing.length
    ? `已选 ${value.models.length} · ${missing.length} 不可用`
    : value.models.length > 1
      ? `共 ${value.models.length} 个`
      : undefined;

  const renderModelRow = (model: CatalogModel) => {
    const checked = value.models.includes(model.id);
    const unavailable = missing.includes(model.id);
    const isDefault = defaultId === model.id;
    const tiers = model.serviceTiers?.filter(t => t.id === 'fast' || t.id === 'ultrafast') ?? [];
    const allowedTiers = value.modelServiceTiers?.[model.id] ?? [];
    const removedTiers = allowedTiers.filter(t => !tiers.some(native => native.id === t));
    const tierRows = [...tiers, ...removedTiers.map(id => ({id, name: id, description: ''}))];
    const activeTierNames = tiers.filter(t => allowedTiers.includes(t.id as 'fast' | 'ultrafast')).map(t => t.name);

    const savedEffortsForModel = allowedEfforts(value, model.id).filter(
      e => Boolean(value.modelEfforts?.[model.id]?.length) || !models.some(m => m.supportedEfforts.includes(e)),
    );
    const effortList = [...new Set([...model.supportedEfforts, ...savedEffortsForModel])];
    const showEfforts = checked && !unavailable && effortList.length > 0;

    return (
      <div className={`gd-model-row-block${checked ? ' is-checked' : ''}${isDefault ? ' is-default' : ''}`} key={model.id}>
        <div className="gd-model-menu-item">
          <CheckLabel
            label={`允许 ${model.displayName}`}
            checked={checked}
            disabled={readonly}
            onChange={() => edit({type: 'model', id: model.id})}
          >
            <VendorMark vendor={model.vendor} fallbackProvider={value.backend} size={16}/>
            <span className="gd-model-menu-copy" title={model.id}>
              <strong>{model.displayName}</strong>
              {model.source && <small>{model.source}</small>}
              {unavailable && <small>{ready ? '已不可用' : '已保存，当前无法核对'}</small>}
            </span>
          </CheckLabel>
          {checked && !unavailable && (
            <div className="gd-model-actions">
              {ready && tierRows.length > 0 && (
                <Popover.Root>
                  <Popover.Trigger
                    className={`gd-model-tier-trigger${activeTierNames.length ? ' is-active' : ''}${removedTiers.length ? ' is-warn' : ''}`}
                    aria-label={`${model.displayName} 允许加速`}
                    title={removedTiers.length ? '原加速选项已不可用，请取消勾选' : `允许加速：${activeTierNames.length ? activeTierNames.join('、') : '未开启'}`}
                    disabled={readonly}
                  >
                    <Zap size={13} aria-hidden="true"/>
                    {activeTierNames.length > 0 && <span>{activeTierNames.join(' / ')}</span>}
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Positioner side="bottom" align="end" sideOffset={6} collisionPadding={12} className="gd-model-tier-positioner">
                      <Popover.Popup className="gd-model-tier-menu" aria-label={`${model.displayName} 加速权限`}>
                        <div className="gd-model-tier-title">
                          允许加速
                          <small>{model.displayName}</small>
                        </div>
                        {tierRows.map(tier => (
                          <CheckLabel
                            key={tier.id}
                            label={`允许 ${tier.name}`}
                            checked={allowedTiers.includes(tier.id as 'fast' | 'ultrafast')}
                            disabled={readonly}
                            onChange={() => edit({type: 'tier', id: model.id, tier: tier.id as 'fast' | 'ultrafast'})}
                          >
                            <span className="gd-model-menu-copy">
                              <span>{tier.name}</span>
                              {removedTiers.includes(tier.id as 'fast' | 'ultrafast') && <small>已不可用</small>}
                            </span>
                          </CheckLabel>
                        ))}
                        <p>新话题默认使用普通速度，群内可通过 /model 开启已允许的加速。</p>
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>
              )}
              {isDefault ? (
                <DefaultBadge/>
              ) : (
                <button
                  type="button"
                  className="gd-model-icon-button gd-model-default-action"
                  aria-label={`将 ${model.displayName} 设为新话题默认`}
                  title="设为新话题默认"
                  disabled={readonly}
                  onClick={() => edit({type: 'defaultModel', id: model.id})}
                >
                  <Star size={14} aria-hidden="true"/>
                </button>
              )}
            </div>
          )}
        </div>

        {showEfforts && (
          <div className="gd-model-effort-sub" role="group" aria-label={`${model.displayName} 可用思考强度`}>
            <span className="gd-model-effort-sub-label">思考强度</span>
            <div className="gd-model-effort-pills">
              {effortList.map(effort => {
                const effortAllowed = allowedEfforts(value, model.id).includes(effort);
                const effortSupported = model.supportedEfforts.includes(effort);
                const isDefaultEffort = isDefault && effortSupported && defaultEffort === effort;
                return (
                  <span
                    key={effort}
                    className={`gd-effort-pill${effortAllowed ? ' is-allowed' : ''}${isDefaultEffort ? ' is-default' : ''}${!effortSupported ? ' is-obsolete' : ''}`}
                  >
                    <label
                      className="gd-effort-pill-check"
                      title={effortSupported ? formatEffortLabel(effort) : (ready ? '已不可用，点击取消勾选' : '已保存，当前无法核对')}
                    >
                      <input
                        type="checkbox"
                        aria-label={`允许 ${model.displayName} 使用 ${effort}`}
                        checked={effortAllowed}
                        disabled={readonly}
                        onChange={() => edit({type: 'effort', ids: [model.id], effort})}
                      />
                      {effortAllowed && <Check size={11} aria-hidden="true"/>}
                      <span>{formatEffortShort(effort)}</span>
                      {!effortSupported && <small>{ready ? '已不可用' : '已保存'}</small>}
                    </label>
                    {isDefault && effortSupported && (
                      isDefaultEffort ? (
                        <span className="gd-effort-pill-star is-active" title="新话题默认思考强度" aria-label={`${effort} 为新话题默认强度`}>
                          <Star size={11} fill="currentColor" aria-hidden="true"/>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="gd-effort-pill-star"
                          aria-label={`将 ${effort} 设为新话题默认强度`}
                          title={`将 ${formatEffortLabel(effort)} 设为新话题默认强度`}
                          disabled={readonly}
                          onClick={() => edit({type: 'defaultEffort', ids: [model.id], effort})}
                        >
                          <Star size={11} aria-hidden="true"/>
                        </button>
                      )
                    )}
                  </span>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="gd-model-summary-row gd-model-unified-row">
      <span className="gd-model-summary-label">模型</span>
      <Popover.Root
        open={openBackend === value.backend}
        onOpenChange={open => {
          setOpenBackend(open ? value.backend : undefined);
          setQuery('');
          setNotice(undefined);
        }}
      >
        <Popover.Trigger
          className="gd-model-selection-control"
          aria-invalid={Boolean(combinedError)}
          aria-describedby={combinedError ? `${errorId}-models` : undefined}
          aria-label="配置可用模型"
        >
          <VendorMark vendor={defaultModel?.vendor} fallbackProvider={value.backend} size={16}/>
          <span className="gd-model-selection-copy" title={defaultId ? `${triggerName} (${defaultId})` : triggerName}>
            {triggerName}
          </span>
          {triggerEffort && <span className="gd-model-trigger-tag">{triggerEffort}</span>}
          {triggerCount && (
            <span className={`gd-model-trigger-count${ready && missing.length ? ' is-warn' : ''}`}>
              {triggerCount}
            </span>
          )}
          <ChevronDown size={14} className="gd-model-trigger-chevron" aria-hidden="true"/>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner side="bottom" align="start" sideOffset={7} collisionPadding={12} className="gd-model-menu-positioner">
            <Popover.Popup className="gd-model-menu" aria-label="模型与思考强度设置">
              <div className="gd-model-menu-heading">
                <label className="gd-model-menu-search">
                  <Search size={14} aria-hidden="true"/>
                  <input
                    type="search"
                    aria-label="搜索模型"
                    placeholder="搜索模型名或 ID…"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                  />
                </label>
                {catalogControls && (
                  <button
                    type="button"
                    className="gd-model-icon-button"
                    aria-label="刷新模型"
                    title="刷新模型及其支持的能力"
                    disabled={catalogControls.loading}
                    onClick={catalogControls.refresh}
                  >
                    <RefreshCw size={15} className={catalogControls.loading ? 'gd-model-refreshing' : ''} aria-hidden="true"/>
                  </button>
                )}
              </div>

              <div className="gd-model-menu-list" role="group" aria-label="可用模型">
                {vendorGroups ? (
                  vendorGroups.map((group, idx) => (
                    <div key={group.vendor ?? `other-${idx}`} className="gd-model-vendor-group">
                      {group.vendor && <div className="gd-model-vendor-head">{group.vendor}</div>}
                      {group.items.map(renderModelRow)}
                    </div>
                  ))
                ) : (
                  filteredRows.map(renderModelRow)
                )}
                {filteredRows.length === 0 && (
                  <p className="gd-model-menu-empty">{query ? '没有匹配的模型。' : '当前没有可选模型。'}</p>
                )}
              </div>

              {ready && models.some(m => m.serviceTiers?.some(t => t.id === 'fast' || t.id === 'ultrafast')) && (
                <p className="gd-model-menu-legend">
                  <Zap size={11} aria-hidden="true"/>
                  点击闪电图标可配置 Fast / UltraFast 加速权限
                </p>
              )}
              {status && <p className="gd-model-menu-note" role="status">{status}</p>}
              {notice && <p className="gd-model-menu-notice" role="status">{notice}</p>}
              <div className="gd-model-menu-footer">
                <span><Star size={11} aria-hidden="true"/>星标用于新话题默认模型与默认思考强度</span>
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {combinedError && <p id={`${errorId}-models`} className="gd-model-field-error" role="alert">{combinedError}</p>}
    </div>
  );
}
