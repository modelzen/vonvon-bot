import { describe, expect, it, vi } from 'vitest';
import { defaultCardDisplay } from '@vonvon/protocol';
import { measureCard, DEFAULT_CARD_BUDGET } from '../src/card/card-budget';
import { assertValidCardDisplay } from '../src/card/card-display-validation';
import { parseMarkdownBlocks } from '../src/card/content-split';
import { buildRunCard, type RunCardState } from '../src/card/run-card';
import { initialState, reduce, type Block, type RunState } from '../src/card/run-state';
import {
  advanceDisplayCursor,
  blockKey,
  EMPTY_DISPLAY_CURSOR,
  sliceRunState,
} from '../src/card/run-segment';
import {
  buildSafeLiveCard,
  pendingAttachmentsFor,
  planLiveRollover,
  planTerminalCards,
  sendOverflowAttachment,
  applyResolvedAttachmentsToBlocks,
} from '../src/bot/run-card-continuation';
import { truncateMarkdownWithNotice } from '../src/card/run-process';

function makeCommands(count: number, padLen = 600, output = 'ok'): Block[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: 'tool',
    tool: {
      id: `cmd_${String(i)}`,
      kind: 'command',
      title: `printf 'CMD_${String(i)}_${'x'.repeat(padLen)}_END_${String(i)}'`,
      status: 'done',
      output,
      exitCode: 0,
    },
  }));
}

describe('DisplayCursor segmentation', () => {
  it('advances across whole blocks and partial text offsets without duplication', () => {
    let state: RunState = { ...initialState, startedAt: 1 };
    state = reduce(state, { type: 'tool_use', itemId: 't1', title: 'echo one', kind: 'command' });
    state = reduce(state, { type: 'tool_result', itemId: 't1', output: 'one', exitCode: 0 });
    state = reduce(state, { type: 'text_delta', itemId: 'a', delta: 'Para1.\n\nPara2.' });

    const c1 = advanceDisplayCursor(EMPTY_DISPLAY_CURSOR, state, {
      completedBlocks: [state.blocks[0]!],
      nextStartedAt: 2,
    });
    const seg1 = sliceRunState(state, c1);
    expect(seg1.blocks).toHaveLength(1);
    expect(seg1.blocks[0]).toMatchObject({ kind: 'text', content: 'Para1.\n\nPara2.' });

    const c2 = advanceDisplayCursor(c1, seg1, {
      partialBlock: { key: 'text:a', kind: 'text', consumedChars: 'Para1.\n\n'.length },
      nextStartedAt: 3,
    });
    state = reduce(state, { type: 'text_delta', itemId: 'a', delta: '\n\nPara3.' });
    const seg2 = sliceRunState(state, c2);
    expect(seg2.blocks).toHaveLength(1);
    expect(seg2.blocks[0]).toMatchObject({ kind: 'text', content: 'Para2.\n\nPara3.' });

    // Reconciled full text snapshot slices off the already committed prefix cleanly.
    state = reduce(state, { type: 'text', itemId: 'a', text: 'Para1.\n\nPara2.\n\nPara3.' });
    expect(sliceRunState(state, c2).blocks[0]).toMatchObject({ kind: 'text', content: 'Para2.\n\nPara3.' });
  });
});

const fullCardDisplay = {
  ...defaultCardDisplay(),
  reply: { streamText: true, collapseAfterRun: true, processDetail: 'full' as const },
};
const balancedCardDisplay = {
  ...defaultCardDisplay(),
  reply: { streamText: true, collapseAfterRun: true, processDetail: 'balanced' as const },
};
const compactCardDisplay = {
  ...defaultCardDisplay(),
  reply: { streamText: true, collapseAfterRun: true, processDetail: 'compact' as const },
};

describe('planLiveRollover', () => {
  it('moves an overflowing command whole onto the continuation card', () => {
    const blocks = makeCommands(30, 800, 'result line');
    const rc: RunCardState = {
      rs: { ...initialState, startedAt: 1, blocks },
      cardDisplay: fullCardDisplay,
      unboundedProcess: true,
    };
    const plan = planLiveRollover(rc, DEFAULT_CARD_BUDGET);
    expect(plan.action).toBe('rollover_process');
    if (plan.action === 'rollover_process') {
      expect(plan.frozenBlocks.length).toBeGreaterThan(0);
      expect(plan.frozenBlocks.length).toBeLessThan(blocks.length);
      // Every frozen block fits cleanly when built as a frozen process card.
      const frozenCard = buildRunCard({
        ...rc,
        rs: { ...rc.rs, blocks: [...plan.frozenBlocks], terminal: 'done', footer: null },
        processOnly: true,
        continued: plan.continued,
        compactProcess: plan.compactProcess,
        unboundedProcess: true,
      });
      const metrics = measureCard(frozenCard);
      expect(metrics.bytes).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxBytes);
      expect(metrics.components).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxComponents);
      expect(JSON.stringify(frozenCard)).not.toContain('项过程已省略');
      // Next command starts intact after frozenBlocks.
      const nextBlock = blocks[plan.frozenBlocks.length]!;
      expect(nextBlock.kind).toBe('tool');
      expect(JSON.stringify(frozenCard)).not.toContain(`CMD_${String(plan.frozenBlocks.length)}_`);
    }
  });

  it('freezes before an in-flight tool when settled blocks precede it', () => {
    const settled = makeCommands(15, 1_100, 'ok');
    const runningTool: Block = {
      kind: 'tool',
      tool: { id: 'live_tool', kind: 'command', title: `echo ${'y'.repeat(1_500)}`, status: 'running' },
    };
    const overflowTool: Block = {
      kind: 'tool',
      tool: { id: 'next_tool', kind: 'command', title: `echo ${'z'.repeat(8_000)}`, status: 'running' },
    };
    const rc: RunCardState = {
      rs: { ...initialState, startedAt: 1, blocks: [...settled, runningTool, overflowTool] },
      cardDisplay: fullCardDisplay,
      unboundedProcess: true,
    };
    const plan = planLiveRollover(rc, DEFAULT_CARD_BUDGET);
    expect(plan.action).toBe('rollover_process');
    if (plan.action === 'rollover_process') {
      expect(plan.frozenBlocks.every(b => b.kind !== 'tool' || b.tool.status !== 'running')).toBe(true);
      expect(plan.frozenBlocks.some(b => b.kind === 'tool' && b.tool.id === 'live_tool')).toBe(false);
    }
  });

  it('freezes process only and moves the whole streaming answer to a new card when process + answer overflows', () => {
    const processBlocks = makeCommands(12, 1_000, 'ok');
    const answerText = `最终答复开头。\n\n${'这是一段完整的回答正文。'.repeat(220)}`;
    const answerBlock: Block = { kind: 'text', id: 'final', content: answerText, streaming: true };
    const rc: RunCardState = {
      rs: { ...initialState, startedAt: 1, blocks: [...processBlocks, answerBlock] },
      cardDisplay: fullCardDisplay,
      unboundedProcess: true,
    };
    const plan = planLiveRollover(rc, DEFAULT_CARD_BUDGET);
    expect(plan.action).toBe('rollover_process');
    if (plan.action === 'rollover_process') {
      expect(plan.frozenBlocks).toEqual(processBlocks);
      expect(plan.completedBlocks).toEqual(processBlocks);
    }
  });

  it('marks an oversized running tool as streaming preview and uploads once finished', () => {
    const hugeCmd = `python3 -c "${'a'.repeat(28_000)}"`;
    const runningTool: Block = {
      kind: 'tool',
      tool: { id: 'big', kind: 'command', title: hugeCmd, status: 'running' },
    };
    const livePlan = planLiveRollover({
      rs: { ...initialState, startedAt: 1, blocks: [runningTool] },
      unboundedProcess: true,
    });
    expect(livePlan.action).toBe('mark_streaming_oversized');

    const doneTool: Block = {
      kind: 'tool',
      tool: { id: 'big', kind: 'command', title: hugeCmd, status: 'done', exitCode: 0 },
    };
    const donePlan = planLiveRollover({
      rs: { ...initialState, startedAt: 1, blocks: [doneTool] },
      unboundedProcess: true,
    });
    expect(donePlan.action).toBe('upload_oversized_inplace');
    if (donePlan.action === 'upload_oversized_inplace') {
      expect(donePlan.uploads).toHaveLength(1);
      expect(donePlan.uploads[0]!.key).toBe(blockKey(doneTool));
      expect(donePlan.uploads[0]!.raw).toContain(hugeCmd);
    }
  });
});

describe('planTerminalCards', () => {
  it('keeps small trailing process + final answer together on one combined card', () => {
    const blocks: Block[] = [
      ...makeCommands(2, 100, 'ok'),
      { kind: 'text', id: 'ans', content: '这是完整的最终答复。', streaming: false },
    ];
    const rc: RunCardState = {
      rs: { ...initialState, startedAt: 1, completedAt: 2000, terminal: 'done', footer: null, blocks },
      unboundedProcess: true,
    };
    const planned = planTerminalCards(rc);
    expect(planned).toHaveLength(1);
    expect(planned[0]!.role).toBe('combined');
    expect(planned[0]!.answerText).toBe('这是完整的最终答复。');
  });

  it('places the full final answer intact on one new card when process + answer overflows but answer fits an empty card', () => {
    const processBlocks = makeCommands(14, 900, 'ok');
    // ~15 KB UTF-8 final answer: fits easily in a 26 KB empty card, but overflows with 14 commands.
    const answerText = Array.from({ length: 12 }, (_, i) => `第 ${String(i + 1)} 节结论：${'内容详述'.repeat(90)}。`).join('\n\n');
    const blocks: Block[] = [
      ...processBlocks,
      { kind: 'text', id: 'ans', content: answerText, streaming: false },
    ];
    const rc: RunCardState = {
      rs: { ...initialState, startedAt: 1, completedAt: 5000, terminal: 'done', footer: null, blocks },
      unboundedProcess: true,
    };
    const planned = planTerminalCards(rc);
    const processCards = planned.filter(c => c.role === 'process');
    const answerCards = planned.filter(c => c.role === 'answer');
    expect(processCards.length).toBeGreaterThanOrEqual(1);
    expect(processCards.at(-1)!.continued).toBe('answer');
    expect(answerCards).toHaveLength(1);
    expect(answerCards[0]!.answerText).toBe(answerText);
    expect(answerCards[0]!.answerOnly).toBe(true);
    expect(answerCards[0]!.continued).toBeUndefined();
  });

  it('splits a final answer exceeding one empty card at paragraph boundaries while keeping code blocks intact', () => {
    const p1 = `第一部分分析。\n\n${'甲乙丙丁。'.repeat(800)}`;
    const code = `\`\`\`ts\n${'export const value = 42;\n'.repeat(120)}\`\`\``;
    const p2 = `最后总结。\n\n${'戊己庚辛。'.repeat(800)}`;
    const answerText = [p1, code, p2].join('\n\n');
    const rc: RunCardState = {
      rs: {
        ...initialState,
        startedAt: 1,
        completedAt: 5000,
        terminal: 'done',
        footer: null,
        blocks: [{ kind: 'text', id: 'ans', content: answerText, streaming: false }],
      },
      unboundedProcess: true,
    };
    const planned = planTerminalCards(rc);
    expect(planned.length).toBeGreaterThanOrEqual(2);
    expect(planned.every(c => c.role === 'answer')).toBe(true);
    // The fenced code block must appear intact in exactly one card.
    const cardsWithCode = planned.filter(c => c.answerText.includes(code));
    expect(cardsWithCode).toHaveLength(1);
    // Every built card fits within budget.
    for (const item of planned) {
      const cardObj = buildRunCard({
        ...rc,
        rs: { ...rc.rs, blocks: [...item.blocks] },
        continued: item.continued,
        answerOnly: item.answerOnly,
        processOnly: item.processOnly,
        unboundedProcess: true,
      });
      const metrics = measureCard(cardObj);
      expect(metrics.bytes).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxBytes);
      expect(metrics.components).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxComponents);
    }
  });

  it('splits a final answer with >5 markdown tables so every card respects Feishu 5-table limit', () => {
    const tables = Array.from({ length: 7 }, (_, i) => [
      `## 表 ${String(i + 1)}`,
      '',
      '| 列1 | 列2 |',
      '| --- | --- |',
      `| A${String(i)} | B${String(i)} |`,
    ].join('\n')).join('\n\n');
    const rc: RunCardState = {
      rs: {
        ...initialState,
        startedAt: 1,
        completedAt: 3000,
        terminal: 'done',
        footer: null,
        blocks: [{ kind: 'text', id: 'ans', content: tables, streaming: false }],
      },
      unboundedProcess: true,
    };
    const planned = planTerminalCards(rc, DEFAULT_CARD_BUDGET);
    expect(planned).toHaveLength(2);
    let totalTables = 0;
    for (const item of planned) {
      const built = buildRunCard({
        ...rc,
        rs: { ...rc.rs, blocks: [...item.blocks] },
        continued: item.continued,
        answerOnly: item.answerOnly,
        unboundedProcess: true,
      });
      const count = measureCard(built).tables;
      expect(count).toBeLessThanOrEqual(5);
      totalTables += count;
    }
    expect(totalTables).toBe(7);
  });

  it('flags an oversized single code block in the final answer for attachment upload and keeps surrounding text', () => {
    const hugeCode = `\`\`\`json\n${'{"key":"value","nested":[1,2,3]}\n'.repeat(1_000)}\`\`\``;
    const answerText = `说明开头。\n\n${hugeCode}\n\n结尾补充。`;
    const rc: RunCardState = {
      rs: {
        ...initialState,
        startedAt: 1,
        completedAt: 3000,
        terminal: 'done',
        footer: null,
        blocks: [{ kind: 'text', id: 'ans', content: answerText, streaming: false }],
      },
      unboundedProcess: true,
    };
    const planned = planTerminalCards(rc);
    const uploads = planned.flatMap(c => c.oversized);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ kind: 'code_block', language: 'json', raw: hugeCode });

    // Resolving placeholders produces valid cards within budget.
    const settled = new Map([[uploads[0]!.key, {
      status: 'sent' as const,
      label: uploads[0]!.label,
      preview: uploads[0]!.preview,
      bytes: Buffer.byteLength(hugeCode, 'utf8'),
      fileName: 'code-1.json',
    }]]);
    const resolvedAll = planned
      .map(c => JSON.stringify(buildRunCard({
        ...rc,
        rs: { ...rc.rs, blocks: applyResolvedAttachmentsToBlocks(c.blocks, settled) },
        continued: c.continued,
        answerOnly: c.answerOnly,
        unboundedProcess: true,
      })))
      .join('\n');
    expect(resolvedAll).toContain('说明开头。');
    expect(resolvedAll).toContain('code-1.json');
    expect(resolvedAll).toContain('结尾补充。');
  });

  it('never leaks an intermediate progress text out of a processOnly frozen card', () => {
    const blocks: Block[] = [
      { kind: 'tool', tool: { id: 't1', kind: 'command', title: 'ls', status: 'done', output: 'a.ts' } },
      { kind: 'text', id: 'p1', content: '中间排查进展说明', streaming: false },
      { kind: 'tool', tool: { id: 't2', kind: 'command', title: 'pwd', status: 'done', output: '/repo' } },
    ];
    const cardObj = buildRunCard({
      rs: { ...initialState, startedAt: 1, completedAt: 2000, terminal: 'done', footer: null, blocks },
      processOnly: true,
      continued: 'capacity',
      unboundedProcess: true,
    });
    const body = (cardObj.body as { elements: Array<Record<string, unknown>> }).elements;
    // Process panel holds all three items; body outside the panel has only meter + panel + grey continuation note.
    const nonPanelTexts = body
      .filter(el => el.tag === 'markdown')
      .map(el => String(el.content ?? ''));
    expect(nonPanelTexts.join('\n')).not.toContain('中间排查进展说明');
    expect(nonPanelTexts.join('\n')).toContain('已达单卡容量，后续内容见下一张卡片');
  });

  it('respects cardDisplay hiding tools on done without emitting an empty process card', () => {
    const cardDisplay = {
      ...defaultCardDisplay(),
      blocks: defaultCardDisplay().blocks.map(b => (b.kind === 'tools' ? { ...b, mode: 'running' as const } : b)),
    };
    const blocks: Block[] = [
      ...makeCommands(30, 800, 'ok'),
      { kind: 'text', id: 'ans', content: '简洁最终答复。', streaming: false },
    ];
    const rc: RunCardState = {
      rs: { ...initialState, startedAt: 1, completedAt: 2000, terminal: 'done', footer: null, blocks },
      cardDisplay,
      unboundedProcess: true,
    };
    const planned = planTerminalCards(rc);
    expect(planned).toHaveLength(1);
    expect(planned[0]!.role).toBe('combined');
  });
});

describe('sendOverflowAttachment', () => {
  it('uploads raw UTF-8 text and replies with a file message in thread', async () => {
    const fileCreate = vi.fn(async () => ({ file_key: 'fk_123' }));
    const msgReply = vi.fn(async () => ({ code: 0, data: { message_id: 'om_file', message_position: '42', chat_id: 'oc_1' } }));
    const channel = { rawClient: { im: { v1: { file: { create: fileCreate }, message: { reply: msgReply } } } } };

    const view = await sendOverflowAttachment(
      channel as never,
      { key: 'k1', kind: 'code_block', language: 'ts', raw: 'const a = 1;\n', label: 'ts 代码块', preview: '```ts\nconst a = 1;\n```' },
      { chatId: 'oc_1', replyTo: 'om_card', replyInThread: true, seq: 1 },
    );
    expect(view.status).toBe('sent');
    expect(view.fileName).toBe('code-1.ts');
    expect(view.messageLink).toContain('position=42');
    expect(fileCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ file_type: 'stream', file_name: 'code-1.ts' }),
    });
    expect(msgReply).toHaveBeenCalledWith({
      path: { message_id: 'om_card' },
      data: expect.objectContaining({
        msg_type: 'file',
        content: JSON.stringify({ file_key: 'fk_123' }),
        reply_in_thread: true,
      }),
    });
  });

  it('degrades gracefully when file upload fails', async () => {
    const fileCreate = vi.fn(async () => { throw new Error('missing im:resource'); });
    const msgReply = vi.fn();
    const channel = { rawClient: { im: { v1: { file: { create: fileCreate }, message: { reply: msgReply } } } } };

    const view = await sendOverflowAttachment(
      channel as never,
      { key: 'k2', kind: 'tool', raw: 'huge command', label: '该条命令', preview: 'preview' },
      { chatId: 'oc_1', replyTo: 'om_card', replyInThread: true, seq: 2 },
    );
    expect(view.status).toBe('failed');
    expect(view.error).toContain('missing im:resource');
    expect(msgReply).not.toHaveBeenCalled();
  });
});

describe('processDetail tiers (compact / balanced / full) and boundary fixes', () => {
  it('balanced (default) keeps rich panels on short turns with UTF-8 byte caps for Chinese output', () => {
    const chineseOutput = '中'.repeat(1_000); // 3,000 UTF-8 bytes
    const blocks: Block[] = [
      { kind: 'tool', tool: { id: 't1', kind: 'command', title: 'echo zh', status: 'done', output: chineseOutput, exitCode: 0 } },
    ];
    const balancedCard = buildRunCard({
      rs: { ...initialState, startedAt: 1, completedAt: 2000, terminal: 'done', footer: null, blocks },
      cardDisplay: balancedCardDisplay,
      unboundedProcess: true,
    });
    const fullCard = buildRunCard({
      rs: { ...initialState, startedAt: 1, completedAt: 2000, terminal: 'done', footer: null, blocks },
      cardDisplay: fullCardDisplay,
      unboundedProcess: true,
    });
    const balancedJson = JSON.stringify(balancedCard);
    const fullJson = JSON.stringify(fullCard);
    // Balanced keeps rich tool panel & truncates 3,000-byte Chinese output to ~1,200 UTF-8 bytes (~400 chars).
    expect(balancedJson).toContain('已截断；完整内容 1000 字符');
    expect(Buffer.byteLength(balancedJson, 'utf8')).toBeLessThan(Buffer.byteLength(fullJson, 'utf8') - 1_200);
    // Full keeps all 1,000 Chinese chars untouched (under 1,200 UTF-16 char cap).
    expect(fullJson).not.toContain('已截断');
  });

  it('balanced compacts tools in-place before rolling over, preserving failed errors and full reasoning', () => {
    const longReasoning = `深度思考内容：${'分析路径与约束条件。'.repeat(200)}`;
    const blocks: Block[] = [
      { kind: 'reasoning', id: 'r1', content: longReasoning, streaming: false },
      ...makeCommands(16, 400, 'SUCCESS_VERBOSE_OUT'),
      { kind: 'tool', tool: { id: 'err_1', kind: 'command', title: 'npm test', status: 'error', output: 'ASSERTION_FAIL_DETAIL', exitCode: 1 } },
    ];
    const rc: RunCardState = {
      rs: { ...initialState, startedAt: 1, blocks },
      cardDisplay: balancedCardDisplay,
      unboundedProcess: true,
    };
    const plan = planLiveRollover(rc, DEFAULT_CARD_BUDGET);
    expect(plan.action).toBe('keep');
    if (plan.action === 'keep') {
      expect(plan.compactProcess).toBe(true);
      const rendered = JSON.stringify(buildRunCard({ ...rc, compactProcess: plan.compactProcess }));
      expect(rendered).toContain('ASSERTION_FAIL_DETAIL');
      expect(rendered).not.toContain('SUCCESS_VERBOSE_OUT');
      // Reasoning stays completely untruncated in balanced mode.
      expect(rendered).toContain(longReasoning);
      expect(rendered).not.toContain('思考较长，已截断');
    }
  });

  it('compact tier merges tools, truncates prose with balanced code fences, and keeps 1 process card with pinned errors/compaction', () => {
    const fencedReasoning = `说明开头\n\`\`\`ts\n${'const line = "hello world";\n'.repeat(120)}\`\`\``;
    const blocks: Block[] = [
      { kind: 'compaction', compaction: { id: 'cmp_1', status: 'done', before: { used: 180_000, window: 200_000 }, after: { used: 40_000, window: 200_000 } } },
      { kind: 'tool', tool: { id: 'err_early', kind: 'command', title: 'early fail', status: 'error', output: 'EARLY_ERR_KEEP', exitCode: 1 } },
      { kind: 'reasoning', id: 'r_fence', content: fencedReasoning, streaming: false },
      ...makeCommands(120, 260, 'OK_OUT'),
    ];
    const livePlan = planLiveRollover({
      rs: { ...initialState, startedAt: 1, blocks },
      cardDisplay: compactCardDisplay,
      unboundedProcess: true,
    });
    expect(livePlan.action).toBe('keep');

    const builtLive = buildRunCard({
      rs: { ...initialState, startedAt: 1, blocks },
      cardDisplay: compactCardDisplay,
      compactProcess: true,
      keepLatestOnOmit: true,
      omissionReason: 'compact',
      processBodyBudget: livePlan.action === 'keep' ? livePlan.processBodyBudget : undefined,
    });
    const liveMetrics = measureCard(builtLive);
    expect(liveMetrics.bytes).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxBytes);
    expect(liveMetrics.components).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxComponents);
    const liveJson = JSON.stringify(builtLive);
    expect(liveJson).toContain('较早');
    expect(liveJson).toContain('精简模式');
    expect(liveJson).toContain('已压缩');
    expect(liveJson).toContain('EARLY_ERR_KEEP');
    expect(liveJson).toContain('CMD_119_');
    expect(liveJson).not.toContain('OK_OUT');

    // Verify fenced reasoning truncation closes the code fence cleanly under CommonMark parsing,
    // including when the cut lands right on a closing fence (```, ````, ~~~) and keeps ellipsis outside fences.
    const singleReasonCard = buildRunCard({
      rs: { ...initialState, startedAt: 1, completedAt: 2000, terminal: 'done', footer: null, blocks: [{ kind: 'reasoning', id: 'r_only', content: fencedReasoning, streaming: false }] },
      cardDisplay: compactCardDisplay,
    });
    const processPanelEl = (singleReasonCard.body as { elements: Array<Record<string, unknown>> }).elements.find(e => e.tag === 'collapsible_panel');
    const mdEl = (processPanelEl?.elements as Array<{ tag?: string; content?: string }> | undefined)?.find(e => e.tag === 'markdown');
    expect(mdEl?.content).toContain('思考较长，已截断');
    const parsedBlocks = parseMarkdownBlocks(mdEl?.content ?? '', { live: true });
    expect(parsedBlocks.some(b => b.kind === 'code_block')).toBe(true);
    expect(parsedBlocks.every(b => !b.unclosed)).toBe(true);
    expect(parsedBlocks.find(b => b.kind === 'code_block')?.raw).not.toContain('…');

    for (const eol of ['\n', '\r\n'] as const) {
      for (const fence of ['```', '````', '~~~']) {
        const doc = `开头${eol}${fence}ts${eol}const x = 1;${eol}const y = 2;${eol}${fence}${eol}后续说明`;
        const totalBytes = Buffer.byteLength(doc, 'utf8');
        for (let cutBytes = 1; cutBytes <= totalBytes; cutBytes += 1) {
          const truncated = truncateMarkdownWithNotice(doc, cutBytes, '_（已截断）_');
          const parsed = parseMarkdownBlocks(truncated, { live: true });
          expect(parsed.every(b => !b.unclosed)).toBe(true);
          expect(truncated).not.toContain(`${fence}…`);
        }
      }
    }
  });

  it('compact fallback stays strictly within card budget even with heavy custom cardDisplay chrome, huge live answer, and attachment answer', async () => {
    const heavyDisplay = defaultCardDisplay();
    heavyDisplay.reply = { streamText: true, collapseAfterRun: true, processDetail: 'compact' };
    for (let i = 0; i < 12; i += 1) {
      heavyDisplay.blocks.push({
        ...heavyDisplay.blocks[0]!,
        id: `custom_note_${String(i)}`,
        kind: 'custom',
        name: `注释 ${String(i)}`,
        slot: 'bottom',
        mode: 'always',
        source: 'builtin',
        script: '',
        template: `C${String(i)}_${'a'.repeat(1_990)}`,
        contextRules: undefined,
      });
    }
    await assertValidCardDisplay(heavyDisplay);

    const blocks = makeCommands(120, 300, 'ok');
    const liveRc: RunCardState = {
      rs: { ...initialState, startedAt: 1, blocks },
      cardDisplay: heavyDisplay,
      unboundedProcess: true,
    };
    const livePlan = planLiveRollover(liveRc, DEFAULT_CARD_BUDGET);
    expect(livePlan.action).toBe('keep');
    const liveBuilt = buildSafeLiveCard({
      ...liveRc,
      compactProcess: true,
      keepLatestOnOmit: true,
      omissionReason: 'compact',
      processBodyBudget: livePlan.action === 'keep' ? livePlan.processBodyBudget : undefined,
      bypassCardDisplayLayout: livePlan.action === 'keep' ? livePlan.bypassCardDisplayLayout : undefined,
    }, DEFAULT_CARD_BUDGET);
    const liveMetrics = measureCard(liveBuilt);
    expect(liveMetrics.bytes).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxBytes);
    expect(liveMetrics.components).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxComponents);
    expect(liveMetrics.tables).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxTables);

    // Live cooldown fallback with >36 KB streaming answer AND >36 KB terminal errorMsg must stay within budget.
    const hugeLiveAnswer = buildSafeLiveCard({
      rs: {
        ...initialState,
        startedAt: 1,
        blocks: [...blocks, { kind: 'text', id: 'huge_live_ans', content: '答复。'.repeat(4_000), streaming: true }],
      },
      cardDisplay: heavyDisplay,
      unboundedProcess: false,
    }, DEFAULT_CARD_BUDGET);
    const hugeLiveMetrics = measureCard(hugeLiveAnswer);
    expect(hugeLiveMetrics.bytes).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxBytes);
    expect(hugeLiveMetrics.components).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxComponents);
    expect(hugeLiveMetrics.tables).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxTables);

    const hugeErrorLive = buildSafeLiveCard({
      rs: reduce(
        {
          ...initialState,
          startedAt: 1,
          blocks: [...blocks, { kind: 'text', id: 'huge_live_ans', content: '答复。'.repeat(4_000), streaming: true }],
        },
        { type: 'error', message: '错误。'.repeat(4_000), willRetry: false },
      ),
      cardDisplay: heavyDisplay,
      unboundedProcess: false,
    }, DEFAULT_CARD_BUDGET);
    const hugeErrorMetrics = measureCard(hugeErrorLive);
    expect(hugeErrorMetrics.bytes).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxBytes);
    expect(hugeErrorMetrics.components).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxComponents);
    expect(hugeErrorMetrics.tables).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxTables);

    // Terminal with heavy chrome + unbroken 15 KB answer (and attachment resolution) must fit strictly within budget.
    for (const answerContent of ['字'.repeat(5_000), `\`\`\`json\n${'{"k":"v"}\n'.repeat(3_500)}\`\`\``]) {
      const terminalRc: RunCardState = {
        rs: {
          ...initialState,
          startedAt: 1,
          completedAt: 5000,
          terminal: 'done',
          footer: null,
          blocks: [...blocks, { kind: 'text', id: 'ans', content: answerContent, streaming: false }],
        },
        cardDisplay: heavyDisplay,
      };
      const planned = planTerminalCards(terminalRc, DEFAULT_CARD_BUDGET);
      expect(planned.length).toBeGreaterThanOrEqual(1);
      for (const item of planned) {
        const pendingViews = item.oversized.length > 0 ? pendingAttachmentsFor(undefined, item.oversized) : undefined;
        const sentViews = item.oversized.length > 0
          ? new Map(item.oversized.map((s, idx) => [s.key, {
              status: 'sent' as const,
              label: s.label,
              preview: s.preview,
              bytes: Buffer.byteLength(s.raw, 'utf8'),
              fileName: `code-${String(idx + 1)}.json`,
              messageLink: `https://applink.feishu.cn/client/message/open?openId=${'x'.repeat(100)}`,
            }]))
          : undefined;
        for (const views of [pendingViews, sentViews]) {
          const resolvedBlocks = views ? applyResolvedAttachmentsToBlocks(item.blocks, views) : [...item.blocks];
          const built = buildRunCard({
            ...terminalRc,
            rs: { ...terminalRc.rs, blocks: resolvedBlocks },
            processOnly: item.processOnly,
            answerOnly: item.answerOnly,
            continued: item.continued,
            unboundedProcess: !item.keepLatestOnOmit,
            compactProcess: item.compactProcess,
            keepLatestOnOmit: item.keepLatestOnOmit,
            processBodyBudget: item.processBodyBudget,
            omissionReason: item.omissionReason,
            bypassCardDisplayLayout: item.bypassCardDisplayLayout,
            overflowAttachments: views,
          });
          const m = measureCard(built);
          expect(m.bytes).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxBytes);
          expect(m.components).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxComponents);
          expect(m.tables).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxTables);
        }
      }
    }
  });

  it('sliding window preserves compaction markers, errors, and running tools via graded compression instead of dropping all pins', () => {
    const blocks: Block[] = [
      { kind: 'compaction', compaction: { id: 'cmp_pin', status: 'done', before: { used: 180_000, window: 200_000 }, after: { used: 40_000, window: 200_000 } } },
      { kind: 'tool', tool: { id: 'err_pin', kind: 'command', title: 'npm test', status: 'error', output: 'CRITICAL_ERR_PIN', exitCode: 1 } },
      ...Array.from({ length: 40 }, (_, i) => ({
        kind: 'tool' as const,
        tool: { id: `run_${String(i)}`, kind: 'command' as const, title: `echo RUN_${String(i)}_${'r'.repeat(700)}`, status: 'running' as const },
      })),
    ];
    const rc: RunCardState = {
      rs: { ...initialState, startedAt: 1, blocks },
      cardDisplay: compactCardDisplay,
      unboundedProcess: true,
    };
    const plan = planLiveRollover(rc, DEFAULT_CARD_BUDGET);
    expect(plan.action).toBe('keep');
    const card = buildSafeLiveCard({
      ...rc,
      compactProcess: true,
      keepLatestOnOmit: true,
      omissionReason: 'compact',
      processBodyBudget: plan.action === 'keep' ? plan.processBodyBudget : undefined,
    }, DEFAULT_CARD_BUDGET);
    const metrics = measureCard(card);
    expect(metrics.bytes).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxBytes);
    const rendered = JSON.stringify(card);
    expect(rendered).toContain('已压缩');
    expect(rendered).toContain('CRITICAL_ERR_PIN');
    expect(rendered).toContain('RUN_0_');
    expect(rendered).toContain('RUN_39_');
  });

  it('mixed display mode (tools=running, thinking=always) splits oversized thinking instead of uploading leading short tool as attachment', () => {
    const mixedDisplay = {
      ...defaultCardDisplay(),
      reply: { streamText: true, collapseAfterRun: true, processDetail: 'full' as const },
      blocks: defaultCardDisplay().blocks.map(b =>
        b.kind === 'tools' ? { ...b, mode: 'running' as const } : b,
      ),
    };
    const hugeThinking = Array.from({ length: 120 }, (_, i) => `思考段落 ${String(i)}：${'分析约束与边界条件。'.repeat(25)}`).join('\n\n');
    const blocks: Block[] = [
      { kind: 'tool', tool: { id: 'short_tool', kind: 'command', title: 'echo small', status: 'done', output: 'ok', exitCode: 0 } },
      { kind: 'reasoning', id: 'big_think', content: hugeThinking, streaming: true },
    ];
    const plan = planLiveRollover({
      rs: { ...initialState, startedAt: 1, blocks },
      cardDisplay: mixedDisplay,
      unboundedProcess: true,
    }, DEFAULT_CARD_BUDGET);
    expect(plan.action).toBe('rollover_process');
    if (plan.action === 'rollover_process') {
      expect(plan.partialBlock?.kind).toBe('reasoning');
      expect(plan.partialBlock?.key).toBe('reasoning:big_think');
      expect(plan.oversizedToUpload).toBeUndefined();
    }
  });

  it('compact tier never truncates final answer and paginates only the final answer if it exceeds one empty card', () => {
    const blocks: Block[] = [
      ...makeCommands(100, 300, 'ok'),
      { kind: 'text', id: 'ans', content: `完整最终结论：${'甲乙丙丁戊己庚辛。'.repeat(1_200)}`, streaming: false },
    ];
    const planned = planTerminalCards({
      rs: { ...initialState, startedAt: 1, completedAt: 5000, terminal: 'done', footer: null, blocks },
      cardDisplay: compactCardDisplay,
    });
    const processCards = planned.filter(c => c.role === 'process');
    const answerCards = planned.filter(c => c.role === 'answer');
    // At most 1 bounded process card; final answer paginated cleanly across answer cards without truncation.
    expect(processCards).toHaveLength(1);
    expect(answerCards.length).toBeGreaterThanOrEqual(2);
    const fullAnswer = answerCards.map(c => c.answerText).join('');
    expect(fullAnswer).toContain('完整最终结论：');
    expect(fullAnswer).not.toContain('内容较长，已截断');
  });

  it('Bug #1: tools/thinking set to running-only never freezes an empty process card during live streaming', () => {
    const runningOnlyDisplay = {
      ...defaultCardDisplay(),
      reply: { streamText: true, collapseAfterRun: true, processDetail: 'full' as const },
      blocks: defaultCardDisplay().blocks.map(b =>
        b.kind === 'tools' || b.kind === 'thinking' ? { ...b, mode: 'running' as const } : b,
      ),
    };
    const blocks = makeCommands(40, 800, 'ok');
    const plan = planLiveRollover({
      rs: { ...initialState, startedAt: 1, blocks },
      cardDisplay: runningOnlyDisplay,
      unboundedProcess: true,
    });
    expect(plan.action).toBe('keep');
    if (plan.action === 'keep') {
      expect(plan.keepLatestOnOmit).toBe(true);
      expect(plan.omissionReason).toBe('running_only');
      const liveCard = buildRunCard({
        rs: { ...initialState, startedAt: 1, blocks },
        cardDisplay: runningOnlyDisplay,
        compactProcess: plan.compactProcess,
        keepLatestOnOmit: plan.keepLatestOnOmit,
        omissionReason: plan.omissionReason,
        processBodyBudget: plan.processBodyBudget,
      });
      expect(measureCard(liveCard).bytes).toBeLessThanOrEqual(DEFAULT_CARD_BUDGET.maxBytes);
      expect(JSON.stringify(liveCard)).toContain('仅展示近期进度');
    }
  });

  it('Bug #2: early running parallel tool does not freeze a nearly-empty 1-block card, and all-running batch packs full', () => {
    // 1 small done tool + 1 stuck running tool + 20 settled tools -> should NOT split at index 1!
    const earlyRunningBlocks: Block[] = [
      { kind: 'tool', tool: { id: 't0', kind: 'command', title: 'echo first', status: 'done', output: 'ok', exitCode: 0 } },
      { kind: 'tool', tool: { id: 'early_run', kind: 'command', title: 'echo long_parallel', status: 'running' } },
      ...makeCommands(25, 900, 'ok'),
    ];
    const plan1 = planLiveRollover({
      rs: { ...initialState, startedAt: 1, blocks: earlyRunningBlocks },
      cardDisplay: fullCardDisplay,
      unboundedProcess: true,
    });
    expect(plan1.action).toBe('rollover_process');
    if (plan1.action === 'rollover_process') {
      expect(plan1.frozenBlocks.length).toBeGreaterThan(5);
    }

    // All-running parallel batch -> should pack multiple running tools onto card 1, never collapse to 1.
    const allRunningBlocks: Block[] = Array.from({ length: 26 }, (_, i) => ({
      kind: 'tool',
      tool: { id: `par_${String(i)}`, kind: 'command', title: `echo PAR_${String(i)}_${'p'.repeat(850)}`, status: 'running' },
    }));
    const plan2 = planLiveRollover({
      rs: { ...initialState, startedAt: 1, blocks: allRunningBlocks },
      cardDisplay: fullCardDisplay,
      unboundedProcess: true,
    });
    expect(plan2.action).toBe('rollover_process');
    if (plan2.action === 'rollover_process') {
      expect(plan2.frozenBlocks.length).toBeGreaterThan(5);
    }
  });

  it('Bug #3: small process split to keep a large streaming answer uses prose continuation label instead of capacity', () => {
    const smallProcess: Block[] = [
      { kind: 'tool', tool: { id: 't1', kind: 'command', title: 'ls -la', status: 'done', output: 'ok', exitCode: 0 } },
    ];
    const hugeStreamingAnswer: Block = {
      kind: 'text',
      id: 'ans',
      content: `长回答：${'一二三四五六七八九十。'.repeat(800)}`,
      streaming: true,
    };
    const plan = planLiveRollover({
      rs: { ...initialState, startedAt: 1, blocks: [...smallProcess, hugeStreamingAnswer] },
      cardDisplay: fullCardDisplay,
      unboundedProcess: true,
    });
    expect(plan.action).toBe('rollover_process');
    if (plan.action === 'rollover_process') {
      expect(plan.continued).toBe('prose');
      const card = buildRunCard({
        rs: { ...initialState, startedAt: 1, completedAt: 2000, terminal: 'done', footer: null, blocks: [...plan.frozenBlocks] },
        cardDisplay: fullCardDisplay,
        processOnly: true,
        continued: plan.continued,
        unboundedProcess: true,
      });
      const serialized = JSON.stringify(card);
      expect(serialized).toContain('过程已收起，后续内容见下一张卡片');
      expect(serialized).not.toContain('已达单卡容量，后续内容见下一张卡片');
    }
  });
});
