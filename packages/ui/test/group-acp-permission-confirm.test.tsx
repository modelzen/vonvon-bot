import {beforeEach, expect, it, vi} from 'vitest';
import {isValidElement, type ReactElement, type ReactNode} from 'react';
import {
  FULL_ACCESS_WARNING,
  agentIdSchema,
  type DesktopSnapshot,
  type ModelCatalog,
  type ProjectSettingsView,
  type SettingsReply,
  type SettingsRequest,
} from '@vonvon/protocol';
import {permissionValue} from './permission-fixture';
import {GroupSettingsContent, ModelAccessChoices, ModelAccessFields} from '../src/settings/GroupDesignSettings';
import {Catalog, Editor} from '../src/settings/SettingsPanel';
import {judgeLabel} from '../src/settings/judgeChoice';

type Slot = {
  states: unknown[];
  refs: Array<{current: unknown}>;
  effects: Array<{deps?: unknown[]; cleanup?: () => void}>;
  memos: Array<{deps?: unknown[]; value: unknown}>;
  state: number;
  ref: number;
  effect: number;
  memo: number;
};

const harness = vi.hoisted(() => ({
  slots: {} as Record<string, Slot>,
  active: '',
  pending: [] as Array<() => void>,
  client: {
    settings: vi.fn(),
    environment: vi.fn(),
    snapshot: vi.fn(),
    collaboration: vi.fn(),
  },
}));

vi.mock('react', async original => {
  const memo = (factory: () => unknown, deps?: unknown[]) => {
    const slot = harness.slots[harness.active]!;
    const index = slot.memo++;
    const old = slot.memos[index];
    if (old?.deps && deps && deps.length === old.deps.length && deps.every((value, at) => Object.is(value, old.deps![at]))) {
      return old.value;
    }
    const value = factory();
    slot.memos[index] = {deps, value};
    return value;
  };
  return {
    ...await original<typeof import('react')>(),
    useState: (initial: unknown) => {
      const slot = harness.slots[harness.active]!;
      const index = slot.state++;
      if (!(index in slot.states)) slot.states[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      return [
        slot.states[index],
        (next: unknown) => {
          slot.states[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slot.states[index]) : next;
        },
      ];
    },
    useRef: (initial: unknown) => {
      const slot = harness.slots[harness.active]!;
      return slot.refs[slot.ref++] ??= {current: initial};
    },
    useContext: () => [],
    useId: () => 'acp-confirm-id',
    useCallback: (callback: unknown, deps?: unknown[]) => memo(() => callback, deps),
    useEffect: (effect: () => (() => void) | void, deps?: unknown[]) => {
      const slot = harness.slots[harness.active]!;
      const index = slot.effect++;
      const old = slot.effects[index];
      if (old?.deps && deps && deps.length === old.deps.length && deps.every((value, at) => Object.is(value, old.deps![at]))) return;
      harness.pending.push(() => {
        old?.cleanup?.();
        slot.effects[index] = {deps, cleanup: effect() || undefined};
      });
    },
  };
});

vi.mock('../src/client-context', async original => ({
  ...await original<typeof import('../src/client-context')>(),
  useActiveDevice: () => ({id: 'local', isRemote: false, name: '这台电脑', mode: 'full', capabilities: []}),
  useClient: () => harness.client,
}));
vi.mock('../src/settings/DraftGuard', () => ({
  useDraftGuard: () => ({navigate: (action: () => void) => action()}),
  useDraft: () => {},
}));

type Element = ReactElement<Record<string, any>>;
function nodes(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Record<string, any>>(node)) return [];
  return [node, ...nodes(node.props.children), ...nodes(node.props.trailing), ...nodes(node.props.action)];
}
function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  return isValidElement<Record<string, any>>(node) ? textContent(node.props.children) : '';
}
function renderAt(name: string, make: () => ReactNode) {
  const slot = harness.slots[name] ??= {states: [], refs: [], effects: [], memos: [], state: 0, ref: 0, effect: 0, memo: 0};
  slot.state = slot.ref = slot.effect = slot.memo = 0;
  harness.active = name;
  const result = make();
  for (const effect of harness.pending.splice(0)) effect();
  return result;
}
async function flush() {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

const botId = agentIdSchema.parse('cli_acp_test');
const makeTools = (modeOverride?: Partial<Record<'antigravity' | 'dsh', ('qa' | 'write' | 'full')[]>>): DesktopSnapshot['tools'] => [
  {tool: 'codex', backendId: 'codex-appserver', supportedModes: ['qa', 'write', 'full'], installation: 'installed', authentication: 'signedIn', version: '1.0'},
  {tool: 'antigravity', backendId: 'antigravity-acp', supportedModes: modeOverride?.antigravity ?? ['qa', 'write', 'full'], installation: 'installed', authentication: 'signedIn', version: '1.0'},
  {tool: 'dsh', backendId: 'dsh-acp', supportedModes: modeOverride?.dsh ?? ['qa', 'write', 'full'], installation: 'installed', authentication: 'signedIn', version: '1.0'},
];
let tools: DesktopSnapshot['tools'] = makeTools();
const catalogs: Record<string, ModelCatalog> = {
  'codex-appserver': {
    backend: 'codex-appserver',
    state: 'ready',
    source: 'backend-provided',
    observedAt: 1,
    titleEfforts: ['low', 'high'],
    models: [{id: 'gpt-6-luna', displayName: 'GPT-6 Luna', description: '', isDefault: true, hidden: false, supportedEfforts: ['low', 'high'], defaultEffort: 'low'}],
  },
  'antigravity-acp': {
    backend: 'antigravity-acp',
    state: 'ready',
    source: 'backend-provided',
    observedAt: 1,
    titleEfforts: ['low', 'high'],
    models: [{id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', description: '', isDefault: true, hidden: false, supportedEfforts: ['low', 'high'], defaultEffort: 'high'}],
  },
  'dsh-acp': {
    backend: 'dsh-acp',
    state: 'ready',
    source: 'backend-provided',
    observedAt: 1,
    titleEfforts: [],
    models: [{id: '["deepseek-official","deepseek-v4-flash"]', displayName: 'DeepSeek V4 Flash', description: '', isDefault: true, hidden: false, supportedEfforts: ['off', 'low', 'high'], defaultEffort: 'high'}],
  },
};

const section = <T,>(stored: T, revision = 'rev-1', effective: T = stored) => ({
  stored,
  effective,
  revision,
  access: {kind: 'writable' as const},
  apply: [],
});

function makeView(permMode: 'qa' | 'write' | 'full', effectivePermMode: 'qa' | 'write' | 'full' = permMode): ProjectSettingsView {
  return {
    scope: {kind: 'project', botId, projectName: '测试群'},
    identity: {chatId: 'oc_acp', backend: 'codex-appserver', cwd: '/repo', kind: 'threads'},
    sections: {
      permission: section(permissionValue(permMode), 'perm-r1', permissionValue(effectivePermMode)),
      response: section({noMention: false}),
      model: section({selection: {kind: 'default'}}),
      modelAccess: section({backend: 'codex-appserver', models: ['gpt-6-luna'], efforts: ['low'], defaultModel: 'gpt-6-luna', defaultEffort: 'low'}, 'ma-r1'),
    },
    members: {openIds: [], revision: 'm1'},
  };
}

function mountModelEditor(view: ProjectSettingsView, dm = false, refresh = vi.fn(async () => {})) {
  const render = () => {
    const content = nodes(renderAt('content', () => GroupSettingsContent({view, refresh, tab: 'model', tools, dm})));
    const editor = content.find(node => node.type === Editor && node.props.title === '模型设置')!;
    const editorNodes = nodes(renderAt('editor', () => Editor(editor.props as any)));
    const fields = editorNodes.find(node => node.type === ModelAccessFields)!;
    const fieldNodes = nodes(renderAt('fields', () => ModelAccessFields(fields.props as any)));
    const catalog = fieldNodes.find(node => node.type === Catalog)!;
    const backend = catalog.props.backend as string;
    const choicesElement = catalog.props.children(catalogs[backend], {loading: false, refresh: vi.fn()});
    const choiceNodes = nodes(renderAt(`choices:${backend}`, () => ModelAccessChoices(choicesElement.props)));
    const providerSelect = fieldNodes.find(node => node.props.label === '模型 Provider')!;
    const confirmBox = fieldNodes.find(node => node.type === 'input' && node.props.type === 'checkbox');
    const saveBtn = editorNodes.find(node => node.props.children === '保存' && typeof node.props.onClick === 'function');
    const discardBtn = editorNodes.find(node => node.props.children === '放弃修改' && typeof node.props.onClick === 'function');
    return {editorNodes, fieldNodes, choiceNodes, providerSelect, confirmBox, saveBtn, discardBtn};
  };
  return {render, refresh};
}

beforeEach(() => {
  for (const slot of Object.values(harness.slots)) for (const effect of slot.effects) effect.cleanup?.();
  harness.slots = {};
  harness.pending = [];
  vi.clearAllMocks();
  tools = makeTools();
  harness.client.environment.mockResolvedValue({
    kind: 'backends',
    entries: [
      {id: 'codex-appserver', displayName: 'Codex'},
      {id: 'antigravity-acp', displayName: 'Antigravity'},
      {id: 'dsh-acp', displayName: 'DeepSeek Harness'},
    ],
  });
  harness.client.snapshot.mockImplementation(async () => ({tools}));
  harness.client.settings.mockImplementation(async (request: SettingsRequest): Promise<SettingsReply> => {
    if (request.type === 'save') {
      const stored = {...(request.edit.patch as Record<string, unknown>)};
      delete stored.confirmFullAccess;
      return {
        kind: 'saved',
        result: {
          kind: 'saved',
          section: {
            scope: request.edit.scope,
            section: 'modelAccess',
            value: {
              stored: {backend: 'antigravity-acp', models: ['gemini-4-neon'], efforts: ['low', 'high'], ...stored},
              effective: {backend: 'antigravity-acp', models: ['gemini-4-neon'], efforts: ['low', 'high'], ...stored},
              revision: 'ma-r2',
              apply: [],
            },
          },
          effects: [],
          warnings: [FULL_ACCESS_WARNING],
        },
      } as unknown as SettingsReply;
    }
    throw new Error(`unexpected settings request: ${request.type}`);
  });
});

it('does not require confirmFullAccess when switching a restricted group to multi-tier Antigravity or DeepSeek Harness', async () => {
  const view = makeView('qa');
  const {render, refresh} = mountModelEditor(view);
  render();
  await flush();
  let ui = render();

  ui.providerSelect.props.onChange('antigravity-acp');
  ui = render();
  await flush();
  ui = render();
  expect(ui.confirmBox).toBeUndefined();
  expect(textContent(ui.fieldNodes)).toContain('换 Provider 后，权限仍是「只读」');

  ui.providerSelect.props.onChange('dsh-acp');
  ui = render();
  await flush();
  ui = render();
  expect(ui.confirmBox).toBeUndefined();
  await ui.saveBtn!.props.onClick();
  await flush();
  expect(harness.client.settings).toHaveBeenCalledTimes(1);
  const saveCall = harness.client.settings.mock.calls[0]![0];
  expect(saveCall.edit.patch).toMatchObject({backend: 'dsh-acp'});
  expect(saveCall.edit.patch).not.toHaveProperty('confirmFullAccess');
  expect(refresh).toHaveBeenCalledOnce();
});

it('requires explicit full-access confirmation when switching a restricted group to a full-only provider, and sends confirmFullAccess atomically', async () => {
  tools = makeTools({antigravity: ['full'], dsh: ['full']});
  const view = makeView('qa');
  const {render, refresh} = mountModelEditor(view);
  render();
  await flush();
  let ui = render();
  expect(ui.confirmBox).toBeUndefined();

  // Switch restricted qa group to a full-only provider.
  ui.providerSelect.props.onChange('antigravity-acp');
  ui = render();
  await flush();
  ui = render();

  expect(ui.confirmBox).toBeDefined();
  expect(ui.confirmBox!.props.checked).toBe(false);
  expect(textContent(ui.fieldNodes)).toContain('确认同时将本群权限切换为「完全访问」');
  expect(textContent(ui.fieldNodes)).toContain(FULL_ACCESS_WARNING);

  // Saving without checking the confirmation box is blocked client-side.
  await ui.saveBtn!.props.onClick();
  await flush();
  ui = render();
  expect(harness.client.settings).not.toHaveBeenCalled();
  expect(textContent(ui.editorNodes)).toContain('请先勾选上方确认框');

  // Check confirmation box and save -> confirmFullAccess: true is included in the same RPC.
  ui.confirmBox!.props.onChange({target: {checked: true}});
  ui = render();
  expect(ui.confirmBox!.props.checked).toBe(true);

  await ui.saveBtn!.props.onClick();
  await flush();
  expect(harness.client.settings).toHaveBeenCalledTimes(1);
  const saveCall = harness.client.settings.mock.calls[0]![0];
  expect(saveCall.edit.section).toBe('modelAccess');
  expect(saveCall.edit.patch).toMatchObject({
    backend: 'antigravity-acp',
    models: ['gemini-4-neon'],
    confirmFullAccess: true,
  });
  expect(refresh).toHaveBeenCalledOnce();
});

it('resets the full-access confirmation when switching full-only providers or discarding changes', async () => {
  tools = makeTools({antigravity: ['full'], dsh: ['full']});
  const view = makeView('write');
  const {render} = mountModelEditor(view);
  render();
  await flush();
  let ui = render();

  ui.providerSelect.props.onChange('antigravity-acp');
  ui = render();
  ui.confirmBox!.props.onChange({target: {checked: true}});
  ui = render();
  expect(ui.confirmBox!.props.checked).toBe(true);

  // Switching to another full-only provider clears confirmation so the user must reconfirm explicitly.
  ui.providerSelect.props.onChange('dsh-acp');
  ui = render();
  expect(ui.confirmBox!.props.checked).toBe(false);

  ui.confirmBox!.props.onChange({target: {checked: true}});
  ui = render();
  expect(ui.confirmBox!.props.checked).toBe(true);

  // Discarding the draft also resets confirmation state.
  ui.discardBtn!.props.onClick();
  ui = render();
  ui.providerSelect.props.onChange('antigravity-acp');
  ui = render();
  expect(ui.confirmBox!.props.checked).toBe(false);
});

it.each([
  {label: 'already-full group', perm: 'full' as const, dm: false},
  {label: 'DM chat', perm: 'qa' as const, dm: true},
])('does not require or send confirmFullAccess for $label switching to a full-only provider', async ({perm, dm}) => {
  tools = makeTools({antigravity: ['full']});
  const view = makeView(perm);
  const {render} = mountModelEditor(view, dm);
  render();
  await flush();
  let ui = render();

  ui.providerSelect.props.onChange('antigravity-acp');
  ui = render();
  await flush();
  ui = render();

  expect(ui.confirmBox).toBeUndefined();
  await ui.saveBtn!.props.onClick();
  await flush();
  expect(harness.client.settings).toHaveBeenCalledTimes(1);
  const saveCall = harness.client.settings.mock.calls[0]![0];
  expect(saveCall.edit.patch).toMatchObject({backend: 'antigravity-acp'});
  expect(saveCall.edit.patch).not.toHaveProperty('confirmFullAccess');
});

it('formats Antigravity provider labels cleanly in judgeChoice', () => {
  expect(judgeLabel({kind: 'provider', provider: 'antigravity-acp'})).toBe('Antigravity（跟随决策模型页配置）');
  expect(judgeLabel({kind: 'provider', provider: 'typesafe'})).toBe('TypeSafe（跟随决策模型页配置）');
});
