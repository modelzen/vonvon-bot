import { z } from 'zod';
import { PermissionInputError, permissionTiers, type PermissionTable, type Tier } from './types';

const schema = z.object({
  sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']),
  webTools: z.boolean().default(true),
}).strict();

export type DshNative = z.infer<typeof schema>;

export function parseDshNative(raw: unknown): DshNative {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new PermissionInputError(
      'DeepSeek Harness 高级设置无效：sandbox 必须是 read-only、workspace-write 或 danger-full-access，webTools 必须是布尔值，不能有其他字段。',
    );
  }
  return result.data;
}

function tierOf(sandbox: DshNative['sandbox']): Tier {
  if (sandbox === 'read-only') return 'qa';
  if (sandbox === 'workspace-write') return 'write';
  return 'full';
}

const SANDBOX_NAMES: Record<DshNative['sandbox'], string> = {
  'read-only': '只读',
  'workspace-write': '工作区可写',
  'danger-full-access': '完全访问',
};

const SANDBOX_BY_TIER: Record<Tier, DshNative['sandbox']> = {
  qa: 'read-only',
  write: 'workspace-write',
  full: 'danger-full-access',
};

export const dshTable: PermissionTable = {
  backend: 'dsh-acp',
  tiers: env => {
    const rows = permissionTiers(env, {
      qa: 'DeepSeek Harness：Read Only（read-only 文件沙箱）',
      write: 'DeepSeek Harness：Workspace Write（workspace-write 文件沙箱）',
      full: 'DeepSeek Harness：Full Access（danger-full-access）',
    });
    rows[0].summary = '能看工作区，系统文件沙箱禁止所有文件写入（不限制联网）。';
    rows[1].summary = '能改工作区里的文件，系统文件沙箱拦住工作区外写入。';
    return rows;
  },
  strength: () =>
    '系统文件沙箱（macOS Seatbelt / Linux bwrap-Landlock / Windows ACL）管控文件写入边界：只读档禁止写入，工作区可写档仅允许写入工作区及系统临时目录，并强制覆盖 ~/.dsh/settings.yaml 的默认权限预设。注意：DSH 沙箱不限制联网，也不隔离工作区外当前账号可读的文件。',
  fields: env => [
    {
      key: 'sandbox',
      label: '沙箱模式',
      native: 'sandbox-policy.mode',
      kind: 'choice',
      choices: dshTable.tiers(env).map(info => ({
        value: SANDBOX_BY_TIER[info.tier],
        label: info.name,
        native: SANDBOX_BY_TIER[info.tier],
        hint: info.unavailable ?? info.summary,
      })),
    },
    {
      key: 'webTools',
      label: '内置联网工具',
      native: 'tool-web',
      kind: 'switch',
      hint: '开启 DeepSeek Harness 内置的 web_search 与 web_fetch 工具；关闭仅禁用这两项内置工具，不限制终端命令联网。',
    },
  ],
  expand: tier => ({ sandbox: SANDBOX_BY_TIER[tier], webTools: true }),
  parseCustom: parseDshNative,
  matchTier(settings) {
    const value = parseDshNative(settings);
    return value.webTools ? tierOf(value.sandbox) : undefined;
  },
  effect(settings) {
    const value = parseDshNative(settings);
    return { mode: tierOf(value.sandbox), network: true };
  },
  describe(settings) {
    const value = parseDshNative(settings);
    return `沙箱模式：${SANDBOX_NAMES[value.sandbox]}（${value.sandbox}）；内置联网工具：${value.webTools ? '开' : '关'}`;
  },
  fromLegacy: () => undefined,
};
