import type { AgentBackend } from './types';
import { DEFAULT_BACKEND_ID } from './types';
import { catalogBackendIds } from './catalog';
import { CodexAppServerBackend } from './codex-appserver/backend';
import { ClaudeAgentBackend } from './claude-agent/backend';
import { AcpAgentBackend } from './acp/backend';
import { ACP_PROVIDER_SPECS } from './acp/presets';

export { DEFAULT_BACKEND_ID } from './types';

/**
 * Backend registry. Construction is lazy (a factory per id) so merely having a
 * backend registered costs nothing until some project actually selects it.
 *
 * The CATALOG (catalog.ts) is the single registration入口 for backend metadata;
 * this map only carries the factory functions. `backendIds()` is derived from the
 * catalog (not these keys) so the catalog stays authoritative — a backend-registry
 * test asserts the two id sets match exactly (adding a backend to one but not the
 * other goes red).
 */
const REGISTRY = new Map<string, () => AgentBackend>([
  ['codex-appserver', () => new CodexAppServerBackend()],
  ['claude-agent', () => new ClaudeAgentBackend()],
  ...ACP_PROVIDER_SPECS.map((spec): [string, () => AgentBackend] => [spec.id, () => new AcpAgentBackend(spec)]),
]);

/** Registered backend ids（从 catalog 派生 —— catalog 是单一注册入口）。 */
export function backendIds(): string[] {
  return catalogBackendIds();
}

/** Construct an agent backend by id. No id → the codex app-server default. */
export function createBackend(id: string = DEFAULT_BACKEND_ID): AgentBackend {
  const make = REGISTRY.get(id);
  if (!make) {
    throw new Error(`未知 agent 后端「${id}」（可用：${backendIds().join('、')}）`);
  }
  return make();
}

export type * from './types';
export {
  BACKEND_CATALOG,
  visibleCatalog,
  catalogById,
  catalogByFamily,
  catalogBackendIds,
  isInstallable,
} from './catalog';
export type { AgentFamily, BackendAccess, DepKind, BackendDep, BackendCatalogEntry } from './catalog';
export {
  detectAgents,
  effectiveDefaultBackend,
  type AgentId,
  type AgentRuntime,
  type BackendAvailability,
} from './detect';
export {
  loadBackendDep,
  isBackendDepInstalled,
  isBackendBinInstalled,
  isBackendEntryInstalled,
  isBackendInstalledInUserDir,
  installedBackendVersion,
  backendsBinPath,
  BackendNotInstalledError,
} from './backend-loader';
export {
  installBackendDep,
  uninstallBackendDep,
  type UninstallResult,
  latestNpmVersion,
  buildInstallCommand,
  stripVersion,
  type InstallResult,
  type InstallProgress,
} from './installer';
export { ACP_PROVIDER_SPECS, acpSpecById, acpSpecByTool } from './acp/presets';
export { AcpAgentBackend, clearAcpBackendCaches } from './acp/backend';
export { resolveAcpBinary } from './acp/locate';
export { closeAllAcpJudgeProcesses } from './acp/judge-process';
