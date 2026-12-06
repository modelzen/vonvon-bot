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
    // Compaction lines always stay; from the first unit that doesn't fit, the rest are omitted.
    if (unit.marker || (omitted === 0 && fitsProcessBudget([...kept.map(item => item.element), unit.element], 512, componentBudget, bodyBudget))) {
      kept.push(unit);
    } else {
      omitted += unit.itemCount;
    }
  }
  if (omitted > 0) kept.push({ element: markdown(`_…后续 ${String(omitted)} 项过程已省略（卡片容量限制）_`), itemCount: 0, kind: 'other' });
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
  if (nonEmpty.length === 0) return { elements: [], kinds: [] };

  const pinned = new Set<number>();
  const errorIndices: number[] = [];
  nonEmpty.forEach((b, idx) => {
    if (b.kind === 'compaction') pinned.add(idx);
    else if (b.kind === 'tool' && b.tool.status === 'running') pinned.add(idx);
    else if (b.kind === 'tool' && b.tool.status === 'error') errorIndices.push(idx);
  });
  for (const idx of errorIndices.slice(-MAX_PINNED_ERRORS)) pinned.add(idx);

  const noticeFor = (omitted: number): ProcessUnit => ({
    element: markdown(
      opts.omissionReason === 'compact'
        ? `_…较早 ${String(omitted)} 项常规过程已省略（精简模式）_`
        : `_…较早 ${String(omitted)} 项过程已省略（仅展示近期进度）_`,
    ),
    itemCount: 0,
    kind: 'other',
  });

  const renderSlice = (cutIndex: number, includePinnedBeforeCut: boolean): ProcessUnit[] => {
    const selected: Block[] = [];
    let omittedBefore = 0;
    for (let i = 0; i < nonEmpty.length; i += 1) {
      if (i >= cutIndex || (includePinnedBeforeCut && pinned.has(i))) {
        selected.push(nonEmpty[i]!);
      } else {
        omittedBefore += 1;
      }
    }
    const units = processUnits(selected, {
      compactTools: true,
      detail: opts.detail,
      truncateProse: opts.truncateProse,
      live: opts.live,
      images: opts.images,
      overflowAttachments: opts.overflowAttachments,
    });
    return omittedBefore > 0 ? [noticeFor(omittedBefore), ...units] : units;
  };

  const searchCut = (includePinnedBeforeCut: boolean): ProcessUnit[] | null => {
    let lo = 1;
    let hi = nonEmpty.length;
    let best: ProcessUnit[] | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = renderSlice(mid, includePinnedBeforeCut);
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

  const bestWithPins = searchCut(true);
  if (bestWithPins) {
    return { elements: bestWithPins.map(u => u.element), kinds: bestWithPins.map(u => u.kind) };
  }
  const bestSuffixOnly = searchCut(false);
  if (bestSuffixOnly) {
    return { elements: bestSuffixOnly.map(u => u.element), kinds: bestSuffixOnly.map(u => u.kind) };
  }
  const noticeOnly = [noticeFor(nonEmpty.length)];
  return { elements: noticeOnly.map(u => u.element), kinds: noticeOnly.map(u => u.kind) };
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
  const { compactTools, detail, truncateProse, live, images, overflowAttachments } = opts;
  const units: ProcessUnit[] = [];
  let tools: ToolEntry[] = [];
  const flushTools = (): void => {
    if (compactTools) units.push(...compactToolUnits(tools, detail, overflowAttachments));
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
    const entry = compactToolEntry(tool, detail, overflowAttachments);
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

function closeUnbalancedFence(text: string): string {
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
  if (!openFence) return text;
  return `${text}\n${openFence.char.repeat(openFence.length)}`;
}

function truncateCompactProse(value: string, maxBytes: number, kind: 'reasoning' | 'text'): string {
  const { text, truncated } = sliceUtf8Bytes(value, maxBytes);
  if (!truncated) return value;
  const closed = closeUnbalancedFence(text.trimEnd());
  const label = kind === 'reasoning' ? '思考较长' : '内容较长';
  return `${closed}…\n\n_（${label}，已截断；共 ${String(value.length)} 字）_`;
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
