import type { JSONContent } from '@tiptap/core';
import { normalizeWelcomeMessage } from '@vonvon/protocol';

const ASCII_PUNCTUATION = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const INLINE_ESCAPE_CHARS = /[\\*_`[\]~]/g;

/** Only allow explicit `http://` and `https://` URLs with no whitespace or control characters. */
export function isSafeLinkHref(href: string): boolean {
  const trimmed = href.trim();
  if (!/^https?:\/\//i.test(trimmed) || /[\s\x00-\x1f]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Resolve the editor's link address, keeping explicit HTTP(S) and defaulting a bare host to HTTP. */
export function normalizeWelcomeLinkInput(input: string): string | undefined {
  const value = input.trim();
  if (isSafeLinkHref(value)) return value;

  const authority = value.split(/[/?#]/, 1)[0] ?? '';
  // A bare domain, localhost, or bracketed IPv6 can include a numeric port.
  const bareHost = /^(?:localhost|[^.:@\\\s]+(?:\.[^.:@\\\s]+)+\.?|\[[\da-f:.]+\])(?::\d+)?$/iu;
  if (!bareHost.test(authority) || value.includes('\\')) return undefined;

  const href = `http://${value}`;
  return isSafeLinkHref(href) ? href : undefined;
}

function escapeInlineText(text: string): string {
  return text.replace(INLINE_ESCAPE_CHARS, '\\$&');
}

function hasBalancedParens(value: string): boolean {
  let depth = 0;
  for (const ch of value) {
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function formatLinkDestination(href: string): string {
  if (!/[\\<>]/.test(href) && hasBalancedParens(href)) return href;
  return href.replace(/[\\()<>]/g, '\\$&');
}

function escapeBlockLineStart(line: string): string {
  if (/^\s*[-*+](?:\s|$)/.test(line)) return line.replace(/^(\s*)([-*+])/, '$1\\$2');
  if (/^\s*\d+\.(?:\s|$)/.test(line)) return line.replace(/^(\s*\d+)\./, '$1\\.');
  if (/^\s*#{1,6}(?:\s|$)/.test(line)) return line.replace(/^(\s*)(#{1,6})/, '$1\\$2');
  if (/^\s*>/.test(line)) return line.replace(/^(\s*)>/, '$1\\>');
  return line;
}

function wrapInlineCode(text: string): string {
  const runs = text.match(/`+/g);
  const fenceLen = runs ? Math.max(...runs.map(run => run.length)) + 1 : 1;
  const fence = '`'.repeat(fenceLen);
  const needsPadding =
    text.startsWith('`') ||
    text.endsWith('`') ||
    (text.length >= 2 && text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text));
  return needsPadding ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

type Mark = { type: string; attrs?: Record<string, unknown> };

function markKey(marks: readonly Mark[] | undefined): string {
  if (!marks?.length) return '';
  return marks
    .map(mark => {
      if (mark.type === 'link') {
        const href = typeof mark.attrs?.href === 'string' ? mark.attrs.href.trim() : '';
        return `link:${href}`;
      }
      return mark.type;
    })
    .sort()
    .join('|');
}

function coalesceTextNodes(nodes: readonly JSONContent[]): JSONContent[] {
  const merged: JSONContent[] = [];
  for (const node of nodes) {
    if (node.type === 'text') {
      const text = typeof node.text === 'string' ? node.text : '';
      if (!text) continue;
      const prev = merged[merged.length - 1];
      if (prev?.type === 'text' && markKey(prev.marks as Mark[] | undefined) === markKey(node.marks as Mark[] | undefined)) {
        prev.text = `${prev.text ?? ''}${text}`;
      } else {
        merged.push({
          type: 'text',
          text,
          ...(Array.isArray(node.marks) && node.marks.length ? { marks: node.marks } : {}),
        });
      }
    } else {
      merged.push(node);
    }
  }
  return merged;
}

function wrapEmphasis(text: string, marker: string): string {
  const match = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!match || !match[2]) return text;
  return `${match[1]}${marker}${match[2]}${marker}${match[3]}`;
}

function serializeTextNode(node: JSONContent): string {
  const raw = typeof node.text === 'string' ? node.text.replace(/\u00a0/g, ' ') : '';
  if (!raw) return '';
  const marks = Array.isArray(node.marks) ? node.marks : [];
  const hasCode = marks.some(mark => mark.type === 'code');
  const hasBold = marks.some(mark => mark.type === 'bold');
  const hasItalic = marks.some(mark => mark.type === 'italic');
  const linkMark = marks.find(mark => mark.type === 'link');
  const href = typeof linkMark?.attrs?.href === 'string' ? linkMark.attrs.href.trim() : '';

  let out = hasCode ? wrapInlineCode(raw) : escapeInlineText(raw);
  if (!hasCode) {
    if (hasBold && hasItalic) out = wrapEmphasis(out, '***');
    else if (hasBold) out = wrapEmphasis(out, '**');
    else if (hasItalic) out = wrapEmphasis(out, '*');
  }
  if (href && isSafeLinkHref(href)) {
    const destination = formatLinkDestination(href);
    out = `[${out}](${destination})`;
  }
  return out;
}

/** Serialize paragraph inline nodes into lines separated by `hardBreak`, escaping block line-starts. */
function serializeParagraphLines(nodes: readonly JSONContent[] | undefined): string[] {
  if (!nodes?.length) return [];
  const lines: JSONContent[][] = [[]];
  const collect = (items: readonly JSONContent[]) => {
    for (const node of items) {
      if (node.type === 'hardBreak') {
        lines.push([]);
      } else if (node.type === 'text') {
        lines[lines.length - 1]!.push(node);
      } else if (Array.isArray(node.content)) {
        collect(node.content);
      }
    }
  };
  collect(nodes);

  const rendered = lines.map(segment => {
    const coalesced = coalesceTextNodes(segment);
    const text = coalesced.map(serializeTextNode).join('');
    return escapeBlockLineStart(text);
  });

  while (rendered.length > 1 && !rendered[rendered.length - 1]) {
    rendered.pop();
  }
  return rendered;
}

function listHasAnyContent(node: JSONContent): boolean {
  const items = Array.isArray(node.content) ? node.content : [];
  for (const item of items) {
    if (item.type !== 'listItem' || !Array.isArray(item.content)) continue;
    for (const child of item.content) {
      if (child.type === 'paragraph') {
        if (serializeParagraphLines(child.content).some(line => line.trim().length > 0)) return true;
      } else if (child.type === 'bulletList' || child.type === 'orderedList') {
        if (listHasAnyContent(child)) return true;
      }
    }
  }
  return false;
}

function serializeList(node: JSONContent, ordered: boolean, baseIndent: string): string {
  if (!listHasAnyContent(node)) return '';
  const start =
    ordered && typeof node.attrs?.start === 'number' && Number.isInteger(node.attrs.start) && node.attrs.start > 0
      ? node.attrs.start
      : 1;
  const items = Array.isArray(node.content) ? node.content : [];
  const lines: string[] = [];

  items.forEach((item, index) => {
    if (item.type !== 'listItem') return;
    const prefix = ordered ? `${start + index}. ` : '- ';
    const continuationIndent = `${baseIndent}${' '.repeat(prefix.length)}`;
    const children = Array.isArray(item.content) ? item.content : [];

    type Segment = { kind: 'paragraph'; lines: string[] } | { kind: 'list'; lines: string[] };
    const segments: Segment[] = [];

    for (const child of children) {
      if (child.type === 'paragraph') {
        const paraLines = serializeParagraphLines(child.content);
        const hasText = paraLines.some(line => line.trim().length > 0);
        if (hasText) {
          segments.push({ kind: 'paragraph', lines: paraLines });
        } else if (!segments.length) {
          segments.push({ kind: 'paragraph', lines: [''] });
        }
      } else if (child.type === 'bulletList' || child.type === 'orderedList') {
        const nested = serializeList(child, child.type === 'orderedList', continuationIndent);
        if (nested) segments.push({ kind: 'list', lines: nested.split('\n') });
      }
    }

    if (!segments.length) {
      segments.push({ kind: 'paragraph', lines: [''] });
    }

    const itemLines: string[] = [];
    let firstSegment = true;
    let prevSegmentKind: Segment['kind'] | null = null;

    for (const segment of segments) {
      if (segment.kind === 'paragraph') {
        if (firstSegment) {
          const [head = '', ...rest] = segment.lines;
          itemLines.push(head ? `${baseIndent}${prefix}${head}` : `${baseIndent}${prefix.trimEnd()}`);
          for (const cont of rest) {
            itemLines.push(cont ? `${continuationIndent}${cont}` : continuationIndent);
          }
          firstSegment = false;
        } else {
          itemLines.push('');
          for (const cont of segment.lines) {
            itemLines.push(cont ? `${continuationIndent}${cont}` : continuationIndent);
          }
        }
      } else {
        if (firstSegment) {
          itemLines.push(`${baseIndent}${prefix.trimEnd()}`);
          firstSegment = false;
        } else if (prevSegmentKind === 'list') {
          itemLines.push('');
        }
        itemLines.push(...segment.lines);
      }
      prevSegmentKind = segment.kind;
    }

    lines.push(itemLines.join('\n'));
  });

  return lines.join('\n');
}

/**
 * Serialize a Tiptap document (`JSONContent`) into clean Feishu-compatible Markdown
 * for `msg_type: 'post'` (`tag: 'md'`).
 */
export function welcomeDocToMarkdown(doc: JSONContent | null | undefined): string {
  if (!doc || !Array.isArray(doc.content)) return '';
  const blocks: string[] = [];

  for (const node of doc.content) {
    if (node.type === 'paragraph') {
      const paraLines = serializeParagraphLines(node.content);
      const joined = paraLines.join('\n');
      if (joined.trim()) blocks.push(joined);
    } else if (node.type === 'bulletList') {
      const list = serializeList(node, false, '');
      if (list) blocks.push(list);
    } else if (node.type === 'orderedList') {
      const list = serializeList(node, true, '');
      if (list) blocks.push(list);
    }
  }

  return normalizeWelcomeMessage(blocks.join('\n\n'));
}

function pushText(out: JSONContent[], text: string, marks: readonly Mark[]): void {
  if (!text) return;
  const key = markKey(marks);
  const prev = out[out.length - 1];
  if (prev?.type === 'text' && markKey(prev.marks as Mark[] | undefined) === key) {
    prev.text = `${prev.text ?? ''}${text}`;
    return;
  }
  out.push({
    type: 'text',
    text,
    ...(marks.length ? { marks: marks.map(mark => ({ ...mark })) } : {}),
  });
}

function findMatchingCodeSpanEnd(input: string, openIndex: number, tickLen: number): number {
  let i = openIndex + tickLen;
  while (i < input.length) {
    if (input[i] === '`') {
      let run = 0;
      while (i + run < input.length && input[i + run] === '`') run++;
      if (run === tickLen) return i;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

function findClosingBracket(input: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let tickLen = 0;
      while (i + tickLen < input.length && input[i + tickLen] === '`') tickLen++;
      const close = findMatchingCodeSpanEnd(input, i, tickLen);
      i = close !== -1 ? close + tickLen : i + tickLen;
      continue;
    }
    if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      if (depth === 0) return i;
      depth--;
    }
    i++;
  }
  return -1;
}

function parseLinkDestination(input: string, openParenIndex: number): { href: string; endIndex: number } | null {
  let i = openParenIndex + 1;
  if (i >= input.length) return null;

  if (input[i] === '<') {
    i++;
    let href = '';
    while (i < input.length) {
      const ch = input[i]!;
      if (ch === '\\' && i + 1 < input.length && ASCII_PUNCTUATION.test(input[i + 1]!)) {
        href += input[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '>') {
        if (input[i + 1] === ')') return { href, endIndex: i + 1 };
        return null;
      }
      if (ch === '\n' || ch === '<') return null;
      href += ch;
      i++;
    }
    return null;
  }

  let href = '';
  let parenDepth = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length && ASCII_PUNCTUATION.test(input[i + 1]!)) {
      href += input[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      href += ch;
      i++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) return { href, endIndex: i };
      parenDepth--;
      href += ch;
      i++;
      continue;
    }
    if (/[\s\x00-\x1f]/.test(ch)) return null;
    href += ch;
    i++;
  }
  return null;
}

function findEmphasisClose(input: string, startIndex: number, delimiterLen: number): number {
  let i = startIndex;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let tickLen = 0;
      while (i + tickLen < input.length && input[i + tickLen] === '`') tickLen++;
      const close = findMatchingCodeSpanEnd(input, i, tickLen);
      i = close !== -1 ? close + tickLen : i + tickLen;
      continue;
    }
    if (ch === '*') {
      let run = 0;
      while (i + run < input.length && input[i + run] === '*') run++;
      const prev = input[i - 1];
      const canClose = prev !== undefined && !/\s/.test(prev);
      if (canClose && run >= delimiterLen) {
        if (delimiterLen === 1 && run === 2) {
          i += run;
          continue;
        }
        return i;
      }
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Parse inline Markdown (`code`, `[label](url)`, `***both***`, `**bold**`,
 * `*italic*`, and CommonMark backslash escapes) into Tiptap inline nodes.
 */
function parseInlineMarkdown(input: string, inheritedMarks: readonly Mark[] = [], insideLink = false): JSONContent[] {
  const out: JSONContent[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;

    // 1. CommonMark backslash escape for ASCII punctuation.
    if (ch === '\\' && i + 1 < input.length && ASCII_PUNCTUATION.test(input[i + 1]!)) {
      pushText(out, input[i + 1]!, inheritedMarks);
      i += 2;
      continue;
    }

    // 2. Inline code span (exact matching backtick fence length per CommonMark §6.1).
    if (ch === '`') {
      let tickLen = 0;
      while (i + tickLen < input.length && input[i + tickLen] === '`') tickLen++;
      const close = findMatchingCodeSpanEnd(input, i, tickLen);
      if (close !== -1) {
        let code = input.slice(i + tickLen, close);
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        pushText(out, code, [...inheritedMarks, { type: 'code' }]);
        i = close + tickLen;
        continue;
      }
      pushText(out, input.slice(i, i + tickLen), inheritedMarks);
      i += tickLen;
      continue;
    }

    // 3. Markdown link `[label](destination)` with balanced parentheses & escaped chars.
    if (ch === '[' && !insideLink) {
      const closeBracket = findClosingBracket(input, i);
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const dest = parseLinkDestination(input, closeBracket + 1);
        if (dest && isSafeLinkHref(dest.href)) {
          const label = input.slice(i + 1, closeBracket);
          const linkMarks: Mark[] = [...inheritedMarks, { type: 'link', attrs: { href: dest.href } }];
          out.push(...parseInlineMarkdown(label, linkMarks, true));
          i = dest.endIndex + 1;
          continue;
        }
      }
    }

    // 4. Emphasis (`***bold+italic***`, `**bold**`, `*italic*`).
    if (ch === '*') {
      let run = 0;
      while (i + run < input.length && input[i + run] === '*') run++;
      const nextChar = input[i + run];
      const canOpen = nextChar !== undefined && !/\s/.test(nextChar);
      const hasBold = inheritedMarks.some(mark => mark.type === 'bold');
      const hasItalic = inheritedMarks.some(mark => mark.type === 'italic');

      if (canOpen) {
        const candidates: Array<{ len: number; marks: Mark[] }> = [];
        if (run >= 3 && !(hasBold && hasItalic)) {
          candidates.push({
            len: 3,
            marks: [...inheritedMarks, ...(hasBold ? [] : [{ type: 'bold' }]), ...(hasItalic ? [] : [{ type: 'italic' }])],
          });
        }
        if (run >= 2 && !hasBold) {
          candidates.push({ len: 2, marks: [...inheritedMarks, { type: 'bold' }] });
        }
        if (run >= 1 && !hasItalic) {
          candidates.push({ len: 1, marks: [...inheritedMarks, { type: 'italic' }] });
        }

        let matched = false;
        for (const candidate of candidates) {
          const innerStart = i + candidate.len;
          const afterOpen = input[innerStart];
          if (afterOpen === undefined || /\s/.test(afterOpen)) continue;
          const close = findEmphasisClose(input, innerStart, candidate.len);
          if (close !== -1 && close > innerStart) {
            const inner = input.slice(innerStart, close);
            out.push(...parseInlineMarkdown(inner, candidate.marks, insideLink));
            i = close + candidate.len;
            matched = true;
            break;
          }
        }
        if (matched) continue;
      }

      pushText(out, '*', inheritedMarks);
      i++;
      continue;
    }

    pushText(out, ch, inheritedMarks);
    i++;
  }

  return out;
}

function paragraphNode(lines: readonly string[]): JSONContent {
  const content: JSONContent[] = [];
  lines.forEach((line, index) => {
    if (index > 0) content.push({ type: 'hardBreak' });
    content.push(...parseInlineMarkdown(line));
  });
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
}

function appendLineToParagraph(paragraph: JSONContent, line: string): void {
  if (!Array.isArray(paragraph.content)) paragraph.content = [];
  if (paragraph.content.length > 0) paragraph.content.push({ type: 'hardBreak' });
  paragraph.content.push(...parseInlineMarkdown(line));
}

function stripIndentColumns(line: string, columns: number): string {
  let col = 0;
  let index = 0;
  while (index < line.length && col < columns) {
    const ch = line[index]!;
    if (ch === ' ') {
      col += 1;
      index += 1;
    } else if (ch === '\t') {
      const step = 4 - (col % 4);
      if (col + step > columns) {
        return ' '.repeat(col + step - columns) + line.slice(index + 1);
      }
      col += step;
      index += 1;
    } else {
      break;
    }
  }
  return line.slice(index);
}

function measureIndent(line: string): { indent: number; rest: string } {
  let indent = 0;
  let index = 0;
  while (index < line.length) {
    const ch = line[index]!;
    if (ch === ' ') {
      indent += 1;
      index += 1;
    } else if (ch === '\t') {
      indent += 4 - (indent % 4);
      index += 1;
    } else {
      break;
    }
  }
  return { indent, rest: line.slice(index) };
}

interface ParsedMarker {
  listType: 'bulletList' | 'orderedList';
  start: number;
  markerWidth: number;
  content: string;
}

function parseListMarker(rest: string): ParsedMarker | null {
  const bullet = rest.match(/^([-*+])(?:([ \t])(.*)|$)/);
  if (bullet) {
    return {
      listType: 'bulletList',
      start: 1,
      markerWidth: 2,
      content: bullet[3] ?? '',
    };
  }
  const ordered = rest.match(/^(\d+)\.(?:([ \t])(.*)|$)/);
  if (ordered) {
    const num = Number.parseInt(ordered[1]!, 10);
    const digitsLen = ordered[1]!.length + 1;
    return {
      listType: 'orderedList',
      start: Number.isFinite(num) && num > 0 ? num : 1,
      markerWidth: digitsLen + 1,
      content: ordered[3] ?? '',
    };
  }
  return null;
}

interface ListFrame {
  type: 'bulletList' | 'orderedList';
  markerIndent: number;
  lastItemContentIndent: number;
  node: JSONContent;
  items: JSONContent[];
}

/**
 * Parse Feishu-compatible Markdown into a Tiptap document (`JSONContent`) so
 * the prefilled default welcome message and user-edited Markdown round-trip
 * cleanly with nested lists, multi-line list items, inline formatting, and safe links.
 */
export function markdownToWelcomeDoc(raw: string): JSONContent {
  const normalized = normalizeWelcomeMessage(raw);
  if (!normalized) return { type: 'doc', content: [{ type: 'paragraph' }] };

  const lines = normalized.split('\n');
  const blocks: JSONContent[] = [];
  let paragraphLines: string[] = [];
  const listStack: ListFrame[] = [];
  let sawBlankLine = false;

  const flushParagraph = () => {
    if (!paragraphLines.length) return;
    blocks.push(paragraphNode(paragraphLines));
    paragraphLines = [];
  };

  const closeAllLists = () => {
    listStack.length = 0;
  };

  for (const line of lines) {
    const { indent, rest } = measureIndent(line);

    if (!rest) {
      flushParagraph();
      sawBlankLine = true;
      continue;
    }

    const marker = parseListMarker(rest);
    if (marker) {
      flushParagraph();
      const itemContentIndent = indent + marker.markerWidth;
      const newItem: JSONContent = {
        type: 'listItem',
        content: [paragraphNode(marker.content ? [marker.content] : [])],
      };

      while (listStack.length > 0) {
        const top = listStack[listStack.length - 1]!;
        if (indent > top.markerIndent) break;
        if (!sawBlankLine && indent === top.markerIndent && marker.listType === top.type) break;
        listStack.pop();
      }

      const top = listStack[listStack.length - 1];
      if (!top) {
        const items = [newItem];
        const listNode: JSONContent = {
          type: marker.listType,
          ...(marker.listType === 'orderedList' && marker.start !== 1 ? { attrs: { start: marker.start } } : {}),
          content: items,
        };
        blocks.push(listNode);
        listStack.push({
          type: marker.listType,
          markerIndent: indent,
          lastItemContentIndent: itemContentIndent,
          node: listNode,
          items,
        });
      } else if (indent === top.markerIndent && marker.listType === top.type) {
        top.items.push(newItem);
        top.lastItemContentIndent = itemContentIndent;
      } else {
        const items = [newItem];
        const nestedNode: JSONContent = {
          type: marker.listType,
          ...(marker.listType === 'orderedList' && marker.start !== 1 ? { attrs: { start: marker.start } } : {}),
          content: items,
        };
        const parentItem = top.items[top.items.length - 1]!;
        if (!Array.isArray(parentItem.content)) parentItem.content = [];
        parentItem.content.push(nestedNode);
        listStack.push({
          type: marker.listType,
          markerIndent: indent,
          lastItemContentIndent: itemContentIndent,
          node: nestedNode,
          items,
        });
      }

      sawBlankLine = false;
      continue;
    }

    // Non-marker line: check if it continues an open list item on the stack.
    let targetDepth = -1;
    for (let depth = listStack.length - 1; depth >= 0; depth--) {
      if (indent >= listStack[depth]!.lastItemContentIndent) {
        targetDepth = depth;
        break;
      }
    }

    if (targetDepth >= 0) {
      listStack.length = targetDepth + 1;
      const frame = listStack[targetDepth]!;
      const item = frame.items[frame.items.length - 1]!;
      const continuation = stripIndentColumns(line, frame.lastItemContentIndent);
      if (!Array.isArray(item.content)) item.content = [];
      const lastChild = item.content[item.content.length - 1];
      if (!sawBlankLine && lastChild?.type === 'paragraph') {
        appendLineToParagraph(lastChild, continuation);
      } else {
        item.content.push(paragraphNode([continuation]));
      }
      sawBlankLine = false;
      continue;
    }

    closeAllLists();
    paragraphLines.push(line);
    sawBlankLine = false;
  }

  flushParagraph();
  closeAllLists();

  return { type: 'doc', content: blocks.length ? blocks : [{ type: 'paragraph' }] };
}
