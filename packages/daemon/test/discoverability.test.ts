import { describe, expect, it, vi } from 'vitest';
import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { log } from '../src/core/logger';
import { DISCOVERY_SCOPES, GRANT_SCOPES, REQUIRED_SCOPES, SCOPE_LABELS } from '../src/config/scopes';
import { OPTIONAL_EVENTS, REQUIRED_EVENTS } from '../src/utils/event-diagnosis';
import { classifyReaction, CONTINUE_EMOJIS, STOP_EMOJIS } from '../src/bot/handle-message';
import { buildWelcomePostContent, HELP_DOC_URL, onboardGroup } from '../src/project/onboarding';
import { VONVON_COMMANDS_DOC_URL } from '@vonvon/protocol';
import type { Project } from '../src/project/registry';

// ── M-6 群内可发现性三件套：scope / 事件清单 ─────────────────────────

describe('DISCOVERY_SCOPES（M-6 可选组）', () => {
  it('两个新 scope 进 GRANT_SCOPES（一键开通链接预勾选）', () => {
    expect(DISCOVERY_SCOPES).toEqual(['im:chat.menu_tree:write_only', 'im:message.reactions:read']);
    for (const s of DISCOVERY_SCOPES) expect(GRANT_SCOPES).toContain(s);
  });

  it('绝不进 REQUIRED_SCOPES —— 不卡安装门（缺权限只告知不阻塞）', () => {
    for (const s of DISCOVERY_SCOPES) expect(REQUIRED_SCOPES).not.toContain(s);
  });

  it('每个 GRANT scope 都有中文标签（doctor 卡可读化）', () => {
    for (const s of GRANT_SCOPES) expect(SCOPE_LABELS[s], s).toBeTruthy();
  });
});

describe('OPTIONAL_EVENTS（事件订阅诊断清单）', () => {
  it('reaction 入站事件进可选清单，必需清单不变', () => {
    expect(OPTIONAL_EVENTS).toContain('im.message.reaction.created_v1');
    expect(OPTIONAL_EVENTS).not.toContain('application.bot.menu_v6');
    expect(OPTIONAL_EVENTS).toContain('im.message.recalled_v1'); // s15 撤回说明
    expect(REQUIRED_EVENTS).toEqual(['im.message.receive_v1']);
  });
});

// ── reaction → 意图的纯决策 ──────────────────────────────────────────

describe('classifyReaction（运行中 OK/DONE=终止，终态 👍=继续）', () => {
  it('运行中卡片：STOP_EMOJIS → stop，👍/其他 → null', () => {
    for (const e of STOP_EMOJIS) expect(classifyReaction(e, true)).toBe('stop');
    expect(classifyReaction('THUMBSUP', true)).toBeNull();
    expect(classifyReaction('SMILE', true)).toBeNull();
  });

  it('终态卡片：CONTINUE_EMOJIS → continue，OK/DONE/其他 → null', () => {
    for (const e of CONTINUE_EMOJIS) expect(classifyReaction(e, false)).toBe('continue');
    for (const e of STOP_EMOJIS) expect(classifyReaction(e, false)).toBeNull();
    expect(classifyReaction('HEART', false)).toBeNull();
  });

  it('两个集合不相交（同一 emoji 不能既续轮又终止）', () => {
    for (const e of STOP_EMOJIS) expect(CONTINUE_EMOJIS.has(e)).toBe(false);
  });
});

// ── 群 onboarding（默认静默 + 可选 post(md) 入群消息 + 新建群仅保留使用说明 Tab）──

interface FakeCalls {
  messages: unknown[];
  pins: unknown[];
  tabs: unknown[];
  menus: unknown[];
}

/** onboardGroup 所需的最小 rawClient 假件；tabFail 时 chatTab.create 抛错，messageFail 时 message.create 抛错。 */
function fakeChannel(calls: FakeCalls, opts: { tabFail?: boolean; messageFail?: boolean; messageCode?: number; tabCode?: number } = {}): LarkChannel {
  return {
    rawClient: {
      im: {
        v1: {
          message: {
            create: async (payload: unknown) => {
              if (opts.messageFail) throw new Error('welcome send failed');
              calls.messages.push(payload);
              return opts.messageCode !== undefined
                ? { code: opts.messageCode, msg: 'feishu business error' }
                : { code: 0, data: { message_id: 'om_welcome' } };
            },
          },
          pin: {
            create: async (payload: unknown) => {
              calls.pins.push(payload);
              return {};
            },
          },
          chatTab: {
            create: async (payload: unknown) => {
              if (opts.tabFail) throw new Error('99991672 no permission: im:chat.tabs:write_only');
              calls.tabs.push(payload);
              return opts.tabCode !== undefined ? { code: opts.tabCode, msg: 'tab business error' } : { code: 0 };
            },
          },
          chatMenuTree: {
            create: async (payload: unknown) => {
              calls.menus.push(payload);
              return {};
            },
          },
        },
      },
    },
  } as unknown as LarkChannel;
}

function project(origin: 'created' | 'joined' = 'created'): Project {
  return { name: 'p', chatId: 'oc_x', cwd: '/tmp/p', blank: false, createdAt: 0, origin };
}

describe('onboardGroup（默认静默、可选 post(md) 入群消息与群装饰清理）', () => {
  it('使用说明链接指向 Vonvon Bot 官方命令文档', () => {
    expect(HELP_DOC_URL).toBe('https://vonvon.bot/docs/commands/');
    expect(HELP_DOC_URL).toBe(VONVON_COMMANDS_DOC_URL);
  });

  it('created 群默认静默：不发欢迎消息、不 Pin、不建群底部菜单，只保留使用说明 Tab', async () => {
    const calls: FakeCalls = { messages: [], pins: [], tabs: [], menus: [] };
    await onboardGroup(fakeChannel(calls), project());
    expect(calls.messages).toHaveLength(0);
    expect(calls.pins).toHaveLength(0);
    expect(calls.menus).toHaveLength(0);
    expect(calls.tabs).toHaveLength(1);
    expect(calls.tabs[0]).toEqual({
      path: { chat_id: 'oc_x' },
      data: {
        chat_tabs: [{ tab_name: '👈 使用说明', tab_type: 'url', tab_content: { url: 'https://vonvon.bot/docs/commands/' } }],
      },
    });
  });

  it('created 群传入 welcomeMessage：以飞书原生 post(tag: md) 普通富文本发出且不 Pin、不建菜单', async () => {
    const calls: FakeCalls = { messages: [], pins: [], tabs: [], menus: [] };
    await onboardGroup(fakeChannel(calls), project(), { welcomeMessage: '欢迎加入 **海外项目群**\r\n- 直接 `@我` 开始\n1. 查看进度' });
    expect(calls.messages).toHaveLength(1);
    expect(calls.messages[0]).toEqual({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: 'oc_x',
        msg_type: 'post',
        content: buildWelcomePostContent('欢迎加入 **海外项目群**\n- 直接 `@我` 开始\n1. 查看进度'),
      },
    });
    expect(JSON.parse((calls.messages[0] as { data: { content: string } }).data.content)).toEqual({
      zh_cn: {
        title: '',
        content: [[{ tag: 'md', text: '欢迎加入 **海外项目群**\n- 直接 `@我` 开始\n1. 查看进度' }]],
      },
    });
    expect(calls.pins).toHaveLength(0);
    expect(calls.menus).toHaveLength(0);
    expect(calls.tabs).toHaveLength(1);
  });

  it('入群消息里的 <at id=all> 等裸标签会被安全中性化，避免意外全员提醒', async () => {
    const calls: FakeCalls = { messages: [], pins: [], tabs: [], menus: [] };
    await onboardGroup(fakeChannel(calls), project('joined'), { welcomeMessage: '通知 <at id=all>所有人</at>' });
    expect(calls.messages).toHaveLength(1);
    const body = JSON.parse((calls.messages[0] as { data: { content: string } }).data.content);
    expect(body.zh_cn.content[0][0].text).not.toContain('<at');
    expect(body.zh_cn.content[0][0].text).toContain('@所有人');
  });

  it('joined 群默认静默且不动群结构；仅传入 welcomeMessage 时发一条普通富文本消息', async () => {
    const silentCalls: FakeCalls = { messages: [], pins: [], tabs: [], menus: [] };
    await onboardGroup(fakeChannel(silentCalls), project('joined'));
    expect(silentCalls.messages).toHaveLength(0);
    expect(silentCalls.pins).toHaveLength(0);
    expect(silentCalls.tabs).toHaveLength(0);
    expect(silentCalls.menus).toHaveLength(0);

    const customCalls: FakeCalls = { messages: [], pins: [], tabs: [], menus: [] };
    await onboardGroup(fakeChannel(customCalls), project('joined'), { welcomeMessage: '大家好，欢迎使用！' });
    expect(customCalls.messages).toHaveLength(1);
    expect(customCalls.pins).toHaveLength(0);
    expect(customCalls.tabs).toHaveLength(0);
    expect(customCalls.menus).toHaveLength(0);
  });

  it('消息发送或建 Tab 失败时优雅降级：不 throw，互不阻断', async () => {
    const calls: FakeCalls = { messages: [], pins: [], tabs: [], menus: [] };
    await expect(onboardGroup(fakeChannel(calls, { messageFail: true }), project(), { welcomeMessage: 'hello' })).resolves.toBeUndefined();
    expect(calls.tabs).toHaveLength(1);

    const calls2: FakeCalls = { messages: [], pins: [], tabs: [], menus: [] };
    await expect(onboardGroup(fakeChannel(calls2, { tabFail: true }), project(), { welcomeMessage: 'hello' })).resolves.toBeUndefined();
    expect(calls2.messages).toHaveLength(1);
  });

  it('飞书返回非零业务错误码时记录失败日志（而非成功），且不抛出或阻断后续步骤', async () => {
    const infoSpy = vi.spyOn(log, 'info').mockImplementation(() => {});
    const failSpy = vi.spyOn(log, 'fail').mockImplementation(() => {});
    try {
      const calls: FakeCalls = { messages: [], pins: [], tabs: [], menus: [] };
      await expect(
        onboardGroup(fakeChannel(calls, { messageCode: 230001, tabCode: 99991672 }), project(), { welcomeMessage: 'hello' }),
      ).resolves.toBeUndefined();
      expect(calls.messages).toHaveLength(1);
      expect(calls.tabs).toHaveLength(1);
      expect(infoSpy).not.toHaveBeenCalledWith('project', 'onboard-welcome', expect.anything());
      expect(infoSpy).not.toHaveBeenCalledWith('project', 'onboard-tab', expect.anything());
      expect(failSpy).toHaveBeenCalledWith('project', expect.objectContaining({ message: expect.stringContaining('code=230001') }), { phase: 'onboard-welcome' });
      expect(failSpy).toHaveBeenCalledWith('project', expect.objectContaining({ message: expect.stringContaining('code=99991672') }), { phase: 'onboard-tab' });
    } finally {
      infoSpy.mockRestore();
      failSpy.mockRestore();
    }
  });
});
