import type { AgentBackend } from '../types';
import { antigravityTable } from './antigravity';
import { claudeTable } from './claude';
import { codexTable } from './codex';
import { dshTable } from './dsh';
import { genericTable } from './generic';
import { TIER_NETWORK, type PermissionEffect, type PermissionTable, type TableEnv, type Tier, type TierInfo } from './types';

export * from './types';
export { unavailableTierReply } from './reply';

export function permissionTable(backendId: string): PermissionTable {
  if (backendId === 'codex-appserver') return codexTable;
  if (backendId === 'claude-agent') return claudeTable;
  if (backendId === 'antigravity-acp') return antigravityTable;
  if (backendId === 'dsh-acp') return dshTable;
  return genericTable(backendId);
}
export function tableEnv(backend: Pick<AgentBackend, 'supportedModes' | 'fullAccessOnly'>, platform: NodeJS.Platform = process.platform): TableEnv {
  return { platform, supportedModes: backend.supportedModes, fullOnly: backend.fullAccessOnly?.() };
}
export function tierInfo(table: PermissionTable, env: TableEnv, tier: Tier): TierInfo {
  return table.tiers(env).find(info => info.tier === tier)!;
}
/** Derive the truthful runtime effect of a preset tier from its native table (falling back to TIER_NETWORK for generic tables). */
export function tierEffect(table: PermissionTable, tier: Tier): PermissionEffect {
  try {
    return table.effect(table.expand(tier));
  } catch {
    return { mode: tier, network: TIER_NETWORK[tier] };
  }
}
