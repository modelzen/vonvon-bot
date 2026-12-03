import {BUILTIN_PROVIDERS, BUILTIN_PROVIDER_TOOLS, type BuiltinProviderTool, type ToolState} from '@vonvon/protocol';

export type SetupProvider = BuiltinProviderTool;
export const SETUP_PROVIDERS = BUILTIN_PROVIDER_TOOLS;
export const providerNames: Record<SetupProvider, string> = {
  codex: 'Codex',
  claude: 'Claude',
  antigravity: 'Antigravity',
  dsh: 'DeepSeek Harness',
};
export const providerVendors: Record<SetupProvider, string> = {
  codex: 'OpenAI',
  claude: 'Anthropic',
  antigravity: 'Google',
  dsh: 'DeepSeek',
};
export const providerBackends: Record<SetupProvider, string> = Object.fromEntries(
  BUILTIN_PROVIDERS.map(provider => [provider.tool, provider.backendId]),
) as Record<SetupProvider, string>;
export const providerIcons: Partial<Record<SetupProvider, string>> = {
  codex: './agent-icons/codex-light.png',
  claude: './agent-icons/claude-code.svg',
  antigravity: './agent-icons/antigravity.svg',
  dsh: './agent-icons/deepseek-harness.svg',
};
export const isAcpTool = (provider: SetupProvider): boolean =>
  BUILTIN_PROVIDERS.some(item => item.tool === provider && item.access === 'acp');
export const providerInstalled = (tool?: ToolState) => tool?.installation === 'installed' && tool.compatibility?.status !== 'tooOld';
export const providerAuthenticated = (tool?: ToolState) => tool?.authentication === 'signedIn' || tool?.authentication === 'notRequired';
/** A Provider may be offered for actual group work only when both checks pass. */
export const providerUsable = (tool?: ToolState) => providerInstalled(tool) && providerAuthenticated(tool);
export const providerSignature = (tool?: ToolState) =>
  JSON.stringify([tool?.installation, tool?.authentication, tool?.version, tool?.compatibility?.status, tool?.executable]);
export function preferredProvider(tools: readonly ToolState[]): SetupProvider {
  return SETUP_PROVIDERS.find(id => {
    const tool = tools.find(item => item.tool === id);
    return providerInstalled(tool) && providerAuthenticated(tool);
  }) ?? SETUP_PROVIDERS.find(id => providerInstalled(tools.find(item => item.tool === id))) ?? 'codex';
}
