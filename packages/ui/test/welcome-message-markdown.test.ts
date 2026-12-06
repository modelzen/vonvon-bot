import { describe, expect, it } from 'vitest';
import { getSchema, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import HardBreak from '@tiptap/extension-hard-break';
import Bold from '@tiptap/extension-bold';
import Italic from '@tiptap/extension-italic';
import Code from '@tiptap/extension-code';
import Link from '@tiptap/extension-link';
import { BulletList, ListItem, OrderedList } from '@tiptap/extension-list';
import { buildDefaultWelcomeMessage } from '@vonvon/protocol';
import { isSafeLinkHref, markdownToWelcomeDoc, welcomeDocToMarkdown } from '../src/welcome-message-markdown';

/** Real Tiptap / ProseMirror schema matching WelcomeMessageEditor. */
const editorSchema = getSchema([
  Document,
  Paragraph,
  Text,
  HardBreak,
  Bold,
  Italic,
  Code,
  BulletList,
  OrderedList,
  ListItem,
  Link.configure({
    openOnClick: false,
    isAllowedUri: url => isSafeLinkHref(url),
    shouldAutoLink: url => isSafeLinkHref(url),
  }),
]);

/** Strip optional default attrs/keys added by ProseMirror `toJSON()` so doc trees compare cleanly. */
function normalizeDoc(node: JSONContent): JSONContent {
  const out: JSONContent = { type: node.type };
  if (node.text !== undefined) out.text = node.text;
  if (node.type === 'orderedList' && typeof node.attrs?.start === 'number' && node.attrs.start !== 1) {
    out.attrs = { start: node.attrs.start };
  }
  if (Array.isArray(node.marks) && node.marks.length) {
    out.marks = node.marks
      .map(mark => (mark.type === 'link' ? { type: 'link', attrs: { href: mark.attrs?.href } } : { type: mark.type }))
      .sort((a, b) => a.type.localeCompare(b.type));
  }
  if (Array.isArray(node.content) && node.content.length) {
    out.content = node.content.map(normalizeDoc);
  }
  return out;
}

/** Validate a doc against the real ProseMirror schema, serialize to Markdown, and re-parse back. */
function roundTripDoc(doc: JSONContent): { markdown: string; reparsed: JSONContent } {
  const pmBefore = editorSchema.nodeFromJSON(doc);
  const markdown = welcomeDocToMarkdown(pmBefore.toJSON());
  const reparsed = markdownToWelcomeDoc(markdown);
  const pmAfter = editorSchema.nodeFromJSON(reparsed);
  return { markdown, reparsed: normalizeDoc(pmAfter.toJSON()) };
}

describe('welcome-message-markdown', () => {
  it('round-trips all 24 default welcome messages cleanly in both Markdown and ProseMirror schema structure', () => {
    const conversations = ['threads', 'shared', 'smart'] as const;
    const providers = ['codex', 'claude', 'antigravity', 'dsh'] as const;
    for (const conversation of conversations) {
      for (const noMention of [true, false]) {
        for (const provider of providers) {
          const md = buildDefaultWelcomeMessage({ conversation, noMention, provider });
          const doc = markdownToWelcomeDoc(md);
          const pmDoc = editorSchema.nodeFromJSON(doc);
          const out = welcomeDocToMarkdown(pmDoc.toJSON());
          expect(out).toBe(md);
          expect(normalizeDoc(editorSchema.nodeFromJSON(markdownToWelcomeDoc(out)).toJSON())).toEqual(
            normalizeDoc(pmDoc.toJSON()),
          );
        }
      }
    }
  });

  it('escapes unmarked plain text so WYSIWYG text never turns into unintended Markdown formatting', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a*b*c and _foo_ and `raw` and ~~no~~ and c:\\path' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '[not a link](https://example.com/x) and [brackets]' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '- literal dash line' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '1. literal number line' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '# literal hash and > quote' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '> literal quote' }] },
      ],
    };

    const { markdown, reparsed } = roundTripDoc(doc);
    expect(markdown).toContain('a\\*b\\*c');
    expect(markdown).toContain('\\- literal dash line');
    expect(markdown).toContain('1\\. literal number line');
    expect(markdown).toContain('\\# literal hash');
    expect(markdown).toContain('\\> literal quote');

    // Paragraph 0: single plain text node with NO marks.
    expect(reparsed.content?.[0]).toEqual({
      type: 'paragraph',
      content: [{ type: 'text', text: 'a*b*c and _foo_ and `raw` and ~~no~~ and c:\\path' }],
    });
    // Literal block markers remain plain paragraphs, never lists or headings.
    expect(reparsed.content?.[2]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: '- literal dash line' }] });
    expect(reparsed.content?.[3]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: '1. literal number line' }] });
    expect(reparsed.content?.[4]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: '# literal hash and > quote' }] });
    expect(reparsed.content?.[5]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: '> literal quote' }] });
  });

  it('preserves nested lists, ordered marker widths, hard breaks, and multi-paragraph list items', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'parent' }] },
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      content: [
                        { type: 'paragraph', content: [{ type: 'text', text: 'child' }] },
                        {
                          type: 'orderedList',
                          attrs: { start: 9 },
                          content: [
                            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'nine' }] }] },
                            {
                              type: 'listItem',
                              content: [
                                { type: 'paragraph', content: [{ type: 'text', text: 'ten' }] },
                                {
                                  type: 'bulletList',
                                  content: [
                                    { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'under ten' }] }] },
                                  ],
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'line1' },
                    { type: 'hardBreak' },
                    { type: 'text', text: 'line2' },
                    { type: 'hardBreak' },
                    { type: 'text', text: '- literal dash after break' },
                  ],
                },
              ],
            },
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'para1' }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'para2' }] },
              ],
            },
          ],
        },
      ],
    };

    const { markdown, reparsed } = roundTripDoc(doc);
    expect(markdown).toBe([
      '- parent',
      '  - child',
      '    9. nine',
      '    10. ten',
      '        - under ten',
      '- line1',
      '  line2',
      '  \\- literal dash after break',
      '- para1',
      '',
      '  para2',
    ].join('\n'));
    expect(reparsed).toEqual(normalizeDoc(doc));
  });

  it('round-trips inline code containing backticks, padded spaces, and links with parentheses accurately', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'code: ' },
            { type: 'text', text: 'a`b', marks: [{ type: 'code' }] },
            { type: 'text', text: ', ' },
            { type: 'text', text: '`wrapped`', marks: [{ type: 'code' }] },
            { type: 'text', text: ', ' },
            { type: 'text', text: ' padded ', marks: [{ type: 'code' }] },
          ],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'docs', marks: [{ type: 'link', attrs: { href: 'https://example.com/a(b)' } }] },
            { type: 'text', text: ' and ' },
            { type: 'text', text: 'unbalanced', marks: [{ type: 'link', attrs: { href: 'https://example.com/a)b' } }] },
            { type: 'text', text: ' and ' },
            {
              type: 'text',
              text: 'https://example.com/wiki/Foo_(bar)',
              marks: [{ type: 'link', attrs: { href: 'https://example.com/wiki/Foo_(bar)' } }],
            },
          ],
        },
      ],
    };

    const { markdown, reparsed } = roundTripDoc(doc);
    expect(markdown).toContain('``a`b``');
    expect(markdown).toContain('`` `wrapped` ``');
    expect(markdown).toContain('[docs](https://example.com/a(b))');
    expect(markdown).toContain('[unbalanced](https://example.com/a\\)b)');
    expect(reparsed).toEqual(normalizeDoc(doc));
  });

  it('round-trips adjacent bold/italic emphasis and bold text containing literal asterisks', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
            { type: 'text', text: 'italic', marks: [{ type: 'italic' }] },
            { type: 'text', text: ' ' },
            { type: 'text', text: 'hello*star', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' ' },
            { type: 'text', text: 'both', marks: [{ type: 'bold' }, { type: 'italic' }] },
          ],
        },
      ],
    };

    const { reparsed } = roundTripDoc(doc);
    expect(reparsed).toEqual(normalizeDoc(doc));
  });

  it('strictly filters unsafe link protocols in both parser, serializer, and isSafeLinkHref', () => {
    expect(isSafeLinkHref('https://vonvon.bot/docs/commands/')).toBe(true);
    expect(isSafeLinkHref('http://localhost:3000/a(b)')).toBe(true);
    expect(isSafeLinkHref('javascript:alert(1)')).toBe(false);
    expect(isSafeLinkHref('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeLinkHref('mailto:user@example.com')).toBe(false);
    expect(isSafeLinkHref('ftp://files.example.com/a')).toBe(false);

    const parsedUnsafe = markdownToWelcomeDoc('[click](javascript:alert(1))');
    expect(JSON.stringify(parsedUnsafe)).not.toContain('"type":"link"');

    const serializedUnsafe = welcomeDocToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'click', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }],
        },
      ],
    });
    expect(serializedUnsafe).toBe('click');
  });

  it('handles blank input and empty documents cleanly', () => {
    expect(welcomeDocToMarkdown({ type: 'doc', content: [{ type: 'paragraph' }] })).toBe('');
    expect(welcomeDocToMarkdown(null)).toBe('');
    expect(markdownToWelcomeDoc('   \n  ')).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] });
  });
});
