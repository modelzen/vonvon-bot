import {beforeEach, expect, it, vi} from 'vitest';
import {isValidElement, type ReactElement, type ReactNode} from 'react';
import {type DecisionReasoningEffort} from '@vonvon/protocol';
import {EffortSliderPill, MagpieModelPicker} from '../src/settings/MagpieModelPicker';
import {DecisionPicker, decisionPickerModels, chosenDecisionModel, type DecisionCatalogs, type DecisionPickerValue} from '../src/settings/DecisionPicker';

const hooks = vi.hoisted(() => ({state: [] as unknown[], index: 0}));
vi.mock('react', async original => ({...await original<typeof import('react')>(),
  useId: () => 'decision-model-label',
  useRef: (initial: unknown) => {const index = hooks.index++; if (!(index in hooks.state)) hooks.state[index] = {current: initial}; return hooks.state[index];},
  useMemo: (make: () => unknown) => make(),
  useState: (initial: unknown) => {const index = hooks.index++; if (!(index in hooks.state)) hooks.state[index] = typeof initial === 'function' ? initial() : initial; return [hooks.state[index], (next: unknown) => {hooks.state[index] = typeof next === 'function' ? next(hooks.state[index]) : next;}];},
}));

type Element = ReactElement<Record<string, any>>;
function nodes(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Record<string, any>>(node)) return [];
  if (node.type === MagpieModelPicker || node.type === EffortSliderPill) {
    return [node, ...nodes((node.type as (props: any) => ReactNode)(node.props))];
  }
  return [node, ...nodes(node.props.children)];
}
function content(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(content).join('');
  return isValidElement<Record<string, any>>(node) ? content(node.props.children) : '';
}

const model = (id: string, efforts: DecisionReasoningEffort[], hidden = false) => ({
  id,
  displayName: id === 'haiku' ? 'Haiku' : id,
  description: '',
  hidden,
  isDefault: false,
  defaultEffort: (efforts[0] ?? 'low') as DecisionReasoningEffort,
  supportedEfforts: efforts,
});
const catalogs: DecisionCatalogs = {
  'codex-appserver': {kind: 'providerModels', backend: 'codex-appserver', state: 'ready', models: [model('gpt-6-luna', ['minimal', 'low', 'high']), model('gpt-6.1-sol', ['none', 'low', 'high']), model('hidden-model', ['low'], true)]},
  'claude-agent': {kind: 'providerModels', backend: 'claude-agent', state: 'ready', models: [model('haiku', ['low', 'high']), model('sonnet', ['low', 'high'])]},
  'antigravity-acp': {kind: 'providerModels', backend: 'antigravity-acp', state: 'ready', models: [model('gemini-3-flash', ['low', 'medium', 'high']), model('gemini-4-neon', ['low', 'medium', 'high', 'xhigh']), model('gemini-fast-fixed', [])]},
  'opencode-acp': {kind: 'providerModels', backend: 'opencode-acp', state: 'ready', models: [model('deepseek/deepseek-chat', [])]},
  'dsh-acp': {kind: 'providerModels', backend: 'dsh-acp', state: 'ready', models: [model('deepseek/deepseek-reasoner', ['low', 'medium', 'high'])]},
};
const jevModels = [{id: 'jev-latest', displayName: 'Jev'}];
const changed = vi.fn();
const manage = vi.fn();
let props: Parameters<typeof DecisionPicker>[0];
function render() {hooks.index = 0; return nodes(DecisionPicker(props));}
const picker = () => render().find(node => node.type === MagpieModelPicker)!;
const effort = () => render().find(node => node.type === EffortSliderPill);
const key = (provider: string, modelId: string) => JSON.stringify([provider, modelId]);
const option = (provider: string, modelId: string) => picker().props.options.find((item: any) => item.id === key(provider, modelId));
const optionButton = (provider: string, modelId: string) => render().find(node => node.type === 'button' && node.props.role === 'option' && node.key === key(provider, modelId))!;

beforeEach(() => {
  hooks.state = [];
  hooks.index = 0;
  changed.mockReset();
  manage.mockReset();
  props = {
    value: {provider: 'codex-appserver', model: 'gpt-6-luna', effort: 'high'},
    catalogs,
    jevModels,
    keyState: 'ready',
    context: 'global',
    onChange: changed,
    onManageKey: manage,
  };
  changed.mockImplementation((value: DecisionPickerValue) => {props.value = value;});
});

it('shows only visible catalog models across tool-less judge providers (Codex, Claude, Antigravity) and excludes OpenCode', () => {
  const models = decisionPickerModels({catalogs, jevModels});
  expect(models.map(entry => entry.model)).not.toContain('hidden-model');
  expect(models.map(entry => entry.provider)).not.toContain('opencode-acp');
  expect(models.map(entry => entry.provider)).not.toContain('dsh-acp');
  expect(option('opencode-acp', 'deepseek/deepseek-chat')).toBeUndefined();
  expect(option('dsh-acp', 'deepseek/deepseek-reasoner')).toBeUndefined();
  expect(models.filter(entry => entry.recommended).map(entry => [entry.provider, entry.model])).toEqual([
    ['codex-appserver', 'gpt-6-luna'],
    ['claude-agent', 'haiku'],
    ['antigravity-acp', 'gemini-3-flash'],
  ]);
  expect(option('claude-agent', 'haiku')?.badge).toBe('推荐');
  expect(option('codex-appserver', 'gpt-6-luna')?.badge).toBe('推荐');
  expect(option('antigravity-acp', 'gemini-3-flash')?.badge).toBe('推荐');
  expect(option('claude-agent', 'sonnet')?.badge).toBeUndefined();
  expect(content(render())).not.toContain('自定义模型 ID');
  expect(changed).not.toHaveBeenCalled();
});

it('selects a provider and model together, choosing off/low/empty effort strictly by model capabilities', () => {
  picker().props.onSelect(option('codex-appserver', 'gpt-6.1-sol'));
  expect(changed).toHaveBeenLastCalledWith({provider: 'codex-appserver', model: 'gpt-6.1-sol', effort: 'none'});
  picker().props.onSelect(option('codex-appserver', 'gpt-6-luna'));
  expect(changed).toHaveBeenLastCalledWith({provider: 'codex-appserver', model: 'gpt-6-luna', effort: 'low'});
  picker().props.onSelect(option('antigravity-acp', 'gemini-3-flash'));
  expect(changed).toHaveBeenLastCalledWith({provider: 'antigravity-acp', model: 'gemini-3-flash', effort: 'low'});
  picker().props.onSelect(option('antigravity-acp', 'gemini-fast-fixed'));
  expect(changed).toHaveBeenLastCalledWith({provider: 'antigravity-acp', model: 'gemini-fast-fixed'});
  // Model with empty supportedEfforts hides the effort slider completely.
  expect(effort()).toBeUndefined();
  picker().props.onSelect(option('claude-agent', 'haiku'));
  expect(changed).toHaveBeenLastCalledWith({provider: 'claude-agent', model: 'haiku'});
  expect(effort()?.props.value).toBe('');
  expect(effort()?.props.efforts.find((opt: {recommended?: boolean}) => opt.recommended)).toMatchObject({value: '', label: '关闭思考'});
});

it('does not rewrite a saved effort while rendering and changes only effort via the stepped slider', () => {
  expect(effort()?.props.value).toBe('high');
  expect(changed).not.toHaveBeenCalled();
  effort()!.props.onChange('low');
  expect(changed).toHaveBeenCalledExactlyOnceWith({provider: 'codex-appserver', model: 'gpt-6-luna', effort: 'low'});
});

it.each(['global', 'group'] as const)('Jev has no effort in %s, even if an old value includes one', context => {
  props.context = context;
  picker().props.onSelect(option('typesafe', 'jev-latest'));
  expect(changed).toHaveBeenCalledExactlyOnceWith({provider: 'typesafe', model: 'jev-latest'});
  expect(effort()).toBeUndefined();
  props.value = {provider: 'typesafe', model: 'jev-latest', effort: 'high'};
  expect(effort()).toBeUndefined();
  expect(chosenDecisionModel({id: 'x', provider: 'typesafe', model: 'jev-latest', name: 'Jev', efforts: ['high']})).toEqual({provider: 'typesafe', model: 'jev-latest'});
});

it.each(['missing', 'invalid', 'unreadable', 'loading'] as const)('Jev %s key guides from its option row without changing value', keyState => {
  props.keyState = keyState;
  const original = {...props.value};
  const row = optionButton('typesafe', 'jev-latest');
  expect(content(row)).toContain(keyState === 'missing' ? '添加密钥' : '检查密钥');
  row.props.onClick();
  expect(manage).toHaveBeenCalledOnce();
  expect(props.value).toEqual(original);
  expect(changed).not.toHaveBeenCalled();
});

it('uses a settings destination in groups and never renders a local secret input or manual custom ID input', () => {
  props.context = 'group';
  props.keyState = 'missing';
  const row = optionButton('typesafe', 'jev-latest');
  expect(content(row)).toContain('前往设置');
  expect(content(row)).not.toContain('添加密钥');
  row.props.onClick();
  expect(manage).toHaveBeenCalledOnce();
  expect(render().some(node => node.type === 'input' && node.props.type === 'password')).toBe(false);
  expect(content(render())).not.toContain('跟随全局默认');
  expect(content(render())).not.toContain('自定义模型 ID');
});

it('allows Jev only after the key state becomes ready', () => {
  props.keyState = 'missing';
  picker().props.onSelect(option('typesafe', 'jev-latest'));
  expect(changed).not.toHaveBeenCalled();
  props.keyState = 'ready';
  picker().props.onSelect(option('typesafe', 'jev-latest'));
  expect(changed).toHaveBeenCalledExactlyOnceWith({provider: 'typesafe', model: 'jev-latest'});
});

it('keeps an unavailable saved model visible without silently substituting another model', () => {
  props.value = {provider: 'codex-appserver', model: 'retired-model', effort: 'high'};
  expect(picker().props.selectedId).toBe(key('codex-appserver', 'retired-model'));
  expect(option('codex-appserver', 'retired-model')?.disabled).toBe(true);
  expect(option('codex-appserver', 'retired-model')?.detail).toContain('已保存');
  expect(effort()?.props.value).toBe('high');
  picker().props.onSelect(option('codex-appserver', 'retired-model'));
  expect(changed).not.toHaveBeenCalled();
});

it('filters by provider rail and search input without changing selection', () => {
  const railClaude = render().find(node => node.type === 'button' && node.props['aria-label'] === '筛选 Claude')!;
  railClaude.props.onClick();
  const visibleIds = render().filter(node => node.type === 'button' && node.props.role === 'option' && String(node.props.className).includes('mp-option')).map(node => node.key);
  expect(visibleIds).toEqual([key('claude-agent', 'haiku'), key('claude-agent', 'sonnet')]);
  const railAll = render().find(node => node.type === 'button' && node.props['aria-label'] === '全部 Provider')!;
  railAll.props.onClick();
  const search = render().find(node => node.type === 'input' && node.props.type === 'search')!;
  search.props.onChange({target: {value: 'gemini'}});
  expect(render().filter(node => node.type === 'button' && node.props.role === 'option' && String(node.props.className).includes('mp-option')).map(node => node.key)).toEqual([
    key('antigravity-acp', 'gemini-3-flash'),
    key('antigravity-acp', 'gemini-4-neon'),
    key('antigravity-acp', 'gemini-fast-fixed'),
  ]);
  expect(changed).not.toHaveBeenCalled();
});

it('blocks unavailable providers and readonly model and effort callbacks', () => {
  props.availableProviders = ['codex-appserver'];
  expect(option('claude-agent', 'haiku')?.disabled).toBe(true);
  picker().props.onSelect(option('claude-agent', 'haiku'));
  props.disabled = true;
  props.keyState = 'missing';
  picker().props.onSelect(option('codex-appserver', 'gpt-6.1-sol'));
  picker().props.onSelect(option('typesafe', 'jev-latest'));
  effort()!.props.onChange('low');
  expect(changed).not.toHaveBeenCalled();
  expect(manage).not.toHaveBeenCalled();
});

it('reselecting the current catalog model preserves an explicit effort and ignores invalid efforts', () => {
  picker().props.onSelect(option('codex-appserver', 'gpt-6-luna'));
  expect(props.value).toEqual({provider: 'codex-appserver', model: 'gpt-6-luna', effort: 'high'});
  effort()!.props.onChange('not-supported');
  props.catalogs = {};
  effort()!.props.onChange('low');
  expect(props.value?.effort).toBe('high');
  expect(changed).not.toHaveBeenCalled();
});

it('keeps Claude alias identities and disambiguates duplicate display names', () => {
  const aliases = ['haiku', 'sonnet', 'opus', 'opusplan', 'haiku[1m]', 'sonnet[1m]', 'opus[1m]'];
  props.catalogs = {...catalogs, 'claude-agent': {...catalogs['claude-agent']!, models: aliases.map(id => ({...model(id, ['low', 'high']), displayName: 'deepseek-flash[1m]'}))}};
  const mapped = decisionPickerModels({catalogs: props.catalogs}).filter(entry => entry.provider === 'claude-agent');
  expect(mapped.map(entry => [entry.model, entry.name, entry.detail])).toEqual([
    ['haiku', 'Haiku', 'deepseek-flash[1m]'], ['sonnet', 'Sonnet', 'deepseek-flash[1m]'], ['opus', 'Opus', 'deepseek-flash[1m]'], ['opusplan', 'Opus Plan', 'deepseek-flash[1m]'],
    ['haiku[1m]', 'Haiku · 1M', 'deepseek-flash[1m]'], ['sonnet[1m]', 'Sonnet · 1M', 'deepseek-flash[1m]'], ['opus[1m]', 'Opus · 1M', 'deepseek-flash[1m]'],
  ]);
  expect(mapped.filter(entry => entry.recommended).map(entry => entry.model)).toEqual(['haiku']);
  picker().props.onSelect(option('claude-agent', 'haiku'));
  expect(changed).toHaveBeenCalledExactlyOnceWith({provider: 'claude-agent', model: 'haiku'});
});

it('lists hosted Jev services independently and describes a missing custom endpoint separately from a missing key', () => {
  props.context = 'group';
  props.decisionServices = [
    {provider: 'typesafe', models: jevModels, keyState: 'ready'},
    {provider: 'openrouter', models: [{id: 'typesafe/jev-1.14', displayName: 'Jev'}], keyState: 'missing'},
    {provider: 'vercel', models: [{id: 'typesafe-ai/jev', displayName: 'Jev'}], keyState: 'ready'},
    {provider: 'custom', models: [{id: 'jev-latest', displayName: 'Jev / System One'}], keyState: 'ready', endpointConfigured: false},
  ];
  props.availableProviders = [];
  expect(option('custom', 'jev-latest')?.detail).toContain('接口地址未配置');
  optionButton('custom', 'jev-latest').props.onClick();
  expect(manage).toHaveBeenLastCalledWith('custom');
  expect(changed).not.toHaveBeenCalled();
  picker().props.onSelect(option('vercel', 'typesafe-ai/jev'));
  expect(changed).toHaveBeenLastCalledWith({provider: 'vercel', model: 'typesafe-ai/jev'});
});
