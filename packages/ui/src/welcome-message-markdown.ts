import type { JSONContent } from '@tiptap/core';
import { normalizeWelcomeMessage } from '@vonvon/protocol';

const SAFE_LINK_PROTOCOL = /^https?:\/\//i;

function isSafeLinkHref(href: string): boolean {
  return SAFE_LINK_PROTOCOL.test(href.trim());
}

function escapeLinkText(text: string): string {
  return text.replace(/([[\]])/g, '\\$1');
}

function wrapInlineCode(text: string): string {
  const runs = text.match(/`+/g);
  const fenceLen = runs ? Math.max(...runs.map(run => run.length)) + 1 : 1;
  const fence = '`'.repeat(fenceLen);
  const padded = text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text;
  return `${fence}${padded}${fence}`;
}

function serializeTextNode(node: JSONContent): string {
  const raw = typeof node.text === 'string' ? node.text : '';
  if (!raw) return '';
  const marks = Array.isArray(node.marks) ? node.marks : [];
  const hasCode = marks.some(mark => mark.type === 'code');
  const hasBold = marks.some(mark => mark.type === 'bold');
  const hasItalic = marks.some(mark => mark.type === 'italic');
  const linkMark = marks.find(mark => mark.type === 'link');
  const href = typeof linkMark?.attrs?.href === 'string' ? linkMark.attrs.href.trim() : '';

  let out = hasCode ? wrapInlineCode(raw) : raw;
  if (!hasCode) {
    if (hasBold && hasItalic) out = `***${out}***`;
    else if (hasBold) out = `**${out}**`;
    else if (hasItalic) out = `*${out}*`;
  }
  if (href && isSafeLinkHref(href)) {
    if (raw.trim() === href && !hasBold && !hasItalic && !hasCode) {
      out = href;
    } else {
      out = `[${hasCode ? out : escapeLinkText(out)}](${href})`;
    }
  }
  return out;
}

function serializeInline(nodes: readonly JSONContent[] | undefined): string {
  if (!nodes?.length) return '';
  return nodes
    .map(node => {
      if (node.type === 'text') return serializeTextNode(node);
      if (node.type === 'hardBreak') return '\n';
      return serializeInline(node.content);
    })
    .join('');
}

function serializeList(node: JSONContent, ordered: boolean, depth: number): string {
  const indent = '  '.repeat(depth);
  const start = ordered && typeof node.attrs?.start === 'number' && Number.isInteger(node.attrs.start) && node.attrs.start > 0
    ? node.attrs.start
    : 1;
  const items = Array.isArray(node.content) ? node.content : [];
  const lines: string[] = [];

  items.forEach((item, index) => {
    if (item.type !== 'listItem') return;
    const prefix = ordered ? `${start + index}. ` : '- ';
    const continuationIndent = ' '.repeat(indent.length + prefix.length);
    const children = Array.isArray(item.content) ? item.content : [];
    const itemLines: string[] = [];

    for (const child of children) {
      if (child.type === 'paragraph') {
        const text = serializeInline(child.content).replace(/\u00a0/g, ' ').trim();
        if (!itemLines.length) {
          itemLines.push(`${indent}${prefix}${text}`);
        } else if (text) {
          itemLines.push(`${continuationIndent}${text}`);
        }
      } else if (child.type === 'bulletList') {
        if (!itemLines.length) itemLines.push(`${indent}${prefix}`);
        const nested = serializeList(child, false, depth + 1);
        if (nested) itemLines.push(nested);
      } else if (child.type === 'orderedList') {
        if (!itemLines.length) itemLines.push(`${indent}${prefix}`);
        const nested = serializeList(child, true, depth + 1);
        if (nested) itemLines.push(nested);
      }
    }

    const rendered = itemLines.join('\n');
    if (rendered.trim() && rendered.trim() !== '-' && !/^\d+\.$/.test(rendered.trim())) {
      lines.push(rendered);
    }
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
      const text = serializeInline(node.content).replace(/\u00a0/g, ' ').trim();
      if (text) blocks.push(text);
    } else if (node.type === 'bulletList') {
      const list = serializeList(node, false, 0);
      if (list) blocks.push(list);
    } else if (node.type === 'orderedList') {
      const list = serializeList(node, true, 0);
      if (list) blocks.push(list);
    }
  }

  return normalizeWelcomeMessage(blocks.join('\n\n'));
}

type Mark = { type: string; attrs?: Record<string, unknown> };

function pushText(out: JSONContent[], text: string, marks: readonly Mark[]): void {
  if (!text) return;
  out.push({
    type: 'text',
    text,
    ...(marks.length ? { marks: marks.map(mark => ({ ...mark })) } : {}),
  });
}

/** Parse inline Markdown (`code`, `[label](url)`, bare `https://...`, `***both***`, `**bold**`, `*italic*`) into Tiptap inline nodes. */
function parseInlineMarkdown(input: string, inheritedMarks: readonly Mark[] = []): JSONContent[] {
  const out: JSONContent[] = [];
  let cursor = 0;

  // Ordered by precedence: inline code, markdown link, bare URL, bold+italic, bold, italic.
  const token = /(`+)([^`]+?)\1|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+)|\*\*\*([^*]+?)\*\*\*|\*\*([^*]+?)\*\*|\*([^*]+?)\*/g;

  for (const match of input.matchAll(token)) {
    const start = match.index ?? 0;
    if (start < cursor) continue;
    if (start > cursor) {
      pushText(out, input.slice(cursor, start), inheritedMarks);
    }

    if (match[1] && match[2] !== undefined) {
      pushText(out, match[2].trim() ? match[2] : match[2], [...inheritedMarks, { type: 'code' }]);
    } else if (match[3] !== undefined && match[4] !== undefined) {
      const href = match[4];
      const label = match[3].replace(/\\([[\]])/g, '$1');
      if (isSafeLinkHref(href)) {
        out.push(...parseInlineMarkdown(label, [...inheritedMarks, { type: 'link', attrs: { href } }]));
      } else {
        pushText(out, match[0], inheritedMarks);
      }
    } else if (match[5] !== undefined) {
      let url = match[5];
      let trailing = '';
      while (/[.,;:!?。，；：！？]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      if (isSafeLinkHref(url)) {
        pushText(out, url, [...inheritedMarks, { type: 'link', attrs: { href: url } }]);
      } else {
        pushText(out, url, inheritedMarks);
      }
      if (trailing) pushText(out, trailing, inheritedMarks);
    } else if (match[6] !== undefined) {
      out.push(...parseInlineMarkdown(match[6], [...inheritedMarks, { type: 'bold' }, { type: 'italic' }]));
    } else if (match[7] !== undefined) {
      out.push(...parseInlineMarkdown(match[7], [...inheritedMarks, { type: 'bold' }]));
    } else if (match[8] !== undefined) {
      out.push(...parseInlineMarkdown(match[8], [...inheritedMarks, { type: 'italic' }]));
    }

    cursor = start + match[0].length;
  }

  if (cursor < input.length) {
    pushText(out, input.slice(cursor), inheritedMarks);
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

/**
 * Parse Feishu-compatible Markdown into a Tiptap document (`JSONContent`) so
 * the prefilled default welcome message opens with real bullet/numbered lists,
 * bold text, inline code pills, and clickable links.
 */
export function markdownToWelcomeDoc(raw: string): JSONContent {
  const normalized = normalizeWelcomeMessage(raw);
  if (!normalized) return { type: 'doc', content: [{ type: 'paragraph' }] };

  const lines = normalized.split('\n');
  const blocks: JSONContent[] = [];
  let paragraphLines: string[] = [];
  let listType: 'bulletList' | 'orderedList' | null = null;
  let listStart = 1;
  let listItems: JSONContent[] = [];

  const flushParagraph = () => {
    if (!paragraphLines.length) return;
    blocks.push(paragraphNode(paragraphLines));
    paragraphLines = [];
  };

  const flushList = () => {
    if (!listType || !listItems.length) {
      listType = null;
      listItems = [];
      return;
    }
    blocks.push({
      type: listType,
      ...(listType === 'orderedList' && listStart !== 1 ? { attrs: { start: listStart } } : {}),
      content: listItems,
    });
    listType = null;
    listStart = 1;
    listItems = [];
  };

  for (const line of lines) {
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }

    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const ordered = line.match(/^\s*(\d+)\.\s+(.*)$/);
    if (bullet) {
      flushParagraph();
      if (listType !== 'bulletList') {
        flushList();
        listType = 'bulletList';
      }
      listItems.push({ type: 'listItem', content: [paragraphNode([bullet[1] ?? ''])] });
    } else if (ordered) {
      flushParagraph();
      const num = Number.parseInt(ordered[1] ?? '1', 10);
      if (listType !== 'orderedList') {
        flushList();
        listType = 'orderedList';
        listStart = Number.isFinite(num) && num > 0 ? num : 1;
      }
      listItems.push({ type: 'listItem', content: [paragraphNode([ordered[2] ?? ''])] });
    } else {
      flushList();
      paragraphLines.push(line);
    }
  }

  flushParagraph();
  flushList();

  return { type: 'doc', content: blocks.length ? blocks : [{ type: 'paragraph' }] };
}
