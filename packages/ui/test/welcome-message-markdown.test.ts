import { describe, expect, it } from 'vitest';
import { buildDefaultWelcomeMessage, VONVON_COMMANDS_DOC_URL } from '@vonvon/protocol';
import { markdownToWelcomeDoc, welcomeDocToMarkdown } from '../src/welcome-message-markdown';

describe('welcome-message-markdown', () => {
  it('round-trips every default welcome message cleanly across conversation modes and providers', () => {
    const cases = [
      { conversation: 'threads' as const, noMention: true, provider: 'codex' },
      { conversation: 'threads' as const, noMention: false, provider: 'claude' },
      { conversation: 'shared' as const, noMention: false, provider: 'codex' },
      { conversation: 'shared' as const, noMention: true, provider: 'antigravity' },
      { conversation: 'smart' as const, noMention: false, provider: 'codex' },
    ];
    for (const input of cases) {
      const md = buildDefaultWelcomeMessage(input);
      const doc = markdownToWelcomeDoc(md);
      expect(welcomeDocToMarkdown(doc)).toBe(md);
    }
  });

  it('parses and serializes bullet lists, numbered lists, bold, italic, inline code, links, and line breaks', () => {
    const md = [
      '欢迎加入 **海外项目群**，支持 *强调* 和 `/help` 命令。',
      '- 第一项\n- 第二项 `codex`',
      '1. 先看文档\n2. 再发需求',
      `手册：[查看完整使用手册](${VONVON_COMMANDS_DOC_URL})`,
    ].join('\n\n');

    const doc = markdownToWelcomeDoc(md);
    expect(doc.content?.map(node => node.type)).toEqual(['paragraph', 'bulletList', 'orderedList', 'paragraph']);
    expect(welcomeDocToMarkdown(doc)).toBe(md);
  });

  it('keeps hard breaks inside a paragraph and preserves custom ordered list start numbers', () => {
    const md = '第一行\n第二行\n\n3. 第三步\n4. 第四步';
    const doc = markdownToWelcomeDoc(md);
    expect(doc.content?.[0]?.content?.some(node => node.type === 'hardBreak')).toBe(true);
    expect(doc.content?.[1]?.attrs).toEqual({ start: 3 });
    expect(welcomeDocToMarkdown(doc)).toBe(md);
  });

  it('ignores non-http(s) link protocols when serializing and parsing', () => {
    const unsafeDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'click', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }],
        },
      ],
    };
    expect(welcomeDocToMarkdown(unsafeDoc)).toBe('click');
    const parsed = markdownToWelcomeDoc('[click](javascript:alert(1))');
    expect(welcomeDocToMarkdown(parsed)).toBe('[click](javascript:alert(1))');
  });

  it('handles empty or whitespace-only input without crashing', () => {
    expect(welcomeDocToMarkdown(markdownToWelcomeDoc('   \n\n  '))).toBe('');
    expect(welcomeDocToMarkdown(null)).toBe('');
  });
});
