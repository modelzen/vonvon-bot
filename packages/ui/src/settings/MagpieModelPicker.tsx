import {useMemo, useRef, useState, type KeyboardEvent} from 'react';
import {Popover} from '@base-ui/react/popover';
import {ArrowUpRight, Check, ChevronDown, LayoutGrid, RefreshCw, Search} from 'lucide-react';
import {ProviderIcon, VendorMark} from './ProviderBadge';
import {formatEffortLabel, formatEffortShort} from './decision-helpers';
import './magpie-model-picker.css';

let pickerIdSequence = 0;
let pendingKeyboardFocusReturn: {label: string; expiresAt: number} | null = null;
const FOCUS_RETURN_WINDOW_MS = 10_000;

function scheduleFocus(fn: () => void) {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fn);
  else fn();
}

function shouldRestoreFocusToTrigger(trigger: HTMLButtonElement | null, searchInput?: HTMLInputElement | null): trigger is HTMLButtonElement {
  if (!trigger || trigger.disabled) return false;
  if (typeof document === 'undefined') return true;
  const active = document.activeElement;
  return !active || !active.isConnected || active === document.body || active === document.documentElement || active === trigger || (Boolean(searchInput) && active === searchInput);
}

function isImeComposing(event: KeyboardEvent<HTMLElement>): boolean {
  return Boolean(event.nativeEvent?.isComposing || event.keyCode === 229);
}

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
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const optionElementsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocusReturnRef = useRef(false);
  const prevDisabledRef = useRef(disabled);
  const idPrefixRef = useRef<string | null>(null);
  if (idPrefixRef.current === null) idPrefixRef.current = `mp-${++pickerIdSequence}`;
  const idPrefix = idPrefixRef.current;
  const listboxId = `${idPrefix}-listbox`;

  const wasDisabled = prevDisabledRef.current;
  prevDisabledRef.current = disabled;
  if (
    wasDisabled &&
    !disabled &&
    (pendingFocusReturnRef.current ||
      (pendingKeyboardFocusReturn?.label === label && Date.now() <= pendingKeyboardFocusReturn.expiresAt))
  ) {
    pendingFocusReturnRef.current = false;
    scheduleFocus(() => {
      if (pendingKeyboardFocusReturn?.label === label) pendingKeyboardFocusReturn = null;
      const trigger = triggerRef.current;
      if (shouldRestoreFocusToTrigger(trigger, searchInputRef.current)) trigger.focus();
    });
  }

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

  const {providerGroups, orderedOptions, optionDomIds} = useMemo(() => {
    const groups: Array<{
      provider: MagpiePickerProvider;
      items: MagpiePickerOption[];
      vendorGroups?: Array<{vendor?: string; items: MagpiePickerOption[]}>;
    }> = [];
    const ordered: MagpiePickerOption[] = [];
    for (const provider of visibleProviders) {
      const items = filteredOptions.filter(opt => opt.provider === provider.id);
      if (!items.length && normalizedQuery) continue;
      const distinctVendors = [...new Set(items.map(item => item.vendor).filter((vendor): vendor is string => Boolean(vendor)))];
      const splitByVendor = Boolean(
        provider.groupByVendor &&
        (activeFilter === provider.id || visibleProviders.length === 1) &&
        distinctVendors.length > 1,
      );
      if (splitByVendor) {
        const vendorGroups: Array<{vendor?: string; items: MagpiePickerOption[]}> = distinctVendors.map(vendor => ({
          vendor,
          items: items.filter(item => item.vendor === vendor),
        }));
        const ungrouped = items.filter(item => !item.vendor);
        if (ungrouped.length) vendorGroups.push({items: ungrouped});
        groups.push({provider, items, vendorGroups});
        for (const group of vendorGroups) ordered.push(...group.items);
      } else {
        groups.push({provider, items});
        ordered.push(...items);
      }
    }
    const domIds = new Map<string, string>();
    ordered.forEach((opt, index) => domIds.set(opt.id, `${idPrefix}-opt-${index}`));
    return {providerGroups: groups, orderedOptions: ordered, optionDomIds: domIds};
  }, [visibleProviders, filteredOptions, normalizedQuery, activeFilter, idPrefix]);

  const isOptionInteractive = (opt: MagpiePickerOption) =>
    !disabled && (!opt.disabled || Boolean(opt.needsAction && opt.onAction));

  const navigableOptions = useMemo(
    () => orderedOptions.filter(isOptionInteractive),
    [orderedOptions, disabled],
  );

  const activeOptionId = useMemo(() => {
    if (!navigableOptions.length) return null;
    if (highlightedId && navigableOptions.some(opt => opt.id === highlightedId)) {
      return highlightedId;
    }
    if (normalizedQuery) {
      return navigableOptions[0]!.id;
    }
    if (selectedId && navigableOptions.some(opt => opt.id === selectedId)) {
      return selectedId;
    }
    return null;
  }, [highlightedId, navigableOptions, normalizedQuery, selectedId]);

  const activeOption = activeOptionId ? navigableOptions.find(opt => opt.id === activeOptionId) : undefined;
  const activeDomId = activeOption ? optionDomIds.get(activeOption.id) : undefined;

  const showEffort = Boolean(efforts.length > 0 && onEffortChange);

  function scrollOptionIntoView(id: string) {
    optionElementsRef.current.get(id)?.scrollIntoView?.({block: 'nearest'});
  }

  function handleTriggerRef(el: HTMLButtonElement | null) {
    triggerRef.current = el;
    if (
      el &&
      !disabled &&
      !el.disabled &&
      pendingKeyboardFocusReturn &&
      pendingKeyboardFocusReturn.label === label &&
      Date.now() <= pendingKeyboardFocusReturn.expiresAt
    ) {
      pendingFocusReturnRef.current = false;
      pendingKeyboardFocusReturn = null;
      scheduleFocus(() => {
        if (shouldRestoreFocusToTrigger(triggerRef.current, searchInputRef.current)) {
          triggerRef.current.focus();
        }
      });
    }
  }

  function activateOption(opt: MagpiePickerOption, returnFocus = false) {
    if (disabled) return;
    if (opt.needsAction && opt.onAction) {
      pendingFocusReturnRef.current = false;
      if (pendingKeyboardFocusReturn?.label === label) pendingKeyboardFocusReturn = null;
      setOpen(false);
      setHighlightedId(null);
      opt.onAction();
      return;
    }
    if (opt.disabled) return;
    if (returnFocus) {
      pendingFocusReturnRef.current = true;
      pendingKeyboardFocusReturn = {label, expiresAt: Date.now() + FOCUS_RETURN_WINDOW_MS};
    } else {
      pendingFocusReturnRef.current = false;
      if (pendingKeyboardFocusReturn?.label === label) pendingKeyboardFocusReturn = null;
    }
    onSelect(opt);
    setOpen(false);
    setHighlightedId(null);
    if (returnFocus) {
      scheduleFocus(() => {
        const trigger = triggerRef.current;
        // If autoSave disabled the trigger during save, keep the token armed until re-enabled or remounted.
        if (!trigger || trigger.disabled) return;
        pendingFocusReturnRef.current = false;
        if (pendingKeyboardFocusReturn?.label === label) pendingKeyboardFocusReturn = null;
        if (shouldRestoreFocusToTrigger(trigger, searchInputRef.current)) trigger.focus();
      });
    }
  }

  function highlightEdge(edge: 'first' | 'last') {
    if (!navigableOptions.length) return;
    const next = edge === 'first' ? navigableOptions[0]! : navigableOptions[navigableOptions.length - 1]!;
    setHighlightedId(next.id);
    scrollOptionIntoView(next.id);
  }

  function moveHighlight(delta: 1 | -1) {
    if (!navigableOptions.length) return;
    const currentIndex = activeOptionId ? navigableOptions.findIndex(opt => opt.id === activeOptionId) : -1;
    const nextIndex = currentIndex === -1
      ? (delta > 0 ? 0 : navigableOptions.length - 1)
      : (currentIndex + delta + navigableOptions.length) % navigableOptions.length;
    const next = navigableOptions[nextIndex]!;
    setHighlightedId(next.id);
    scrollOptionIntoView(next.id);
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (isImeComposing(event)) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveHighlight(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveHighlight(-1);
      return;
    }
    if (!query && event.key === 'Home') {
      event.preventDefault();
      highlightEdge('first');
      return;
    }
    if (!query && event.key === 'End') {
      event.preventDefault();
      highlightEdge('last');
      return;
    }
    if (event.key === 'Enter') {
      if (activeOption) {
        event.preventDefault();
        activateOption(activeOption, true);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      handleOpenChange(false);
      scheduleFocus(() => {
        if (shouldRestoreFocusToTrigger(triggerRef.current, searchInputRef.current)) triggerRef.current.focus();
      });
    }
  }

  function handlePopupKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveHighlight(event.key === 'ArrowDown' ? 1 : -1);
      searchInputRef.current?.focus();
    }
  }

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (next) {
      pendingFocusReturnRef.current = false;
      if (pendingKeyboardFocusReturn?.label === label) pendingKeyboardFocusReturn = null;
      setQuery('');
      // Default to 'all' so user sees every provider, unless only 1 provider exists
      setRailFilter('all');
      setHighlightedId(null);
      scheduleFocus(() => searchInputRef.current?.focus());
    } else {
      setHighlightedId(null);
    }
  }

  return (
    <div className="mp-picker">
      <div className={`mp-controls${showEffort ? '' : ' mp-controls--single'}`}>
        <Popover.Root open={open} onOpenChange={handleOpenChange}>
          <Popover.Trigger
            ref={handleTriggerRef}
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
              <Popover.Popup className="mp-popup" aria-label={`${label}列表`} initialFocus={searchInputRef} onKeyDown={handlePopupKeyDown}>
                <div className="mp-search-bar">
                  <Search size={14} className="mp-search-icon" aria-hidden="true"/>
                  <input
                    ref={searchInputRef}
                    type="search"
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={open}
                    aria-controls={listboxId}
                    aria-activedescendant={activeDomId}
                    value={query}
                    placeholder="搜索模型名、ID 或 Provider…"
                    aria-label={`搜索${label}`}
                    onChange={event => {
                      setQuery(event.target.value);
                      setHighlightedId(null);
                    }}
                    onKeyDown={handleSearchKeyDown}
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
                        onClick={() => {
                          setRailFilter('all');
                          setHighlightedId(null);
                        }}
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
                          onClick={() => {
                            setRailFilter(provider.id);
                            setHighlightedId(null);
                          }}
                        >
                          <ProviderIcon provider={provider.id} size={17}/>
                          <span className={`mp-rail-dot mp-rail-dot--${provider.status}`} aria-hidden="true"/>
                        </button>
                      ))}
                    </nav>
                  )}

                  <div id={listboxId} className="mp-list" role="listbox" aria-label={`${label}选项`}>
                    {providerGroups.map(({provider, items, vendorGroups}) => {
                      const renderOption = (opt: MagpiePickerOption) => {
                        const isSelected = selectedId === opt.id;
                        const isHighlighted = activeOptionId === opt.id;
                        const isBlocked = Boolean(opt.disabled && !opt.needsAction);
                        return (
                          <button
                            key={opt.id}
                            id={optionDomIds.get(opt.id)}
                            ref={el => {
                              if (el) optionElementsRef.current.set(opt.id, el);
                              else optionElementsRef.current.delete(opt.id);
                            }}
                            type="button"
                            role="option"
                            tabIndex={-1}
                            aria-selected={isSelected}
                            data-highlighted={isHighlighted ? 'true' : undefined}
                            disabled={disabled || isBlocked}
                            className={`mp-option${isSelected ? ' is-selected' : ''}${isHighlighted ? ' is-highlighted' : ''}${opt.needsAction ? ' is-action' : ''}`}
                            onMouseMove={() => {
                              if (isOptionInteractive(opt) && highlightedId !== opt.id) {
                                setHighlightedId(opt.id);
                              }
                            }}
                            onClick={() => activateOption(opt)}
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
                            vendorGroups ? (
                              vendorGroups.map((group, idx) => (
                                <div key={group.vendor ?? `other-${idx}`} className="mp-vendor-sub">
                                  {group.vendor && <div className="mp-vendor-head">{group.vendor}</div>}
                                  {group.items.map(renderOption)}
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
