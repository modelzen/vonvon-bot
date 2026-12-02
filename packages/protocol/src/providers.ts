import { z } from "zod";

/** Canonical slug for a Provider tool (`codex`, `claude`, `antigravity`, `opencode`, `dsh`, ...). */
export const BUILTIN_PROVIDER_TOOLS = ["codex", "claude", "antigravity", "opencode", "dsh"] as const;
export type BuiltinProviderTool = (typeof BUILTIN_PROVIDER_TOOLS)[number];

/** Canonical backend IDs registered in the daemon catalog. */
export const BUILTIN_BACKEND_IDS = [
  "codex-appserver",
  "claude-agent",
  "antigravity-acp",
  "opencode-acp",
  "dsh-acp",
] as const;
export type BuiltinBackendId = (typeof BUILTIN_BACKEND_IDS)[number];

export const backendIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
export type BackendId = z.infer<typeof backendIdSchema>;

export type ProviderAccessKind = "app-server" | "sdk" | "acp";

export interface BuiltinProviderMeta {
  readonly tool: BuiltinProviderTool;
  readonly backendId: BuiltinBackendId;
  readonly displayName: string;
  readonly vendor: string;
  readonly access: ProviderAccessKind;
  readonly supportsCustomBinaryPath: boolean;
  readonly installCommand: string;
  readonly authCommand: string;
}

export const BUILTIN_PROVIDERS: readonly BuiltinProviderMeta[] = [
  {
    tool: "codex",
    backendId: "codex-appserver",
    displayName: "Codex",
    vendor: "OpenAI",
    access: "app-server",
    supportsCustomBinaryPath: true,
    installCommand: "npm i -g @openai/codex",
    authCommand: "codex login",
  },
  {
    tool: "claude",
    backendId: "claude-agent",
    displayName: "Claude",
    vendor: "Anthropic",
    access: "sdk",
    supportsCustomBinaryPath: false,
    installCommand: "在 Vonvon 内一键下载 Claude Agent SDK",
    authCommand: "claude",
  },
  {
    tool: "antigravity",
    backendId: "antigravity-acp",
    displayName: "Antigravity",
    vendor: "Google",
    access: "acp",
    supportsCustomBinaryPath: true,
    installCommand: "安装 Antigravity 客户端并启用 agy CLI",
    authCommand: "agy acp --login",
  },
  {
    tool: "opencode",
    backendId: "opencode-acp",
    displayName: "OpenCode",
    vendor: "OpenCode",
    access: "acp",
    supportsCustomBinaryPath: true,
    installCommand: "brew install opencode（或 npm i -g opencode-ai）",
    authCommand: "opencode auth login",
  },
  {
    tool: "dsh",
    backendId: "dsh-acp",
    displayName: "DeepSeek Harness",
    vendor: "DeepSeek",
    access: "acp",
    supportsCustomBinaryPath: true,
    installCommand: "npm i -g @deepseek-ai/dsh",
    authCommand: "dsh web",
  },
] as const;

const TOOL_TO_BACKEND: Readonly<Record<string, string>> = Object.fromEntries(
  BUILTIN_PROVIDERS.map(provider => [provider.tool, provider.backendId]),
);

const BACKEND_TO_TOOL: Readonly<Record<string, string>> = Object.fromEntries(
  BUILTIN_PROVIDERS.map(provider => [provider.backendId, provider.tool]),
);

export function toolToBackendId(toolOrBackend: string): string {
  return TOOL_TO_BACKEND[toolOrBackend] ?? toolOrBackend;
}

export function backendIdToTool(backendOrTool: string): string {
  return BACKEND_TO_TOOL[backendOrTool] ?? backendOrTool;
}

export function providerMetaByTool(tool: string): BuiltinProviderMeta | undefined {
  return BUILTIN_PROVIDERS.find(provider => provider.tool === tool);
}

export function providerMetaByBackend(backendId: string): BuiltinProviderMeta | undefined {
  return BUILTIN_PROVIDERS.find(provider => provider.backendId === backendId);
}

export function isAcpBackendId(backendId: string): boolean {
  return backendId.endsWith("-acp");
}
