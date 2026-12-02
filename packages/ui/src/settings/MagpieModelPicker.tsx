import {useMemo, useRef, useState} from 'react';
import {Popover} from '@base-ui/react/popover';
import {ArrowUpRight, Check, ChevronDown, LayoutGrid, RefreshCw, Search} from 'lucide-react';
import {ProviderIcon, VendorMark} from './ProviderBadge';
import {formatEffortLabel, formatEffortShort} from './decision-helpers';
import './magpie-model-picker.css';

export interface MagpiePickerProvider {
  id: string;
  label: string;
  status: 'ready' | 'needs-setup' | 'loading' | 'unavailable';
  statusNote?: string;
  /** Group models inside this provider by vendor when multiple vendors are present (e.g. OpenCode). */
  groupByVendor?: boolean;
  onAction?: () => void;
  actionLabel?: string;
}

export interface MagpiePickerOption {
  id: string;
  provider: string;
  model: string;
  name: string;
  detail?: string;
  vendor?: string;
  badge?: string;
  disabled?: boolean;
  needsAction?: boolean;
  actionLabel?: string;
  onAction?: () => void;
}

/** Tiny Magpie-style signal-bar glyph showing relative reasoning intensity at a glance. */
function EffortBars({index, total}: {index: number; total: number}) {
  const ratio = total <= 1 ? 1 : (index + 1) / total;
  const filled = Math.max(1, Math.min(4, Math.ceil(ratio * 4)));
  return (
    <span className="mp-effort-bars" aria-hidden="true">
      {[1, 2, 3, 4].map(bar => (
        <span key={bar} className={`mp-effort-bar${bar <= filled ? ' is-on' : ''}`} style={{height: `${3 + bar * 2}px`}}/>
      ))}
    </span>
  );
}

/**
 * Stepped reasoning-effort slider popover inspired by Magpie's `renderEffortPicker` (`#effortRange`).
 * Always shows an explicit concrete effort level; hidden completely when `efforts` is empty.
 */
export function EffortSliderPill({
  label,
  value,
  efforts,
  disabled = false,
  onChange,
}: {
  label: string;
  value?: string;
  efforts: readonly {value: string; label?: string; recommended?: boolean; disabled?: boolean}[];
  disabled?: boolean;
  onChange: (effort: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!efforts.length) return null;

  const selectable = efforts.filter(item => !item.disabled);
  const currentIndex = Math.max(0, efforts.findIndex(item => item.value === value));
  const current = efforts[currentIndex] ?? efforts[0]!;
  const maxIndex = Math.max(0, efforts.length - 1);
  const fillPct = maxIndex > 0 ? `${(100 * currentIndex) / maxIndex}%` : '100%';
  const displayValue = current.label ?? formatEffortShort(current.value);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className="mp-effort-trigger"
        disabled={disabled || !selectable.length}
        aria-label={label}
        title={`${label}：${formatEffortLabel(current.value)}`}
      >
        <EffortBars index={currentIndex} total={efforts.length}/>
        <span className="mp-effort-trigger-prefix">思考</span>
        <strong className="mp-effort-trigger-val">{displayValue}</strong>
        <ChevronDown size={13} aria-hidden="true"/>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={6} collisionPadding={12} className="mp-positioner mp-effort-positioner">
          <Popover.Popup className="mp-effort-popup" aria-label={label}>
            <div className="mp-effort-header">
              <span>思考强度</span>
              <strong>{current.label ?? formatEffortLabel(current.value)}</strong>
            </div>
            {efforts.length > 1 && (
              <div className="mp-effort-track" style={{['--mp-fill' as string]: fillPct}}>
                <div className="mp-effort-ticks" aria-hidden="true">
                  {efforts.map((opt, idx) => (
                    <i
                      key={opt.value}
                      className={idx < currentIndex ? 'is-on' : idx === currentIndex ? 'is-cur' : ''}
                      style={{['--mp-at' as string]: maxIndex > 0 ? idx / maxIndex : 0}}
                    />
                  ))}
                </div>
                <input
                  type="range"
                  className="mp-effort-range"
                  min={0}
                  max={maxIndex}
                  step={1}
                  value={currentIndex}
                  disabled={disabled}
                  aria-label={label}
                  aria-valuetext={current.label ?? formatEffortLabel(current.value)}
                  onChange={event => {
                    const next = efforts[Number(event.target.value)];
                    if (next && !next.disabled && next.value !== value) onChange(next.value);
                  }}
                />
              </div>
            )}
            {efforts.length > 1 && (
              <div className="mp-effort-ends">
                <span>{efforts[0]!.label ?? formatEffortShort(efforts[0]!.value)}</span>
                <span>{efforts[maxIndex]!.label ?? formatEffortShort(efforts[maxIndex]!.value)}</span>
              </div>
            )}
            <div className="mp-effort-chips" role="listbox" aria-label={label}>
              {efforts.map(opt => {
                const selected = opt.value === current.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={disabled || opt.disabled}
                    className={`mp-effort-chip${selected ? ' is-selected' : ''}`}
                    onClick={() => {
                      if (!disabled && !opt.disabled) {
                        if (opt.value !== value) onChange(opt.value);
                        setOpen(false);
                      }
                    }}
                  >
                    <span>{opt.label ?? formatEffortShort(opt.value)}</span>
                    {opt.recommended && <small>推荐</small>}
                  </button>
                );
              })}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * Unified Magpie-style dual-pane Model Picker:
 * - Left vertical icon rail to jump to any Provider with one click
 * - Top search bar + refresh icon
 * - Clean grouped native model list (never fabricates or prompts for custom CLI model IDs)
 * - Side-by-side EffortSliderPill when the chosen model supports reasoning effort
 */
export function MagpieModelPicker({
  label,
  effortLabel,
  selectedId,
  selectedProvider,
  selectedName,
  selectedDetail,
  selectedProviderLabel,
  selectedVendor,
  providers,
  options,
  efforts = [],
  effortValue,
  effortDisabled = false,
  disabled = false,
  refreshing = false,
  onSelect,
  onEffortChange,
  onRefresh,
  onOpenProviders,
  footerNote,
}: {
  label: string;
  effortLabel?: string;
  selectedId: string | null;
  selectedProvider?: string;
  selectedName?: string;
  selectedDetail?: string;
  selectedProviderLabel?: string;
  selectedVendor?: string;
  providers: readonly MagpiePickerProvider[];
  options: readonly MagpiePickerOption[];
  efforts?: readonly {value: string; label?: string; recommended?: boolean; disabled?: boolean}[];
  effortValue?: string;
  effortDisabled?: boolean;
  disabled?: boolean;
  refreshing?: boolean;
  onSelect: (option: MagpiePickerOption) => void;
  onEffortChange?: (effort: string) => void;
  onRefresh?: () => void;
  onOpenProviders?: () => void;
  footerNote?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [railFilter, setRailFilter] = useState<string>('all');
  const searchInputRef = useRef<HTMLInputElement>(null);

  const showRail = providers.length > 1;
  const activeFilter = railFilter !== 'all' && providers.some(p => p.id === railFilter) ? railFilter : 'all';

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleProviders = useMemo(
    () => (activeFilter === 'all' ? providers : providers.filter(p => p.id === activeFilter)),
    [providers, activeFilter],
  );

  const filteredOptions = useMemo(() => {
    const allowedProviderIds = new Set(visibleProviders.map(p => p.id));
    return options.filter(opt => {
      if (!allowedProviderIds.has(opt.provider)) return false;
      if (!normalizedQuery) return true;
      const providerLabel = providers.find(p => p.id === opt.provider)?.label ?? opt.provider;
      return `${providerLabel} ${opt.name} ${opt.model} ${opt.detail ?? ''} ${opt.vendor ?? ''}`
        .toLocaleLowerCase()
        .includes(normalizedQuery);
    });
  }, [options, visibleProviders, normalizedQuery, providers]);

  const showEffort = Boolean(efforts.length > 0 && onEffortChange);

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (next) {
      setQuery('');
      // Default to 'all' so user sees every provider, unless only 1 provider exists
      setRailFilter('all');
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }

  return (
    <div className="mp-picker">
      <div className={`mp-controls${showEffort ? '' : ' mp-controls--single'}`}>
        <Popover.Root open={open} onOpenChange={handleOpenChange}>
          <Popover.Trigger
            className="mp-model-trigger"
            disabled={disabled}
            aria-label={label}
          >
            {selectedProvider && (
              <VendorMark vendor={selectedVendor} fallbackProvider={selectedProvider} size={17}/>
            )}
            <span className="mp-trigger-copy" title={selectedDetail ? `${selectedName} · ${selectedDetail}` : selectedName}>
              <span className="mp-trigger-name">{selectedName || '选择模型'}</span>
              {selectedDetail && <small>{selectedDetail}</small>}
            </span>
            {selectedProviderLabel && (
              <span className="mp-trigger-provider">{selectedProviderLabel}</span>
            )}
            <ChevronDown size={14} className="mp-trigger-chevron" aria-hidden="true"/>
          </Popover.Trigger>

          <Popover.Portal>
            <Popover.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={12} className="mp-positioner">
              <Popover.Popup className="mp-popup" aria-label={`${label}列表`}>
                <div className="mp-search-bar">
                  <Search size={14} className="mp-search-icon" aria-hidden="true"/>
                  <input
                    ref={searchInputRef}
                    type="search"
                    value={query}
                    placeholder="搜索模型名、ID 或 Provider…"
                    aria-label={`搜索${label}`}
                    onChange={event => setQuery(event.target.value)}
                  />
                  {onRefresh && (
                    <button
                      type="button"
                      className="mp-icon-btn"
                      title="刷新实时模型列表"
                      aria-label="刷新实时模型列表"
                      disabled={refreshing}
                      onClick={onRefresh}
                    >
                      <RefreshCw size={14} className={refreshing ? 'mp-spin' : ''} aria-hidden="true"/>
                    </button>
                  )}
                </div>

                <div className={`mp-body${showRail ? '' : ' mp-body--no-rail'}`}>
                  {showRail && (
                    <nav className="mp-rail" aria-label="按 Provider 筛选">
                      <button
                        type="button"
                        className={`mp-rail-btn${activeFilter === 'all' ? ' is-active' : ''}`}
                        title="全部 Provider"
                        aria-label="全部 Provider"
                        aria-pressed={activeFilter === 'all'}
                        onClick={() => setRailFilter('all')}
                      >
                        <LayoutGrid size={15} aria-hidden="true"/>
                      </button>
                      <span className="mp-rail-sep" aria-hidden="true"/>
                      {providers.map(provider => (
                        <button
                          key={provider.id}
                          type="button"
                          className={`mp-rail-btn${activeFilter === provider.id ? ' is-active' : ''}`}
                          title={`${provider.label}${provider.status === 'ready' ? '' : provider.status === 'loading' ? '（读取中）' : '（未就绪）'}`}
                          aria-label={`筛选 ${provider.label}`}
                          aria-pressed={activeFilter === provider.id}
                          onClick={() => setRailFilter(provider.id)}
                        >
                          <ProviderIcon provider={provider.id} size={17}/>
                          <span className={`mp-rail-dot mp-rail-dot--${provider.status}`} aria-hidden="true"/>
                        </button>
                      ))}
                    </nav>
                  )}

                  <div className="mp-list" role="listbox" aria-label={`${label}选项`}>
                    {visibleProviders.map(provider => {
                      const items = filteredOptions.filter(opt => opt.provider === provider.id);
                      if (!items.length && normalizedQuery) return null;

                      // Optionally sub-group by vendor when filtering to a single multi-vendor provider (e.g. OpenCode)
                      const distinctVendors = [...new Set(items.map(item => item.vendor).filter(Boolean))];
                      const splitByVendor = Boolean(provider.groupByVendor && activeFilter === provider.id && distinctVendors.length > 1);

                      const renderOption = (opt: MagpiePickerOption) => {
                        const isSelected = selectedId === opt.id;
                        const isBlocked = Boolean(opt.disabled && !opt.needsAction);
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            disabled={disabled || isBlocked}
                            className={`mp-option${isSelected ? ' is-selected' : ''}${opt.needsAction ? ' is-action' : ''}`}
                            onClick={() => {
                              if (disabled) return;
                              if (opt.needsAction && opt.onAction) {
                                setOpen(false);
                                opt.onAction();
                                return;
                              }
                              if (opt.disabled) return;
                              onSelect(opt);
                              setOpen(false);
                            }}
                          >
                            <VendorMark vendor={opt.vendor} fallbackProvider={opt.provider} size={16}/>
                            <span className="mp-option-copy">
                              <strong>{opt.name}</strong>
                              {opt.detail && <small>{opt.detail}</small>}
                            </span>
                            {opt.badge && <span className="mp-option-badge">{opt.badge}</span>}
                            {opt.needsAction ? (
                              <span className="mp-option-action">
                                {opt.actionLabel || '前往配置'}
                                <ArrowUpRight size={12} aria-hidden="true"/>
                              </span>
                            ) : isSelected ? (
                              <Check size={14} className="mp-option-check" aria-hidden="true"/>
                            ) : null}
                          </button>
                        );
                      };

                      return (
                        <div key={provider.id} className="mp-group" role="group" aria-label={provider.label}>
                          <div className="mp-group-head">
                            <span>{provider.label}</span>
                            {provider.status !== 'ready' && provider.onAction && (
                              <button
                                type="button"
                                className="mp-group-action"
                                onClick={() => {
                                  setOpen(false);
                                  provider.onAction?.();
                                }}
                              >
                                {provider.actionLabel || '配置'}
                                <ArrowUpRight size={11} aria-hidden="true"/>
                              </button>
                            )}
                          </div>
                          {items.length > 0 ? (
                            splitByVendor ? (
                              distinctVendors.map(vendor => (
                                <div key={vendor} className="mp-vendor-sub">
                                  <div className="mp-vendor-head">{vendor}</div>
                                  {items.filter(item => item.vendor === vendor).map(renderOption)}
                                </div>
                              ))
                            ) : (
                              items.map(renderOption)
                            )
                          ) : (
                            <div className="mp-group-empty">
                              {provider.status === 'loading'
                                ? '正在读取实时模型列表…'
                                : provider.statusNote || '当前无可用模型。'}
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {normalizedQuery && filteredOptions.length === 0 && (
                      <div className="mp-empty">没有匹配「{query.trim()}」的模型</div>
                    )}
                  </div>
                </div>

                {(onOpenProviders || footerNote) && (
                  <div className="mp-footer">
                    <span className="mp-footer-note">{footerNote || '模型与各 Provider 原生 /model 保持同步'}</span>
                    {onOpenProviders && (
                      <button
                        type="button"
                        className="mp-footer-link"
                        onClick={() => {
                          setOpen(false);
                          onOpenProviders();
                        }}
                      >
                        管理 Provider
                        <ArrowUpRight size={12} aria-hidden="true"/>
                      </button>
                    )}
                  </div>
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>

        {showEffort && onEffortChange && (
          <EffortSliderPill
            label={effortLabel ?? `${label}思考强度`}
            value={effortValue}
            efforts={efforts}
            disabled={disabled || effortDisabled}
            onChange={onEffortChange}
          />
        )}
      </div>
    </div>
  );
}
