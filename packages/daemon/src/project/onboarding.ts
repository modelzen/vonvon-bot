import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { normalizeWelcomeMessage, VONVON_COMMANDS_DOC_URL } from '@vonvon/protocol';
import { guardText } from '../card/at-guard';
import { log } from '../core/logger';
import type { Project } from './registry';

/**
 * Public command manual — official Vonvon Bot documentation linked from the
 * created group's chat Tab.
 */
export const HELP_DOC_URL: string = VONVON_COMMANDS_DOC_URL;

export interface OnboardGroupOptions {
  /** Optional rich-text (Markdown) message sent to the group once after creating/binding. Omitted/blank = silent. */
  welcomeMessage?: string;
}

/**
 * Build a native Feishu `post` (`tag: 'md'`) message payload without a title bar,
 * so an optional welcome message lands as an ordinary rich-text chat bubble.
 */
export function buildWelcomePostContent(markdown: string): string {
  const text = normalizeWelcomeMessage(markdown);
  return JSON.stringify({
    zh_cn: {
      title: '',
      content: [[{ tag: 'md', text }]],
    },
  });
}

/**
 * Post-create / post-bind group onboarding:
 *  1. Optional welcome message — ONLY sent when explicitly supplied via
 *     `options.welcomeMessage` (silent by default). Delivered as a plain Feishu
 *     rich-text `post` (`tag: 'md'`) bubble with no automatic Pin.
 *  2. Chat Tab「👈 使用说明」→ {@link HELP_DOC_URL} — added ONLY for groups the
 *     bot created (`origin !== 'joined'`); joined groups are never structurally
 *     mutated.
 *
 * Every step is best-effort: failures are logged and never roll back or block
 * group creation or binding.
 */
export async function onboardGroup(
  channel: Pick<LarkChannel, 'rawClient'>,
  project: Project,
  options?: OnboardGroupOptions,
): Promise<void> {
  const chatId = project.chatId;
  const decorate = (project.origin ?? 'created') !== 'joined';

  // 1. Optional welcome message (silent by default; never auto-pinned).
  const welcomeText = options?.welcomeMessage ? normalizeWelcomeMessage(options.welcomeMessage) : '';
  if (welcomeText) {
    try {
      const guarded = await guardText(channel.rawClient, welcomeText, chatId);
      const content = buildWelcomePostContent(guarded);
      const res = await channel.rawClient.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'post', content },
      });
      if (res && typeof res.code === 'number' && res.code !== 0) {
        log.fail('project', new Error(`Feishu message.create failed: code=${res.code}${res.msg ? ` msg=${res.msg}` : ''}`), { phase: 'onboard-welcome' });
      } else {
        log.info('project', 'onboard-welcome', { name: project.name });
      }
    } catch (err) {
      log.fail('project', err, { phase: 'onboard-welcome' });
    }
  }

  // 2. Chat Tab → public command manual (created groups only).
  if (decorate && HELP_DOC_URL) {
    try {
      const res = await channel.rawClient.im.v1.chatTab.create({
        path: { chat_id: chatId },
        data: {
          chat_tabs: [{ tab_name: '👈 使用说明', tab_type: 'url', tab_content: { url: HELP_DOC_URL } }],
        },
      });
      if (res && typeof res.code === 'number' && res.code !== 0) {
        log.fail('project', new Error(`Feishu chatTab.create failed: code=${res.code}${res.msg ? ` msg=${res.msg}` : ''}`), { phase: 'onboard-tab' });
      } else {
        log.info('project', 'onboard-tab', { name: project.name });
      }
    } catch (err) {
      log.fail('project', err, { phase: 'onboard-tab' });
    }
  }
}
