// Adapted from vonvon-dsh's ordered Feishu process presentation.
import { DEFAULT_CARD_PROCESS_DETAIL, type CardProcessDetail } from '@vonvon/protocol';
import { md as markdown, type CardElement } from './cards';
import { processPanel } from './process-panel';
import { renderRichText } from './markdown-render';
import { toolPresentation, toolArguments } from './tool-presentation';
import { statusSymbol } from './process-status';
import { compactionLine } from './context-gauge';
import { blockKey } from './run-segment';
import { makePreview, wrapCodeFence } from './content-split';
import type { Block, ToolEntry, RunState, Terminal } from './run-state';

export const PROCESS_BODY_BUDGET = 22_000;
const PROCESS_COMPONENT_BUDGET = 120;
const PROCESS_TABLE_BUDGET = 5;
const DETAIL_MAX = 4_000;
const OUTPUT_MAX = 1_200;
const BALANCED_DETAIL_MAX_BYTES = 2_400;
const BALANCED_OUTPUT_MAX_BYTES = 1_200;
const COMPACT_DETAIL_MAX_BYTES = 800;
const COMPACT_ERROR_OUTPUT_MAX_BYTES = 600;
const ULTRA_COMPACT_DETAIL_MAX_BYTES = 96;
const ULTRA_COMPACT_ERROR_OUTPUT_MAX_BYTES = 240;
const COMPACT_REASONING_MAX_BYTES = 1_500;
const COMPACT_TEXT_MAX_BYTES = 3_000;
const COMPACT_GROUP_BUDGET = 18_000;
const MAX_PINNED_ERRORS = 8;

export interface OverflowAttachmentView {
  readonly status: 'streaming' | 'pending' | 'sent' | 'failed';
  readonly label: string;
  readonly preview: string;
  readonly bytes: number;
  readonly fileName?: string;
  readonly messageLink?: string;
  readonly error?: string;
}

export function formatOverflowAttachmentNotice(view: OverflowAttachmentView): string {
  if (view.status === 'streaming') {
    return `_（${view.label}超出单卡容量，生成完成后将通过附件提供完整原文…）_`;
  }
  if (view.status === 'pending') {
    return `_（${view.label}超出单卡容量，正在通过附件发送完整原文…）_`;
  }
  if (view.status === 'sent') {
    const fileLabel = view.fileName ?? '完整内容.txt';
    const ref = view.messageLink ? `[${fileLabel}](${view.messageLink})` : `\`${fileLabel}\``;
    return `📎 完整原文已通过附件发送：${ref}`;
  }
  const detail = view.error ? `（${view.error}）` : '';
  return `_（${view.label}超出单卡容量，附件发送失败${detail}，以上为截断预览）_`;
}

export function formatOverflowAttachmentMarkdown(view: OverflowAttachmentView): string {
  const notice = formatOverflowAttachmentNotice(view);
  return view.preview ? `${view.preview}\n\n${notice}` : notice;
}

/** Complete untruncated text record of a single tool operation for attachment upload. */
export function formatToolAttachmentText(tool: ToolEntry): string {
  const presentation = toolPresentation(tool);
  const command = commandFor(tool);
  const parts: string[] = [`# ${presentation.label}`];
  if (command !== undefined) {
    parts.push(`## 命令\n${command}`);
    const args = extraToolArguments(tool, command);
    if (args) parts.push(`## 调用参数\n${args}`);
  } else if (tool.detail !== undefined) {
    parts.push(`## 调用参数\n${tool.detail}`);
  } else {
    parts.push(`## 操作\n${tool.title}`);
  }
  if (tool.output !== undefined && tool.output !== '') {
    parts.push(`## ${tool.status === 'error' ? '错误' : '输出'}\n${tool.output}`);
  }
  if (tool.exitCode !== undefined && tool.exitCode !== null) {
    parts.push(`## 退出码\n${String(tool.exitCode)}`);
  }
  return parts.join('\n\n');
}

export function createToolOverflowView(
  tool: ToolEntry,
  status: OverflowAttachmentView['status'] = 'pending',
  extra: Partial<Pick<OverflowAttachmentView, 'fileName' | 'messageLink' | 'error'>> = {},
): OverflowAttachmentView {
  const raw = formatToolAttachmentText(tool);
  const command = commandFor(tool);
  const previewSource = command ?? tool.detail ?? tool.title;
  const preview = command !== undefined
    ? `**命令（预览）**\n${wrapCodeFence(previewSource.length > 360 ? `${previewSource.slice(0, 360).trimEnd()}\n…` : previewSource, 'bash')}`
    : makePreview(previewSource, 'tool');
  return {
    status,
    label: command !== undefined ? '该条命令' : '该项工具操作',
    preview,
    bytes: Buffer.byteLength(raw, 'utf8'),
    ...extra,
  };
}

interface ProcessUnit {
  readonly element: CardElement;
  readonly itemCount: number;
  readonly kind: 'tool' | 'thinking' | 'other';
  /** a compaction line: one short line, never dropped for the budget */
  readonly marker?: boolean;
}

export interface ProcessBodyOptions {
  readonly images?: ReadonlyMap<string, string>;
  readonly componentBudget?: number;
  readonly live?: boolean;
  /** Render without single-card omission. Used when multi-card continuation owns pagination. */
  readonly unbounded?: boolean;
  /** Process rendering tier (`compact` | `balanced` | `full`). Defaults to `balanced`. */
  readonly detail?: CardProcessDetail;
  /** Merge consecutive tools into compact markdown panels (dropping successful tool outputs while keeping failed errors). */
  readonly compactTools?: boolean;
  /** When single-card omission is needed, keep the newest suffix + pinned compaction/error/running items and omit earlier routine steps. */
  readonly keepLatestOnOmit?: boolean;
  /** Label reason for sliding-window omission notice. */
  readonly omissionReason?: 'compact' | 'running_only';
  /** Byte budget override for single-card bounded rendering. */
  readonly bodyBudget?: number;
  readonly overflowAttachments?: ReadonlyMap<string, OverflowAttachmentView>;
}

/** `live`: the run is still going, so an unfinished compaction reads as in progress. */
export function buildProcessBody(
  blocks: readonly Block[],
  images?: ReadonlyMap<string, string>,
  componentBudget = PROCESS_COMPONENT_BUDGET,
  live = false,
): CardElement[] {
  return buildProcessBodyWithKinds(blocks, images, componentBudget, live).elements;
}

export function buildProcessBodyWithKinds(
  blocks: readonly Block[],
  images?: ReadonlyMap<string, string>,
  componentBudget = PROCESS_COMPONENT_BUDGET,
  live = false,
  opts?: Omit<ProcessBodyOptions, 'images' | 'componentBudget' | 'live'>,
): { elements: CardElement[]; kinds: Array<'tool' | 'thinking' | 'other'> } {
  const detail = opts?.detail ?? DEFAULT_CARD_PROCESS_DETAIL;
  const bodyBudget = opts?.bodyBudget ?? PROCESS_BODY_BUDGET;
  const forceCompact = opts?.compactTools === true || detail === 'compact';
  const truncateProse = detail === 'compact';

  if (!opts?.unbounded && bodyBudget <= 0) {
    return { elements: [], kinds: [] };
  }

  if (!forceCompact) {
    const rich = processUnits(blocks, {
      compactTools: false,
      detail,
      truncateProse: false,
      live,
      images,
      overflowAttachments: opts?.overflowAttachments,
    });
    const richElements = rich.map(unit => unit.element);
    if (opts?.unbounded || fitsProcessBudget(richElements, 0, componentBudget, bodyBudget)) {
      return { elements: richElements, kinds: rich.map(unit => unit.kind) };
    }
  }

  const compact = processUnits(blocks, {
    compactTools: true,
    detail,
    truncateProse,
    live,
    images,
    overflowAttachments: opts?.overflowAttachments,
  });
  const compactElements = compact.map(unit => unit.element);
  if (opts?.unbounded || fitsProcessBudget(compactElements, 0, componentBudget, bodyBudget)) {
    return { elements: compactElements, kinds: compact.map(unit => unit.kind) };
  }

  if (opts?.keepLatestOnOmit) {
    return buildLatestBoundedProcess(blocks, {
      detail,
      truncateProse,
      live,
      images,
      componentBudget,
      bodyBudget,
      omissionReason: opts.omissionReason ?? (detail === 'compact' ? 'compact' : 'running_only'),
      overflowAttachments: opts.overflowAttachments,
    });
  }

  // Emergency single-card safety bound (used when continuation cannot create a card
  // or by standalone single-card callers).
  const kept: ProcessUnit[] = [];
  let omitted = 0;
  for (const unit of compact) {
    // Compaction lines stay when they fit; from the first unit that doesn't fit, the rest are omitted.
    if (
      (unit.marker && fitsProcessBudget([...kept.map(item => item.element), unit.element], 0, componentBudget, bodyBudget))
      || (omitted === 0 && fitsProcessBudget([...kept.map(item => item.element), unit.element], 512, componentBudget, bodyBudget))
    ) {
      kept.push(unit);
    } else {
      omitted += unit.itemCount;
    }
  }
  if (omitted > 0) {
    const notice: ProcessUnit = { element: markdown(`_…后续 ${String(omitted)} 项过程已省略（卡片容量限制）_`), itemCount: 0, kind: 'other' };
    if (fitsProcessBudget([...kept.map(item => item.element), notice.element], 0, componentBudget, bodyBudget)) {
      kept.push(notice);
    }
  }
  return { elements: kept.map(unit => unit.element), kinds: kept.map(unit => unit.kind) };
}

function buildLatestBoundedProcess(
  blocks: readonly Block[],
  opts: {
    readonly detail: CardProcessDetail;
    readonly truncateProse: boolean;
    readonly live: boolean;
    readonly images?: ReadonlyMap<string, string>;
    readonly componentBudget: number;
    readonly bodyBudget: number;
    readonly omissionReason: 'compact' | 'running_only';
    readonly overflowAttachments?: ReadonlyMap<string, OverflowAttachmentView>;
  },
): { elements: CardElement[]; kinds: Array<'tool' | 'thinking' | 'other'> } {
  const nonEmpty = blocks.filter(b => b.kind === 'tool' || b.kind === 'compaction' || b.content.trim() !== '');
  if (nonEmpty.length === 0 || opts.bodyBudget <= 0) return { elements: [], kinds: [] };

  const compactionIndices: number[] = [];
  const runningIndices: number[] = [];
  const allErrorIndices: number[] = [];
  nonEmpty.forEach((b, idx) => {
    if (b.kind === 'compaction') compactionIndices.push(idx);
    else if (b.kind === 'tool' && b.tool.status === 'running') runningIndices.push(idx);
    else if (b.kind === 'tool' && b.tool.status === 'error') allErrorIndices.push(idx);
  });
  const recentErrorIndices = allErrorIndices.slice(-MAX_PINNED_ERRORS);

  const noticeFor = (omitted: number): ProcessUnit => ({
    element: markdown(
      opts.omissionReason === 'compact'
        ? `_…较早 ${String(omitted)} 项常规过程已省略（精简模式）_`
        : `_…较早 ${String(omitted)} 项过程已省略（仅展示近期进度）_`,
    ),
    itemCount: 0,
    kind: 'other',
  });

  const renderSlice = (cutIndex: number, pinnedSet: ReadonlySet<number>, ultraCompactTools: boolean): ProcessUnit[] => {
    const selected: Block[] = [];
    let omittedBefore = 0;
    for (let i = 0; i < nonEmpty.length; i += 1) {
      if (i >= cutIndex || pinnedSet.has(i)) {
        selected.push(nonEmpty[i]!);
      } else {
        omittedBefore += 1;
      }
    }
    const units = processUnits(selected, {
      compactTools: true,
      ultraCompactTools,
      detail: opts.detail,
      truncateProse: opts.truncateProse,
      live: opts.live,
      images: opts.images,
      overflowAttachments: opts.overflowAttachments,
    });
    return omittedBefore > 0 ? [noticeFor(omittedBefore), ...units] : units;
  };

  const searchCut = (pinnedSet: ReadonlySet<number>, ultraCompactTools: boolean, minCut: number): ProcessUnit[] | null => {
    let lo = minCut;
    let hi = nonEmpty.length;
    let best: ProcessUnit[] | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = renderSlice(mid, pinnedSet, ultraCompactTools);
      const els = candidate.map(u => u.element);
      if (fitsProcessBudget(els, 0, opts.componentBudget, opts.bodyBudget)) {
        best = candidate;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return best;
  };

  const finish = (units: readonly ProcessUnit[]) => ({
    elements: units.map(u => u.element),
    kinds: units.map(u => u.kind),
  });

  const allPins = new Set<number>([...compactionIndices, ...recentErrorIndices, ...runningIndices]);
  // Pass 1: standard compact formatting keeping all pinned items (compaction + recent errors + running tools).
  const pass1 = searchCut(allPins, false, 1);
  if (pass1) return finish(pass1);

  // Pass 2: ultra-compact tool summaries (1-line running/routine entries, concise errors) so large parallel
  // running batches do not crowd out compaction markers, errors, or earlier running tools.
  const pass2 = searchCut(allPins, true, 0);
  if (pass2) return finish(pass2);

  // Pass 3: graded pin preservation — keep compaction markers + recent errors while sliding over running/routine items.
  if (runningIndices.length > 0 && (compactionIndices.length > 0 || recentErrorIndices.length > 0)) {
    const compactionAndErrors = new Set<number>([...compactionIndices, ...recentErrorIndices]);
    const pass3 = searchCut(compactionAndErrors, true, 1);
    if (pass3) return finish(pass3);
  }

  // Pass 4: keep compaction markers + as many newest errors as fit.
  for (let keepErrs = recentErrorIndices.length - 1; keepErrs >= 1; keepErrs -= 1) {
    const subset = new Set<number>([...compactionIndices, ...recentErrorIndices.slice(-keepErrs)]);
    const pass4 = searchCut(subset, true, 1);
    if (pass4) return finish(pass4);
  }

  // Pass 5: keep compaction markers + newest suffix.
  if (compactionIndices.length > 0) {
    const pass5 = searchCut(new Set<number>(compactionIndices), true, 1);
    if (pass5) return finish(pass5);
  }

  // Pass 6: newest suffix without pins (still ultra-compact).
  const pass6 = searchCut(new Set<number>(), true, 1);
  if (pass6) return finish(pass6);

  // Pass 7: 1-line omission notice if it fits; otherwise empty so card budget is never exceeded.
  const noticeOnly = [noticeFor(nonEmpty.length)];
  if (fitsProcessBudget(noticeOnly.map(u => u.element), 0, opts.componentBudget, opts.bodyBudget)) {
    return finish(noticeOnly);
  }
  return { elements: [], kinds: [] };
}

function fitsProcessBudget(
  elements: readonly CardElement[],
  reserve = 0,
  componentBudget = PROCESS_COMPONENT_BUDGET,
  bodyBudget = PROCESS_BODY_BUDGET,
): boolean {
  return Buffer.byteLength(JSON.stringify(elements), 'utf8') + reserve <= bodyBudget
    && estimateComponents(elements) + (reserve > 0 ? 1 : 0) <= componentBudget
    && estimateTables(elements) <= PROCESS_TABLE_BUDGET;
}

interface ProcessUnitsOptions {
  readonly compactTools: boolean;
  readonly ultraCompactTools?: boolean;
  readonly detail: CardProcessDetail;
  readonly truncateProse: boolean;
  readonly live: boolean;
  readonly images?: ReadonlyMap<string, string>;
  readonly overflowAttachments?: ReadonlyMap<string, OverflowAttachmentView>;
}

function processUnits(
  blocks: readonly Block[],
  opts: ProcessUnitsOptions,
): ProcessUnit[] {
  const { compactTools, ultraCompactTools = false, detail, truncateProse, live, images, overflowAttachments } = opts;
  const units: ProcessUnit[] = [];
  let tools: ToolEntry[] = [];
  const flushTools = (): void => {
    if (compactTools) units.push(...compactToolUnits(tools, detail, overflowAttachments, ultraCompactTools));
    else if (tools.length === 1) units.push({ element: toolPanel(tools[0]!, detail, overflowAttachments), itemCount: 1, kind: 'tool' });
    else if (tools.length > 1) units.push({
      element: processPanel(
        toolGroupTitle(tools),
        tools.map(tool => toolPanel(tool, detail, overflowAttachments)),
        false,
        { icon: toolPresentation(tools[0]!).icon, spacing: 8, titleColor: false },
      ),
      itemCount: tools.length,
      kind: 'tool',
    });
    tools = [];
  };

  for (const block of blocks) {
    if (block.kind === 'tool') {
      tools.push(block.tool);
      continue;
    }
    if (block.kind === 'compaction') {
      flushTools();
      units.push({ element: compactionLine(block.compaction, live), itemCount: 1, marker: true, kind: 'other' });
      continue;
    }
    if (block.content.trim() === '') continue;
    flushTools();
    const overflow = overflowAttachments?.get(blockKey(block));
    const rawContent = overflow ? formatOverflowAttachmentMarkdown(overflow) : block.content;
    const content = !overflow && truncateProse
      ? truncateCompactProse(rawContent, block.kind === 'reasoning' ? COMPACT_REASONING_MAX_BYTES : COMPACT_TEXT_MAX_BYTES, block.kind)
      : rawContent;
    const elements = renderRichText(content, images);
    elements.forEach(element => units.push({ element, itemCount: 1, kind: block.kind === 'reasoning' ? 'thinking' : 'other' }));
  }
  flushTools();
  return units;
}

function compactToolUnits(
  tools: readonly ToolEntry[],
  detail: CardProcessDetail,
  overflowAttachments?: ReadonlyMap<string, OverflowAttachmentView>,
  ultraCompact = false,
): ProcessUnit[] {
  const units: ProcessUnit[] = [];
  let batch: ToolEntry[] = [];
  let entries: string[] = [];
  const flush = (): void => {
    if (!batch.length) return;
    units.push({
      element: processPanel(
        toolGroupTitle(batch),
        [markdown(entries.join('\n\n'))],
        false,
        { icon: toolPresentation(batch[0]!).icon, spacing: 8, titleColor: false },
      ),
      itemCount: batch.length,
      kind: 'tool',
    });
    batch = [];
    entries = [];
  };

  for (const tool of tools) {
    const entry = ultraCompact
      ? ultraCompactToolEntry(tool, overflowAttachments)
      : compactToolEntry(tool, detail, overflowAttachments);
    const candidate = processPanel(
      toolGroupTitle([...batch, tool]),
      [markdown([...entries, entry].join('\n\n'))],
      false,
      { icon: toolPresentation(batch[0] ?? tool).icon, spacing: 8, titleColor: false },
    );
    if (batch.length && Buffer.byteLength(JSON.stringify(candidate), 'utf8') > COMPACT_GROUP_BUDGET) flush();
    batch.push(tool);
    entries.push(entry);
  }
  flush();
  return units;
}

function ultraCompactToolEntry(
  tool: ToolEntry,
  overflowAttachments?: ReadonlyMap<string, OverflowAttachmentView>,
): string {
  const presentation = toolPresentation(tool);
  const overflow = overflowAttachments?.get(`tool:${tool.id}`);
  if (overflow) {
    return `**${presentation.header}** ${formatOverflowAttachmentNotice(overflow)}`;
  }
  const summarySource = ((tool.kind === 'command' ? tool.title : presentation.command) ?? tool.title)
    .replace(/\s+/gu, ' ')
    .trim();
  const { text, truncated } = sliceUtf8Bytes(summarySource, ULTRA_COMPACT_DETAIL_MAX_BYTES);
  const inlineSummary = text ? ` \`${(truncated ? `${text}…` : text).replaceAll('`', "'")}\`` : '';
  const exitSuffix = tool.exitCode !== undefined && tool.exitCode !== null ? ` (退出码 \`${String(tool.exitCode)}\`)` : '';
  const head = `**${presentation.header}**${inlineSummary}${exitSuffix}`;
  if (tool.status === 'error' && tool.output !== undefined && tool.output !== '') {
    const err = sliceUtf8Bytes(tool.output, ULTRA_COMPACT_ERROR_OUTPUT_MAX_BYTES);
    const errText = err.truncated ? `${err.text}…` : err.text;
    return `${head}\n${wrapCodeFence(errText)}`;
  }
  return head;
}

function compactToolEntry(
  tool: ToolEntry,
  detail: CardProcessDetail,
  overflowAttachments?: ReadonlyMap<string, OverflowAttachmentView>,
): string {
  const presentation = toolPresentation(tool);
  const overflow = overflowAttachments?.get(`tool:${tool.id}`);
  if (overflow) {
    const parts = [`**${presentation.header}**`, formatOverflowAttachmentMarkdown(overflow)];
    if (tool.exitCode !== undefined && tool.exitCode !== null) parts.push(`**退出码** \`${String(tool.exitCode)}\``);
    return parts.join('\n\n');
  }
  const command = tool.kind === 'command' ? tool.title : presentation.command;
  const detailCap = detail === 'compact' ? COMPACT_DETAIL_MAX_BYTES : BALANCED_DETAIL_MAX_BYTES;
  const parts = [`**${presentation.header}**`];
  if (command !== undefined) {
    const renderedCmd = detail === 'compact' ? truncateBytesWithNotice(command, COMPACT_DETAIL_MAX_BYTES) : command;
    parts.push(wrapCodeFence(renderedCmd, 'bash'));
    const args = extraToolArguments(tool, command);
    if (args) parts.push(`**调用参数**\n${wrapCodeFence(truncateBytesWithNotice(args, detailCap), 'json')}`);
  } else if (tool.detail !== undefined) {
    parts.push(`**调用参数**\n${wrapCodeFence(truncateBytesWithNotice(tool.detail, detailCap))}`);
  } else {
    parts.push(`**操作**\n${wrapCodeFence(detail === 'compact' ? truncateBytesWithNotice(tool.title, COMPACT_DETAIL_MAX_BYTES) : tool.title)}`);
  }
  // Always keep concise error output on failed tools even in compact tool mode.
  if (tool.status === 'error' && tool.output !== undefined && tool.output !== '') {
    parts.push(`**错误**\n${wrapCodeFence(truncateBytesWithNotice(tool.output, COMPACT_ERROR_OUTPUT_MAX_BYTES))}`);
  }
  if (tool.exitCode !== undefined && tool.exitCode !== null) parts.push(`**退出码** \`${String(tool.exitCode)}\``);
  return parts.join('\n\n');
}

function toolPanel(
  tool: ToolEntry,
  detail: CardProcessDetail,
  overflowAttachments?: ReadonlyMap<string, OverflowAttachmentView>,
): CardElement {
  const presentation = toolPresentation(tool);
  const overflow = overflowAttachments?.get(`tool:${tool.id}`);
  const body = overflow
    ? [
        formatOverflowAttachmentMarkdown(overflow),
        ...(tool.exitCode !== undefined && tool.exitCode !== null ? [`**退出码** \`${String(tool.exitCode)}\``] : []),
      ].join('\n\n')
    : (toolBodyMarkdown(tool, detail) || '_无输出_');
  return processPanel(
    presentation.header,
    [markdown(body)],
    false,
    { icon: presentation.icon, bodyIndent: 20, spacing: 8, titleColor: false },
  );
}

function toolBodyMarkdown(tool: ToolEntry, detail: CardProcessDetail): string {
  const command = commandFor(tool);
  const capDetail = (v: string): string =>
    detail === 'full' ? truncateWithNotice(v, DETAIL_MAX) : truncateBytesWithNotice(v, BALANCED_DETAIL_MAX_BYTES);
  const capOutput = (v: string): string =>
    detail === 'full' ? truncateWithNotice(v, OUTPUT_MAX) : truncateBytesWithNotice(v, BALANCED_OUTPUT_MAX_BYTES);
  const parts: string[] = [];
  if (command !== undefined) {
    parts.push(`**命令**\n${wrapCodeFence(command, 'bash')}`);
    const args = extraToolArguments(tool, command);
    if (args) parts.push(`**调用参数**\n${wrapCodeFence(capDetail(args), 'json')}`);
  } else if (tool.detail !== undefined) {
    parts.push(`**调用参数**\n${wrapCodeFence(capDetail(tool.detail))}`);
  } else {
    parts.push(`**操作**\n${wrapCodeFence(tool.title)}`);
  }

  if (tool.output !== undefined && tool.output !== '') {
    parts.push(`**${tool.status === 'error' ? '错误' : '输出'}**\n${wrapCodeFence(capOutput(tool.output))}`);
  } else if (tool.kind === 'search' && tool.status === 'done') {
    parts.push('_（搜索结果已用于作答，不单独回传）_');
  }
  if (tool.exitCode !== undefined && tool.exitCode !== null) parts.push(`**退出码** \`${String(tool.exitCode)}\``);
  return parts.join('\n\n');
}

function commandFor(tool: ToolEntry): string | undefined {
  const presentation = toolPresentation(tool);
  return tool.kind === 'command' ? tool.title : presentation.command;
}

function extraToolArguments(tool: ToolEntry, command: string): string | undefined {
  const args = toolArguments(tool.detail);
  if (args) {
    const extra = Object.fromEntries(Object.entries(args).filter(([key, value]) => !((key === 'command' || key === 'cmd') && value === command)));
    return Object.keys(extra).length ? JSON.stringify(extra, null, 2) : undefined;
  }
  return tool.detail !== undefined && tool.detail !== command ? tool.detail : undefined;
}

function toolGroupTitle(tools: readonly ToolEntry[]): string {
  const unique = [...new Map(tools.map(tool => [tool.id, tool])).values()];
  const failed = unique.filter(tool => tool.status === 'error').length;
  const running = unique.some(tool => tool.status === 'running');
  const status = running ? 'running' : failed ? 'failed' : 'completed';
  return [`<font color='grey'>${unique.length} 项操作</font>`,
    failed ? `<font color='red'>· ${String(failed)} 项失败</font>` : '', statusSymbol(status)].filter(Boolean).join(' ');
}

function truncateWithNotice(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…\n（内容过长，已截断；完整内容 ${String(value.length)} 字符）` : value;
}

function sliceUtf8Bytes(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { text: value, truncated: false };
  let bytes = 0;
  let end = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return { text: value.slice(0, end), truncated: true };
}

function truncateBytesWithNotice(value: string, maxBytes: number): string {
  const { text, truncated } = sliceUtf8Bytes(value, maxBytes);
  return truncated ? `${text}…\n（内容过长，已截断；完整内容 ${String(value.length)} 字符）` : value;
}

const FENCE_CLOSE_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/u;

function openFenceInfo(text: string): { char: '`' | '~'; length: number } | null {
  let openFence: { char: '`' | '~'; length: number } | null = null;
  for (const line of text.split('\n')) {
    if (!openFence) {
      const m = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (m && !(m[1]![0] === '`' && (m[2] ?? '').includes('`'))) {
        openFence = { char: m[1]![0] as '`' | '~', length: m[1]!.length };
      }
    } else {
      const trimmed = line.replace(/^[ \t]{0,3}/u, '').replace(/[ \t]*$/u, '');
      if (trimmed.length >= openFence.length && [...trimmed].every(c => c === openFence!.char)) {
        openFence = null;
      }
    }
  }
  return openFence;
}

/**
 * Truncate markdown to at most `maxBytes` UTF-8 bytes while preserving valid
 * CommonMark code fences: closing fences always stand alone on their own line,
 * and both ellipsis and `notice` remain outside any fenced code block.
 */
export function truncateMarkdownWithNotice(
  value: string,
  maxBytes: number,
  notice: string,
): string {
  const { text, truncated } = sliceUtf8Bytes(value, maxBytes);
  if (!truncated) return value;
  const trimmed = text.trimEnd();
  const openFence = openFenceInfo(trimmed);
  if (openFence) {
    const closingFence = openFence.char.repeat(openFence.length);
    return `${trimmed}\n${closingFence}\n\n… ${notice}`;
  }
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1);
  if (FENCE_CLOSE_LINE_RE.test(lastLine)) {
    return `${trimmed}\n\n… ${notice}`;
  }
  return `${trimmed}…\n\n${notice}`;
}

function truncateCompactProse(value: string, maxBytes: number, kind: 'reasoning' | 'text'): string {
  const label = kind === 'reasoning' ? '思考较长' : '内容较长';
  return truncateMarkdownWithNotice(value, maxBytes, `_（${label}，已截断；共 ${String(value.length)} 字）_`);
}

export function runElapsedMs(state: RunState, now = Date.now()): number | undefined {
  if (state.startedAt === undefined) return undefined;
  return Math.max(0, (state.completedAt ?? now) - state.startedAt);
}

export function processTitle(
  status: Terminal,
  elapsedMs?: number,
): string {
  const label = elapsedMs === undefined || !Number.isFinite(elapsedMs) ? '执行过程' : `${status === 'running' ? '已处理' : '用时'} ${formatElapsed(elapsedMs)}`;
  const mark = status === 'running' ? 'running' : status === 'done' ? 'completed'
    : status === 'interrupted' ? 'stopped' : status === 'error' ? 'failed' : 'unknown';
  return [`<font color='grey'>${label}${status === 'idle_timeout' ? ' · 已超时' : ''}</font>`, statusSymbol(mark)].filter(Boolean).join(' ');
}

export function formatElapsed(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1_000));
  if (total === 0) return '不足 1 秒';
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3_600);
  return [hours > 0 ? `${String(hours)}小时` : '', minutes > 0 ? `${String(minutes)}分钟` : '', seconds > 0 ? `${String(seconds)}秒` : ''].filter(Boolean).join(' ');
}

export function currentAnswerIndex(blocks: readonly Block[]): number {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (block?.kind === 'tool' || block?.kind === 'compaction') return -1;
    if (block !== undefined && block.content.trim() !== '') return block.kind === 'text' ? index : -1;
  }
  return -1;
}

function estimateComponents(elements: readonly CardElement[]): number {
  return elements.reduce((total, element) => total + (element.tag === 'collapsible_panel' ? 4 : 1)
    + (Array.isArray(element.elements) ? estimateComponents(element.elements) : 0)
    + (Array.isArray(element.columns) ? estimateComponents(element.columns) : 0), 0);
}

function estimateTables(elements: readonly CardElement[]): number {
  return elements.reduce((total, element) => total + (element.tag === 'table' ? 1 : 0)
    + (Array.isArray(element.elements) ? estimateTables(element.elements) : 0)
    + (Array.isArray(element.columns) ? estimateTables(element.columns) : 0), 0);
}
