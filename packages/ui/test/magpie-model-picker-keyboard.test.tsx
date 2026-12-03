import {beforeEach, expect, it, vi} from 'vitest';
import {isValidElement, type ReactElement, type ReactNode} from 'react';
import {Popover} from '@base-ui/react/popover';
import {MagpieModelPicker, type MagpiePickerOption, type MagpiePickerProvider} from '../src/settings/MagpieModelPicker';

const hooks = vi.hoisted(() => ({state: [] as unknown[], index: 0}));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useMemo: (make: () => unknown) => make(),
  useState: (initial: unknown) => {
    const index = hooks.index++;
    if (!(index in hooks.state)) hooks.state[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [
      hooks.state[index],
      (next: unknown) => {
        hooks.state[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(hooks.state[index]) : next;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const index = hooks.index++;
    if (!(index in hooks.state)) hooks.state[index] = {current: initial};
    return hooks.state[index];
  },
}));

type Element = ReactElement<Record<string, any>>;
function nodes(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Record<string, any>>(node)) return [];
  return [node, ...nodes(node.props.children)];
}

const providers: MagpiePickerProvider[] = [
  {id: 'codex-appserver', label: 'Codex', status: 'ready'},
  {id: 'antigravity-acp', label: 'Antigravity', status: 'ready'},
  {id: 'typesafe', label: 'TypeSafe', status: 'needs-setup'},
];

const baseOptions = (onKeyAction: () => void): MagpiePickerOption[] => [
  {id: 'codex:luna', provider: 'codex-appserver', model: 'gpt-6-luna', name: 'GPT-6 Luna'},
  {id: 'codex:retired', provider: 'codex-appserver', model: 'retired', name: 'Retired Model', disabled: true},
  {id: 'codex:sol', provider: 'codex-appserver', model: 'gpt-6.1-sol', name: 'GPT-6.1 Sol'},
  {id: 'agy:flash', provider: 'antigravity-acp', model: 'fixture-flash', name: 'Fixture Flash'},
  {id: 'agy:neon', provider: 'antigravity-acp', model: 'fixture-neon', name: 'Fixture Neon'},
  {id: 'ts:jev', provider: 'typesafe', model: 'jev-latest', name: 'Jev', needsAction: true, actionLabel: '添加密钥', onAction: onKeyAction},
];

let props: Parameters<typeof MagpieModelPicker>[0];
const onSelect = vi.fn();
const onKeyAction = vi.fn();

function render() {
  hooks.index = 0;
  return nodes(MagpieModelPicker(props));
}
function popoverRoot() {
  return render().find(node => node.type === Popover.Root)!;
}
function popup() {
  return render().find(node => node.type === Popover.Popup)!;
}
function searchInput() {
  return render().find(node => node.type === 'input' && node.props.type === 'search')!;
}
function listbox() {
  return render().find(node => node.props.role === 'listbox')!;
}
function optionButtons() {
  return render().filter(node => node.type === 'button' && node.props.role === 'option');
}
function highlightedOption() {
  return optionButtons().find(node => node.props['data-highlighted'] === 'true');
}
function railButton(label: string) {
  return render().find(node => node.type === 'button' && node.props['aria-label'] === label)!;
}
function keyEvent(key: string, extra: Record<string, unknown> = {}) {
  const preventDefault = vi.fn();
  return {key, preventDefault, defaultPrevented: false, nativeEvent: {isComposing: false}, ...extra};
}

beforeEach(() => {
  hooks.state = [];
  hooks.index = 0;
  onSelect.mockReset();
  onKeyAction.mockReset();
  props = {
    label: '选择决策模型',
    selectedId: 'codex:luna',
    selectedProvider: 'codex-appserver',
    selectedName: 'GPT-6 Luna',
    providers,
    options: baseOptions(onKeyAction),
    onSelect,
  };
});

it('supports filtering by provider rail, searching to a single match, pressing ArrowDown and Enter to select and close', () => {
  popoverRoot().props.onOpenChange(true);
  expect(popoverRoot().props.open).toBe(true);

  const input = searchInput();
  expect(input.props.role).toBe('combobox');
  expect(input.props['aria-autocomplete']).toBe('list');
  expect(input.props['aria-controls']).toBe(listbox().props.id);
  expect(input.props['aria-expanded']).toBe(true);

  // Filter to Antigravity and type "Fixture Flash" leaving a single result.
  railButton('筛选 Antigravity').props.onClick();
  searchInput().props.onChange({target: {value: 'Fixture Flash'}});

  const visible = optionButtons();
  expect(visible.map(node => node.key)).toEqual(['agy:flash']);
  expect(highlightedOption()?.key).toBe('agy:flash');
  expect(searchInput().props['aria-activedescendant']).toBe(visible[0]!.props.id);

  // ArrowDown keeps the single match highlighted, Enter selects it and closes the popover.
  const down = keyEvent('ArrowDown');
  searchInput().props.onKeyDown(down);
  expect(down.preventDefault).toHaveBeenCalledOnce();
  expect(highlightedOption()?.key).toBe('agy:flash');

  const enter = keyEvent('Enter');
  searchInput().props.onKeyDown(enter);
  expect(enter.preventDefault).toHaveBeenCalledOnce();
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({id: 'agy:flash', model: 'fixture-flash'}));
  expect(popoverRoot().props.open).toBe(false);
});

it('skips disabled options during ArrowDown/ArrowUp navigation, wraps around, and activates action rows on Enter', () => {
  popoverRoot().props.onOpenChange(true);
  // Starts highlighted on currently selected codex:luna; ArrowDown skips disabled codex:retired -> codex:sol.
  expect(highlightedOption()?.key).toBe('codex:luna');

  searchInput().props.onKeyDown(keyEvent('ArrowDown'));
  expect(highlightedOption()?.key).toBe('codex:sol');

  // ArrowUp back to codex:luna, then ArrowUp wraps to the last interactive option (ts:jev action row).
  searchInput().props.onKeyDown(keyEvent('ArrowUp'));
  expect(highlightedOption()?.key).toBe('codex:luna');
  searchInput().props.onKeyDown(keyEvent('ArrowUp'));
  expect(highlightedOption()?.key).toBe('ts:jev');

  // Pressing Enter on a needsAction row runs onAction and closes the popover without calling onSelect.
  searchInput().props.onKeyDown(keyEvent('Enter'));
  expect(onKeyAction).toHaveBeenCalledOnce();
  expect(onSelect).not.toHaveBeenCalled();
  expect(popoverRoot().props.open).toBe(false);
});

it('resyncs highlighted option cleanly when search narrows, rail changes, or catalog refreshes remove the active option', () => {
  popoverRoot().props.onOpenChange(true);
  searchInput().props.onChange({target: {value: 'Fixture'}});
  expect(highlightedOption()?.key).toBe('agy:flash');

  // Move to second match agy:neon.
  searchInput().props.onKeyDown(keyEvent('ArrowDown'));
  expect(highlightedOption()?.key).toBe('agy:neon');

  // Simulate catalog refresh that removes agy:neon; active highlight automatically resyncs to agy:flash.
  props = {
    ...props,
    options: baseOptions(onKeyAction).filter(opt => opt.id !== 'agy:neon'),
  };
  expect(highlightedOption()?.key).toBe('agy:flash');
  expect(searchInput().props['aria-activedescendant']).toBe(optionButtons().find(node => node.key === 'agy:flash')!.props.id);

  // If search yields only a disabled option, Enter is a no-op and does not select or close.
  railButton('全部 Provider').props.onClick();
  searchInput().props.onChange({target: {value: 'Retired'}});
  expect(highlightedOption()).toBeUndefined();
  expect(searchInput().props['aria-activedescendant']).toBeUndefined();
  searchInput().props.onKeyDown(keyEvent('Enter'));
  expect(onSelect).not.toHaveBeenCalled();
  expect(popoverRoot().props.open).toBe(true);
});

it('supports popup-level ArrowDown after clicking a rail button, ignores IME composition Enter, and closes on Escape', () => {
  popoverRoot().props.onOpenChange(true);
  railButton('筛选 Antigravity').props.onClick();
  // Selected codex:luna is outside Antigravity filter, so active highlight starts unset until ArrowDown.
  expect(highlightedOption()).toBeUndefined();

  const popupDown = keyEvent('ArrowDown');
  popup().props.onKeyDown(popupDown);
  expect(popupDown.preventDefault).toHaveBeenCalledOnce();
  expect(highlightedOption()?.key).toBe('agy:flash');

  // IME composing yields ArrowDown, ArrowUp, Escape, and Enter without preventing default.
  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) {
    const composing = keyEvent(key, {nativeEvent: {isComposing: true}});
    searchInput().props.onKeyDown(composing);
    expect(composing.preventDefault).not.toHaveBeenCalled();
  }
  expect(onSelect).not.toHaveBeenCalled();
  expect(popoverRoot().props.open).toBe(true);

  // Escape closes the popover cleanly.
  const esc = keyEvent('Escape');
  searchInput().props.onKeyDown(esc);
  expect(esc.preventDefault).toHaveBeenCalledOnce();
  expect(popoverRoot().props.open).toBe(false);
});

it.each(['success', 'failure'] as const)('restores focus to the trigger button after async autoSave %s re-enables the picker', outcome => {
  const triggerEl = {disabled: false, focus: vi.fn()} as unknown as HTMLButtonElement;
  const triggerNode = () => render().find(node => node.type === Popover.Trigger)!;

  // Mount trigger ref and open picker.
  triggerNode().props.ref(triggerEl);
  popoverRoot().props.onOpenChange(true);
  searchInput().props.onChange({target: {value: 'Fixture Flash'}});

  // AutoSave disables the trigger while the RPC is in flight.
  onSelect.mockImplementationOnce(() => {
    triggerEl.disabled = true;
    props = {...props, disabled: true};
  });

  searchInput().props.onKeyDown(keyEvent('Enter'));
  expect(onSelect).toHaveBeenCalledOnce();
  // Trigger is disabled during save so focus must wait instead of firing into a disabled button.
  expect(triggerEl.focus).not.toHaveBeenCalled();

  // Render the disabled saving state.
  render();
  expect(triggerEl.focus).not.toHaveBeenCalled();

  // Save finishes (either updated selection on success or reverted on failure) and re-enables trigger.
  triggerEl.disabled = false;
  props = {
    ...props,
    disabled: false,
    ...(outcome === 'success' ? {selectedId: 'agy:flash', selectedProvider: 'antigravity-acp', selectedName: 'Fixture Flash'} : {}),
  };
  render();
  expect(triggerEl.focus).toHaveBeenCalledOnce();
});

it('restores focus to a remounted trigger when an autoSave revision remounts the picker', () => {
  const firstTrigger = {disabled: false, focus: vi.fn()} as unknown as HTMLButtonElement;
  const remountedTrigger = {disabled: false, focus: vi.fn()} as unknown as HTMLButtonElement;

  const triggerNode = () => render().find(node => node.type === Popover.Trigger)!;
  triggerNode().props.ref(firstTrigger);
  popoverRoot().props.onOpenChange(true);
  searchInput().props.onChange({target: {value: 'Fixture Flash'}});

  onSelect.mockImplementationOnce(() => {
    firstTrigger.disabled = true;
    props = {...props, disabled: true};
  });
  searchInput().props.onKeyDown(keyEvent('Enter'));
  expect(firstTrigger.focus).not.toHaveBeenCalled();

  // Simulate Editor key={resetKey} unmounting the old picker and mounting a fresh enabled instance.
  triggerNode().props.ref(null);
  hooks.state = [];
  hooks.index = 0;
  props = {...props, disabled: false, selectedId: 'agy:flash', selectedProvider: 'antigravity-acp', selectedName: 'Fixture Flash'};
  triggerNode().props.ref(remountedTrigger);

  expect(remountedTrigger.focus).toHaveBeenCalledOnce();
});
