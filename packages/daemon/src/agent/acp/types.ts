import type { PermissionMode } from '../types';

export interface AcpClientInfo {
  name: string;
  version: string;
}

export interface AcpAgentInfo {
  name?: string;
  title?: string;
  version?: string;
}

export interface AcpAuthMethod {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpSessionCapabilities {
  list?: Record<string, unknown> | boolean;
  load?: Record<string, unknown> | boolean;
  resume?: Record<string, unknown> | boolean;
  close?: Record<string, unknown> | boolean;
  delete?: Record<string, unknown> | boolean;
  additionalDirectories?: Record<string, unknown> | boolean;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  sessionCapabilities?: AcpSessionCapabilities;
}

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentInfo?: AcpAgentInfo;
  agentCapabilities?: AcpAgentCapabilities;
  authMethods?: AcpAuthMethod[];
}

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOptionGroup {
  group: string;
  name?: string;
  options: AcpConfigOptionValue[];
}

export type AcpConfigOptionEntry = AcpConfigOptionValue | AcpConfigOptionGroup;

export interface AcpConfigOption {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpConfigOptionEntry[];
}

export interface AcpSetConfigOptionResult {
  configOptions?: AcpConfigOption[];
}

export interface AcpAvailableModel {
  modelId: string;
  name?: string;
  description?: string;
}

export interface AcpSessionModels {
  currentModelId?: string;
  availableModels?: AcpAvailableModel[];
}

export interface AcpSessionModes {
  currentModeId?: string;
  availableModes?: Array<{ id: string; name?: string; description?: string }>;
}

export interface AcpSessionNewResult {
  sessionId: string;
  configOptions?: AcpConfigOption[];
  models?: AcpSessionModels;
  modes?: AcpSessionModes;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpPermissionRequestParams {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: unknown;
  };
  options?: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

export interface AcpPromptResult {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
  };
}

export interface AcpSessionListItem {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
  createdAt?: string;
}

export interface AcpSessionUpdateParams {
  sessionId?: string;
  update?: Record<string, unknown>;
}

/**
 * Provider-side tool-less enforcement strategy used by isolated Judge & Session Title processes.
 * Only providers with an explicitly verified mechanism may run Judge / Title turns;
 * any ACP spec without `toollessPolicy` MUST fail closed.
 */
export type AcpToollessPolicy =
  | 'antigravity-pre-tool-deny-hook';

export type AcpPermissionStrategy =
  | 'antigravity-mode-sandbox'
  | 'dsh-sandbox-patch'
  | 'full-only';

export interface AcpProviderSpec {
  /** Backend id registered in BACKEND_CATALOG & REGISTRY (e.g. `antigravity-acp`). */
  readonly id: string;
  /** Short provider tool slug (e.g. `antigravity`). */
  readonly tool: string;
  readonly displayName: string;
  readonly vendor: string;
  readonly binaryNames: readonly string[];
  readonly envBinVar: string;
  readonly acpArgs: readonly string[];
  /** Extra args used for full-access interactive sessions (NEVER passed to judge/title helper processes). */
  readonly fullAccessArgs?: readonly string[];
  /** Extra env vars used ONLY for full-access interactive sessions (NEVER passed to discovery, listThreads, or judge/title helpers). */
  readonly fullAccessEnv?: Readonly<Record<string, string>>;
  /** Runtime strategy that enforces per-tier and custom native permissions on interactive sessions. */
  readonly permissionStrategy?: AcpPermissionStrategy;
  /** Verified provider-side mechanism that prevents tool execution during Judge & Title turns. */
  readonly toollessPolicy?: AcpToollessPolicy;
  readonly versionArgs: readonly string[];
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly supportedModes: readonly PermissionMode[];
  readonly installHint: string;
  readonly installCmd: string;
  readonly authHint: string;
  readonly authCmd: string;
  readonly blurb: string;
  readonly judgeNote: string;
  /** Extra directories to scan beyond PATH and common tool dirs. */
  extraSearchDirs(home: string, env: NodeJS.ProcessEnv): string[];
  /** Native config files whose stats should invalidate cached models / status. */
  configFiles?(home: string, env: NodeJS.ProcessEnv): string[];
  /** Optional retries for transient cold-start JSON-RPC internal errors. */
  readonly modelListRetries?: number;
  /** Optional CLI fallback to list models when session/new returns no catalog. */
  readonly cliListModelsArgs?: readonly string[];
  parseCliModels?(stdout: string): Array<{ id: string; displayName: string; vendor?: string; description?: string }>;
}
