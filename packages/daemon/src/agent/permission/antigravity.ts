import { z } from 'zod';
import { PermissionInputError, permissionTiers, type PermissionTable, type Tier } from './types';

const schema = z.object({
  mode: z.enum(['default', 'accept-edits', 'auto', 'plan', 'bypass']),
  sandbox: z.boolean().optional(),
}).strict();

export type AntigravityNative = z.infer<typeof schema> & { sandbox: boolean };

export function parseAntigravityNative(raw: unknown): AntigravityNative {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new PermissionInputError(
      'Antigravity 高级设置无效：mode 必须是 default、accept-edits、auto、plan 或 bypass；sandbox 必须是布尔值，不能有其他字段。',
    );
  }
  const value = result.data;
  return {
    ...value,
    sandbox: value.mode === 'bypass' ? false : (value.sandbox ?? true),
  };
}

function tierOf(mode: AntigravityNative['mode']): Tier {
  if (mode === 'bypass') return 'full';
  if (mode === 'default' || mode === 'plan') return 'qa';
  return 'write';
}

const MODE_NAMES: Record<AntigravityNative['mode'], string> = {
  default: '手动确认',
  'accept-edits': '自动接受编辑',
  auto: '自动判断',
  plan: '先出方案',
  bypass: '跳过权限检查',
};

export const antigravityTable: PermissionTable = {
  backend: 'antigravity-acp',
  tiers: env => {
    const rows = permissionTiers(env, {
      qa: 'Antigravity：Default（default 模式，命令在沙箱里）',
      write: 'Antigravity：Accept Edits（accept-edits 模式，命令在沙箱里）',
      full: 'Antigravity：Bypass permissions（跳过权限检查）',
    });
    rows[0].summary = '能看工作区，文件修改与需确认的命令都会被拒绝（不限制联网）。';
    rows[1].summary = '能改工作区里的文件；工作区外写入和需确认的终端命令会被拒绝。';
    return rows;
  },
  strength: () =>
    '只读（default）下文件修改与需确认命令会被拒绝；工作区可写（accept-edits + --sandbox）下仅自动允许工作区内文件编辑，工作区外文件写入与需确认的终端命令会被拒绝。注意：Antigravity 终端沙箱不限制联网，也不隔离工作区外当前系统账号可读的文件。',
  fields: () => [
    {
      key: 'mode',
      label: '权限模式',
      native: 'mode',
      kind: 'choice',
      choices: [
        { value: 'default', label: MODE_NAMES.default, native: 'default', hint: '需要确认的编辑和命令在群里没人确认，一律拒绝。' },
        { value: 'accept-edits', label: MODE_NAMES['accept-edits'], native: 'accept-edits', hint: '仅自动允许工作区内文件编辑，工作区外写入和需确认的终端命令一律拒绝。' },
        { value: 'auto', label: MODE_NAMES.auto, native: 'auto', hint: '由 Antigravity 分类器自动判断是否放行编辑与命令，可能会放行工作区外文件写入。' },
        { value: 'plan', label: MODE_NAMES.plan, native: 'plan', hint: '只读规划，不修改工作区文件。' },
        { value: 'bypass', label: MODE_NAMES.bypass, native: 'bypass', hint: '完全放开，不启用终端沙箱。' },
      ],
    },
    {
      key: 'sandbox',
      label: '终端沙箱',
      native: '--sandbox',
      kind: 'switch',
      hint: '开启后终端命令在沙箱中运行，限制工作区外写入。',
      showWhen: { key: 'mode', in: ['default', 'accept-edits', 'auto', 'plan'] },
    },
  ],
  expand: tier => {
    if (tier === 'qa') return { mode: 'default', sandbox: true };
    if (tier === 'write') return { mode: 'accept-edits', sandbox: true };
    return { mode: 'bypass', sandbox: false };
  },
  parseCustom: parseAntigravityNative,
  matchTier(settings) {
    const value = parseAntigravityNative(settings);
    if (value.mode === 'bypass' && !value.sandbox) return 'full';
    if (value.mode === 'default' && value.sandbox) return 'qa';
    if (value.mode === 'accept-edits' && value.sandbox) return 'write';
    return undefined;
  },
  effect(settings) {
    const value = parseAntigravityNative(settings);
    return { mode: tierOf(value.mode), network: true };
  },
  describe(settings) {
    const value = parseAntigravityNative(settings);
    return `权限模式：${MODE_NAMES[value.mode]}（${value.mode}）` +
      (value.mode === 'bypass' ? '' : `；终端沙箱：${value.sandbox ? '开' : '关'}`);
  },
  fromLegacy: () => undefined,
};
