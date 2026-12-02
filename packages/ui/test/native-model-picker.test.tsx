import {beforeEach, expect, it, vi} from 'vitest';
import {isValidElement, type ReactElement, type ReactNode} from 'react';
import type {ModelCatalog} from '@vonvon/protocol';
import {EffortSliderPill, MagpieModelPicker} from '../src/settings/MagpieModelPicker';
import {NativeModelPicker, type NativeModelValue} from '../src/settings/NativeModelPicker';

const hooks = vi.hoisted(() => ({state: [] as unknown[], index: 0}));
vi.mock('react', async original => ({...await original<typeof import('react')>(),
  useMemo: (make: () => unknown) => make(),
  useState: (initial: unknown) => {const index = hooks.index++; if (!(index in hooks.state)) hooks.state[index] = typeof initial === 'function' ? initial() : initial; return [hooks.state[index], (next: unknown) => {hooks.state[index] = typeof next === 'function' ? next(hooks.state[index]) : next;}];},
  useRef: (initial: unknown) => {const index = hooks.index++; if (!(index in hooks.state)) hooks.state[index] = {current: initial}; return hooks.state[index];},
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

const model = (id: string, defaultEffort: 'low' | 'high' = 'low', hidden = false, supportedEfforts: string[] = ['low', 'high']): ModelCatalog['models'][number] => ({
  id, displayName: id, description: '', hidden, isDefault: false, defaultEffort, supportedEfforts,
});
const catalog = (backend: string, models: ModelCatalog['models'], state: ModelCatalog['state'] = 'ready'): ModelCatalog => ({
  backend, state, source: 'backend-provided', observedAt: '2026-10-26T00:00:00Z', titleEfforts: ['low', 'medium', 'high'], models,
});
const catalogs: Partial<Record<string, ModelCatalog>> = {
  'codex-appserver': catalog('codex-appserver', [model('gpt-6-luna'), model('gpt-6.1-sol', 'high'), model('hidden', 'low', true)]),
  'claude-agent': catalog('claude-agent', [model('haiku'), model('sonnet', 'high')]),
  'antigravity-acp': catalog('antigravity-acp', [model('gemini-4-neon', 'high', false, ['low', 'medium', 'high', 'xhigh'])]),
  'opencode-acp': catalog('opencode-acp', [model('deepseek/deepseek-chat', 'low', false, [])]),
  'dsh-acp': catalog('dsh-acp', [model('deepseek/deepseek-reasoner', 'high', false, ['low', 'medium', 'high'])]),
};
const changed = vi.fn();
const retry = vi.fn();
let props: Parameters<typeof NativeModelPicker>[0];
function render() {hooks.index = 0; return nodes(NativeModelPicker(props));}
const picker = () => render().find(node => node.type === MagpieModelPicker)!;
const effort = () => render().find(node => node.type === EffortSliderPill);
const key = (backend: string, modelId?: string) => JSON.stringify([backend, modelId ?? null]);
const option = (backend: string, modelId?: string) => picker().props.options.find((entry: any) => entry.id === key(backend, modelId));

beforeEach(() => {
  hooks.state = [];
  hooks.index = 0;
  changed.mockReset();
  retry.mockReset();
  props = {
    label: '标题模型',
    value: {backend: 'codex-appserver', selection: {kind: 'explicit', model: 'gpt-6-luna', effort: 'high'}},
    catalogs,
    onChange: changed,
    onRetry: retry,
  };
  changed.mockImplementation((value: NativeModelValue) => {props.value = value;});
});

it('selects provider and model across Codex, Claude, Antigravity and OpenCode using each model default effort', () => {
  picker().props.onSelect(option('claude-agent', 'sonnet'));
  expect(changed).toHaveBeenLastCalledWith({backend: 'claude-agent', selection: {kind: 'explicit', model: 'sonnet', effort: 'high'}});
  picker().props.onSelect(option('antigravity-acp', 'gemini-4-neon'));
  expect(changed).toHaveBeenLastCalledWith({backend: 'antigravity-acp', selection: {kind: 'explicit', model: 'gemini-4-neon', effort: 'high'}});
  picker().props.onSelect(option('dsh-acp', 'deepseek/deepseek-reasoner'));
  expect(changed).toHaveBeenLastCalledWith({backend: 'dsh-acp', selection: {kind: 'explicit', model: 'deepseek/deepseek-reasoner', effort: 'high'}});
  expect(picker().props.providers.find((p: {id: string; groupByVendor?: boolean}) => p.id === 'dsh-acp')?.groupByVendor).toBe(true);
  picker().props.onSelect(option('opencode-acp', 'deepseek/deepseek-chat'));
  expect(changed).toHaveBeenLastCalledWith({backend: 'opencode-acp', selection: {kind: 'explicit', model: 'deepseek/deepseek-chat', effort: 'low'}});
  // Model without supportedEfforts hides the effort slider.
  expect(effort()).toBeUndefined();
  expect(content(render())).not.toContain('自定义模型 ID');
});

it('preserves a saved effort on reselect and accepts only supported effort changes', () => {
  picker().props.onSelect(option('codex-appserver', 'gpt-6-luna'));
  expect(changed).not.toHaveBeenCalled();
  effort()!.props.onChange('ultra');
  effort()!.props.onChange('');
  expect(changed).not.toHaveBeenCalled();
  effort()!.props.onChange('low');
  expect(changed).toHaveBeenCalledExactlyOnceWith({backend: 'codex-appserver', selection: {kind: 'explicit', model: 'gpt-6-luna', effort: 'low'}});
});

it('offers a default per provider and describes inheritance clearly without custom ID inputs', () => {
  props.label = '评论模型';
  props.allowDefault = true;
  props.inherited = {backend: 'claude-agent', selection: {kind: 'explicit', model: 'haiku', effort: 'low'}};
  picker().props.onSelect(option('claude-agent'));
  expect(changed).toHaveBeenCalledExactlyOnceWith({backend: 'claude-agent', selection: {kind: 'default'}});
  expect(picker().props.selectedName).toBe('使用 Bot 默认模型');
  expect(content(render())).toContain('当前使用 Claude · haiku · 低 · low，随 Bot 默认模型设置更新');
  expect(effort()).toBeUndefined();
  expect(option('codex-appserver')).toBeDefined();
  expect(option('claude-agent')).toBeDefined();
  expect(option('antigravity-acp')).toBeDefined();
  expect(content(render())).not.toContain('自定义模型 ID');
});

it('keeps the title empty until a model is selected and retains unavailable saved models truthfully', () => {
  props.value = {backend: 'codex-appserver', selection: {kind: 'default'}};
  expect(picker().props.selectedId).toBeNull();
  expect(picker().props.selectedName).toBe('选择模型');
  expect(option('codex-appserver')).toBeUndefined();

  props.value = {backend: 'codex-appserver', selection: {kind: 'explicit', model: 'retired', effort: 'ultra'}};
  expect(picker().props.selectedName).toBe('retired');
  expect(option('codex-appserver', 'retired')?.disabled).toBe(true);
  expect(option('codex-appserver', 'retired')?.detail).toContain('已保存，当前目录未列出');
  picker().props.onSelect(option('codex-appserver', 'retired'));
  expect(changed).not.toHaveBeenCalled();
});

it('supports fallback catalogs, blocks unavailable models, triggers refresh and enforces readonly', () => {
  props.allowDefault = true;
  props.catalogs = {...catalogs, 'codex-appserver': {...catalogs['codex-appserver']!, state: 'unavailable', error: '读取失败'}};
  expect(option('codex-appserver', 'gpt-6.1-sol')?.disabled).toBe(true);
  picker().props.onSelect(option('codex-appserver', 'gpt-6.1-sol'));
  expect(changed).not.toHaveBeenCalled();
  render().find(node => node.type === 'button' && node.props['aria-label'] === '刷新实时模型列表')!.props.onClick();
  expect(retry).toHaveBeenCalledOnce();

  props.catalogs = {...catalogs, 'claude-agent': {...catalogs['claude-agent']!, state: 'fallback'}};
  picker().props.onSelect(option('claude-agent', 'haiku'));
  expect(changed).toHaveBeenCalledOnce();

  changed.mockClear();
  props.disabled = true;
  picker().props.onSelect(option('codex-appserver', 'gpt-6.1-sol'));
  effort()?.props.onChange('low');
  expect(changed).not.toHaveBeenCalled();
});

it('limits options to requested providerIds when supplied', () => {
  props.providerIds = ['claude-agent'];
  expect(option('codex-appserver', 'gpt-6.1-sol')).toBeUndefined();
  expect(option('antigravity-acp', 'gemini-4-neon')).toBeUndefined();
  expect(option('claude-agent', 'haiku')).toBeDefined();
});

it('groups opaque DSH JSON-tuple models under a single OpenRouter vendor sub-group and preserves exact model IDs', () => {
  props.providerIds = ['dsh-acp'];
  props.value = {backend: 'dsh-acp', selection: {kind: 'explicit', model: '["deepseek","deepseek-reasoner"]', effort: 'high'}};
  props.catalogs = {
    'dsh-acp': catalog('dsh-acp', [
      {...model('["deepseek","deepseek-reasoner"]', 'high', false, ['low', 'medium', 'high']), displayName: 'DeepSeek Reasoner', vendor: 'DeepSeek'},
      {...model('["openrouter","openai/gpt-5"]', 'low', false, []), displayName: 'GPT-5', vendor: 'OpenRouter'},
      {...model('["openrouter","anthropic/claude-sonnet-4"]', 'low', false, []), displayName: 'Claude Sonnet 4', vendor: 'OpenRouter'},
    ]),
  };
  const tree = render();
  const vendorHeaders = tree
    .filter(node => node.type === 'div' && node.props.className === 'mp-vendor-head')
    .map(node => content(node));
  expect(vendorHeaders).toEqual(['DeepSeek', 'OpenRouter']);
  const openRouterSub = tree.find(node => node.type === 'div' && node.props.className === 'mp-vendor-sub' && content(node).includes('OpenRouter'));
  expect(openRouterSub).toBeDefined();
  expect(content(openRouterSub)).toContain('GPT-5');
  expect(content(openRouterSub)).toContain('Claude Sonnet 4');

  picker().props.onSelect(option('dsh-acp', '["openrouter","openai/gpt-5"]'));
  expect(changed).toHaveBeenLastCalledWith({
    backend: 'dsh-acp',
    selection: {kind: 'explicit', model: '["openrouter","openai/gpt-5"]', effort: 'low'},
  });
});
