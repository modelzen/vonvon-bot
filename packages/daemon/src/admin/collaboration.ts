import {groupDecisionSchema, normalizeWelcomeMessage, welcomeMessageSchema, type GroupDecision} from '@vonvon/protocol';
import { z } from 'zod';
import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { sessionModeOf, type Project, type SessionMode } from '../project/registry';
import type { PermissionMode } from '../agent/types';
import { backendIds } from '../agent';
import { groupBackendId } from '../config/execution';
import { InvalidGroupInput, SMART_NO_MENTION } from './groups';
import { SHARE_SECTIONS, type ShareSectionKey } from '../card/usage-cards';
import { isProjectId } from '../project/library';
import type { GroupInvitee } from '../project/lifecycle';

/** Set by the daemon for a group made from a private chat: not a field any client sends (dm-agent 6.4). */
const inviteeSchema = z.object({ idType: z.enum(['open_id', 'union_id']), id: z.string().min(1).max(200) }).strict();
export type ProjectTarget = { projectName: string; chatId: string };
export type CollaborationRequest =
  | { action: 'createProject'; requestId: string; name: string; directory?: string; /** join this library project instead of making one (project/library.ts) */ project?: string; kind: SessionMode; mode?: PermissionMode; noMention?: boolean; judge?: GroupDecision; /** who the group is for; left out, the bot's primary admin */ invitee?: GroupInvitee; backend: string; welcomeMessage?: string }
  | ({ [K in 'project' | 'history']: { action: K } & ProjectTarget }['project' | 'history'])
  | ({ action: 'shareUsage'; sections?: ShareSectionKey[] } & ProjectTarget)
  | ({ action: 'editProject'; expectedRevision: string; directory?: string; /** 换到别的项目: this library project's id */ project?: string; kind?: SessionMode; enabled?: boolean } & ProjectTarget)
  | ({ action: 'removeProject'; expectedRevision: string } & ProjectTarget)
  | ({ [K in 'context' | 'clear' | 'compact']: { action: K; threadId: string } & ProjectTarget }['context' | 'clear' | 'compact'])
  | ({ action: 'resume'; sessionId: string; backend: string } & ProjectTarget)
  | ({ action: 'startGoal'; threadId: string; objective: string } & ProjectTarget)
  | ({ [K in 'stop' | 'endGoal']: { action: K; threadId: string; runId: string } & ProjectTarget }['stop' | 'endGoal'])
  | ({ action: 'stopSubagent'; threadId: string; runId: string; subagentId: string } & ProjectTarget)
  | ({ action: 'reminder'; threadId: string; runId: string; requested: boolean } & ProjectTarget)
  | { action: 'usage'; force?: boolean };
export type AdminCollaborationOp = { kind: 'collaboration'; request: CollaborationRequest };
export function projectRevision(project: Project): string {
  return createHash('sha256').update(JSON.stringify(project)).digest('hex');
}
/** {@link projectRevision} without `branch`, which a turn refreshes from git (refreshBranch): a checkout edits no setting. */
export function projectSettingsRevision(project: Project): string {
  const { branch: _branch, ...rest } = project;
  return projectRevision(rest);
}
export function projectView(project: Project) {
  return { name: project.name, chatId: project.chatId, cwd: project.cwd, kind: sessionModeOf(project), backend: groupBackendId(project), enabled: project.enabled !== false, revision: projectRevision(project) };
}
export function parseCollaborationRequest(raw: Record<string, unknown>): CollaborationRequest {
  const str = (key: string, max = 4096) => typeof raw[key] === 'string' && (raw[key] as string).trim().length > 0 && (raw[key] as string).length <= max && !(key === 'objective' ? /[\x00-\x08\x0b\x0c\x0e-\x1f]/ : /[\x00-\x1f]/).test(raw[key] as string);
  const allowed: Record<string, string[]> = {
    createProject: ['requestId','name','directory','project','kind','mode','noMention','backend','judge','invitee','welcomeMessage'], project: [], history: [], shareUsage: ['sections'],
    editProject: ['expectedRevision','directory','project','kind','enabled'], removeProject: ['expectedRevision'],
    context: ['threadId'], clear: ['threadId'], compact: ['threadId'], resume: ['sessionId','backend'],
    startGoal: ['threadId','objective'], stop: ['threadId','runId'], stopSubagent: ['threadId','runId','subagentId'], endGoal: ['threadId','runId'], reminder: ['threadId','runId','requested'], usage: ['force'],
  };
  const action = raw.action;
  if (typeof action !== 'string' || !Object.hasOwn(allowed, action)) throw new InvalidGroupInput('未知协作操作');
  const target = action !== 'createProject' && action !== 'usage';
  const keys = ['action', ...allowed[action]!, ...(target ? ['projectName','chatId'] : [])];
  if (Object.keys(raw).some(key => !keys.includes(key)) || (target && (!str('projectName',200) || !str('chatId',204) || !/^oc_[\w-]+$/.test(raw.chatId as string)))) throw new InvalidGroupInput('项目标识无效');
  for (const key of allowed[action]!) {
    if (key === 'sections' || key === 'judge' || key === 'invitee' || key === 'welcomeMessage') continue;
    if (['directory','project','kind','mode','noMention','enabled','force'].includes(key) && raw[key] === undefined) continue;
    if (['noMention','enabled','force','requested'].includes(key)) { if (typeof raw[key] !== 'boolean') throw new InvalidGroupInput('布尔参数无效'); }
    else if (!str(key, key === 'objective' ? 16000 : 4096)) throw new InvalidGroupInput('协作参数无效');
  }
  if (raw.judge !== undefined && !groupDecisionSchema.safeParse(raw.judge).success) throw new InvalidGroupInput('决策模型设置无效');
  if (raw.invitee !== undefined && !inviteeSchema.safeParse(raw.invitee).success) throw new InvalidGroupInput('要拉进群的人无效');
  if (raw.welcomeMessage !== undefined && !welcomeMessageSchema.safeParse(raw.welcomeMessage).success) throw new InvalidGroupInput('入群消息无效或超过长度限制');
  if (raw.directory !== undefined && !isAbsolute(raw.directory as string)) throw new InvalidGroupInput('文件夹必须为绝对路径');
  if (raw.project !== undefined && !isProjectId(raw.project)) throw new InvalidGroupInput('项目标识无效');
  if (raw.project !== undefined && raw.directory !== undefined) throw new InvalidGroupInput('加入已有项目时不能再选文件夹');
  if (raw.kind !== undefined && raw.kind !== 'single' && raw.kind !== 'multi' && raw.kind !== 'smart') throw new InvalidGroupInput('会话类型无效');
  if (raw.mode !== undefined && raw.mode !== 'qa' && raw.mode !== 'write' && raw.mode !== 'full') throw new InvalidGroupInput('权限档位无效');
  if (raw.kind === 'smart' && raw.noMention !== undefined) throw new InvalidGroupInput(SMART_NO_MENTION);
  if (raw.sections !== undefined && (!Array.isArray(raw.sections) || raw.sections.length > SHARE_SECTIONS.length || raw.sections.some(section => typeof section !== 'string' || !SHARE_SECTIONS.some(option => option.key === section)))) throw new InvalidGroupInput('分享区块无效');
  if (action === 'createProject' && (raw.kind === undefined || !backendIds().includes(raw.backend as string) || !/^[\w-]{16,50}$/.test(raw.requestId as string) || (!str('name',200) || /[\\/]/.test(raw.name as string) || ['.','..'].includes((raw.name as string).trim())))) throw new InvalidGroupInput('新项目参数无效');
  if (raw.welcomeMessage !== undefined) {
    return { ...raw, welcomeMessage: normalizeWelcomeMessage(raw.welcomeMessage as string) } as CollaborationRequest;
  }
  return raw as CollaborationRequest;
}
