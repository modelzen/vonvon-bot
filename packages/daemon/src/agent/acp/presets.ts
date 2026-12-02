import { join } from 'node:path';
import type { AcpProviderSpec } from './types';

function parseOpenCodeModels(stdout: string): Array<{ id: string; displayName: string; vendor?: string }> {
  const out: Array<{ id: string; displayName: string; vendor?: string }> = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || /\s/.test(line)) continue;
    // OpenCode CLI `opencode models` emits `provider/model-id` lines (e.g. `openai/gpt-5`, `anthropic/claude-sonnet-4-5`)
    if (!line.includes('/')) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    const slash = line.indexOf('/');
    const vendor = line.slice(0, slash);
    const shortName = line.slice(slash + 1);
    out.push({ id: line, displayName: shortName || line, vendor });
  }
  return out;
}

export const ANTIGRAVITY_ACP_SPEC: AcpProviderSpec = {
  id: 'antigravity-acp',
  tool: 'antigravity',
  displayName: 'Antigravity',
  vendor: 'Google',
  binaryNames: ['agy'],
  envBinVar: 'ANTIGRAVITY_BIN',
  acpArgs: ['acp'],
  fullAccessArgs: ['--dangerously-skip-permissions'],
  toollessPolicy: 'antigravity-pre-tool-deny-hook',
  versionArgs: ['--version'],
  supportedModes: ['full'],
  installHint: '未找到 agy CLI（请先安装 Antigravity 并启用命令行工具，或在 Provider 详情里指定可执行文件路径）',
  installCmd: '安装 Antigravity 客户端并启用 agy CLI',
  authHint: '请先在终端运行 `agy acp --login` 完成登录，再回来重新检测。',
  authCmd: 'agy acp --login',
  blurb: '通过 ACP 接入 Antigravity（支持原生模型与思考强度；仅开放完全访问权限）',
  judgeNote: 'Antigravity 判断时通过独立 ACP 空会话运行，不加载群聊历史并拒绝所有工具调用。',
  extraSearchDirs(home, env) {
    const dirs = [
      join(home, '.local', 'bin'),
      join(home, '.antigravity', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    if (process.platform === 'darwin') {
      dirs.push(
        '/Applications/Antigravity.app/Contents/Resources/app/bin',
        join(home, 'Applications/Antigravity.app/Contents/Resources/app/bin'),
      );
    }
    if (process.platform === 'win32') {
      const localApp = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
      dirs.push(join(localApp, 'Programs', 'Antigravity', 'resources', 'app', 'bin'));
    }
    return dirs;
  },
  configFiles(home) {
    return [
      join(home, '.gemini', 'antigravity', 'settings.json'),
      join(home, '.gemini', 'settings.json'),
    ];
  },
};

export const OPENCODE_ACP_SPEC: AcpProviderSpec = {
  id: 'opencode-acp',
  tool: 'opencode',
  displayName: 'OpenCode',
  vendor: 'OpenCode',
  binaryNames: ['opencode'],
  envBinVar: 'OPENCODE_BIN',
  acpArgs: ['acp'],
  // OpenCode merges per-agent permissions after global OPENCODE_PERMISSION and concatenates
  // user/org plugins & configs, so zero-tool isolation cannot be guaranteed across user configs.
  // Keep `toollessPolicy` unset so Judge & Session Title remain fail-closed unavailable.
  versionArgs: ['--version'],
  extraEnv: {
    OPENCODE_CLIENT: 'acp',
    OPENCODE_ENABLE_QUESTION_TOOL: 'false',
  },
  supportedModes: ['full'],
  modelListRetries: 2,
  cliListModelsArgs: ['models'],
  parseCliModels: parseOpenCodeModels,
  installHint: '未找到 opencode CLI（运行 `brew install opencode` 或 `npm i -g opencode-ai`，或在 Provider 详情里指定路径）',
  installCmd: 'brew install opencode（或 npm i -g opencode-ai）',
  authHint: '请先在终端运行 `opencode auth login` 或配置 `~/.config/opencode/opencode.json`，再回来重新检测。',
  authCmd: 'opencode auth login',
  blurb: '通过 ACP 接入 OpenCode（镜像 opencode.json 全部模型；仅开放完全访问权限）',
  judgeNote: 'OpenCode 暂不支持可验证的无工具隔离模式，智能群决策与会话标题请选用其他支持的 Provider。',
  extraSearchDirs(home, env) {
    const dirs = [
      join(home, '.opencode', 'bin'),
      join(home, '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    if (process.platform === 'win32') {
      const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming');
      const localApp = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
      dirs.push(join(appData, 'npm'), join(localApp, 'opencode'), join(home, 'scoop', 'shims'));
    }
    return dirs;
  },
  configFiles(home, env) {
    const xdg = env.XDG_CONFIG_HOME || join(home, '.config');
    return [
      join(xdg, 'opencode', 'opencode.json'),
      join(xdg, 'opencode', 'opencode.jsonc'),
      join(home, '.opencode', 'opencode.json'),
      join(home, '.local', 'share', 'opencode', 'auth.json'),
    ];
  },
};

function dshHomeDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.DSH_HOME?.trim() || join(home, '.dsh');
}

export const DSH_ACP_SPEC: AcpProviderSpec = {
  id: 'dsh-acp',
  tool: 'dsh',
  displayName: 'DeepSeek Harness',
  vendor: 'DeepSeek',
  binaryNames: ['dsh'],
  envBinVar: 'DSH_BIN',
  acpArgs: ['--profile', 'acp'],
  // DeepSeek Harness elevates to unrestricted non-interactive execution via DSH_PERMISSION_MODE
  // only for interactive full-access chat sessions (never during discovery or thread listing).
  fullAccessEnv: {
    DSH_PERMISSION_MODE: 'danger-full-access',
  },
  // DeepSeek Harness does not currently expose a verifiable wildcard tool/plugin-deny mechanism
  // for isolated judge & title turns; keep `toollessPolicy` unset so both fail closed.
  versionArgs: ['--version'],
  supportedModes: ['full'],
  installHint: '未找到 dsh CLI（运行 `npm i -g @deepseek-ai/dsh` 或安装 DeepSeek Harness，或在 Provider 详情里指定路径）',
  installCmd: 'npm i -g @deepseek-ai/dsh',
  authHint: '请先运行 `dsh web` 完成认证，或检查 `~/.dsh/.credentials.yaml` / `DEEPSEEK_API_KEY` 环境变量，再回来重新检测。',
  authCmd: 'dsh web',
  blurb: '通过 ACP 接入 DeepSeek Harness（复用 ~/.dsh/settings.yaml 全部模型；仅开放完全访问权限）',
  judgeNote: 'DeepSeek Harness 暂不支持可验证的无工具隔离模式，智能群决策与会话标题请选用其他支持的 Provider。',
  extraSearchDirs(home, env) {
    const dshHome = dshHomeDir(home, env);
    const defaultDshHome = join(home, '.dsh');
    const dirs = [
      join(dshHome, 'bin'),
      ...(dshHome !== defaultDshHome ? [join(defaultDshHome, 'bin')] : []),
      join(home, '.local', 'bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    if (process.platform === 'win32') {
      const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming');
      const localApp = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
      dirs.push(join(appData, 'npm'), join(localApp, 'dsh'), join(home, 'scoop', 'shims'));
    }
    return dirs;
  },
  configFiles(home, env) {
    const dshHome = dshHomeDir(home, env);
    return [
      join(dshHome, 'settings.yaml'),
      join(dshHome, '.credentials.yaml'),
    ];
  },
};

export const ACP_PROVIDER_SPECS: readonly AcpProviderSpec[] = [
  ANTIGRAVITY_ACP_SPEC,
  OPENCODE_ACP_SPEC,
  DSH_ACP_SPEC,
];

export function acpSpecById(id: string): AcpProviderSpec | undefined {
  return ACP_PROVIDER_SPECS.find(spec => spec.id === id);
}

export function acpSpecByTool(tool: string): AcpProviderSpec | undefined {
  return ACP_PROVIDER_SPECS.find(spec => spec.tool === tool);
}
