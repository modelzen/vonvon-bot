import { useEffect, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import Bold from '@tiptap/extension-bold';
import HardBreak from '@tiptap/extension-hard-break';
import Link from '@tiptap/extension-link';
import { ListItem, ListKeymap, OrderedList } from '@tiptap/extension-list';
import { Placeholder, UndoRedo } from '@tiptap/extensions';
import { normalizeWelcomeMessage, WELCOME_MESSAGE_MAX_LENGTH } from '@vonvon/protocol';
import { isSafeLinkHref, markdownToWelcomeDoc, welcomeDocToMarkdown } from './welcome-message-markdown';
import { Button } from './reference/components/ui';
import './welcome-message-editor.css';

export interface WelcomeMessageEditorProps {
  value: string;
  disabled?: boolean;
  canReset?: boolean;
  error?: string;
  onChange: (markdown: string) => void;
  onReset: () => void;
  onReady?: () => void;
}

const EMPTY_ACTIVE = { bold: false, orderedList: false, link: false };

export default function WelcomeMessageEditor({
  value,
  disabled = false,
  canReset = false,
  error,
  onChange,
  onReset,
  onReady,
}: WelcomeMessageEditorProps) {
  const [linkInput, setLinkInput] = useState<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const lastSerializedRef = useRef(normalizeWelcomeMessage(value));

  const editor = useEditor({
    immediatelyRender: false,
    editable: !disabled,
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      Bold,
      OrderedList,
      ListItem,
      ListKeymap,
      Link.configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        isAllowedUri: url => isSafeLinkHref(url),
        shouldAutoLink: url => isSafeLinkHref(url),
      }),
      UndoRedo,
      Placeholder.configure({
        placeholder: '输入入群后要发到群里的消息…',
      }),
    ],
    content: markdownToWelcomeDoc(value),
    editorProps: {
      attributes: {
        class: 'welcome-editor__content',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': '入群消息内容',
      },
    },
    onUpdate({ editor: instance }) {
      const next = welcomeDocToMarkdown(instance.getJSON());
      lastSerializedRef.current = next;
      onChangeRef.current(next);
    },
  });

  useEffect(() => {
    if (!editor) return;
    onReadyRef.current?.();
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!disabled, false);
  }, [editor, disabled]);

  useEffect(() => {
    if (!editor) return;
    const normalized = normalizeWelcomeMessage(value);
    if (normalized === lastSerializedRef.current) return;
    lastSerializedRef.current = normalized;
    editor.commands.setContent(markdownToWelcomeDoc(normalized), { emitUpdate: false });
    setLinkInput(null);
  }, [editor, value]);

  const active = useEditorState({
    editor,
    selector: ({ editor: instance }) =>
      instance
        ? {
            bold: instance.isActive('bold'),
            orderedList: instance.isActive('orderedList'),
            link: instance.isActive('link'),
          }
        : EMPTY_ACTIVE,
  }) ?? EMPTY_ACTIVE;

  const linkHref = linkInput?.trim() ?? '';
  const validLink = isSafeLinkHref(linkHref);
  function closeLink() {
    setLinkInput(null);
    editor?.commands.focus();
  }
  function applyLink() {
    if (!editor || disabled || !validLink) return;
    const chain = editor.chain().focus();
    if (editor.state.selection.empty && !editor.isActive('link')) {
      chain.insertContent({ type: 'text', text: linkHref, marks: [{ type: 'link', attrs: { href: linkHref } }] }).run();
    } else {
      chain.extendMarkRange('link').setLink({ href: linkHref }).run();
    }
    setLinkInput(null);
  }

  const length = normalizeWelcomeMessage(value).length;
  const overLimit = length > WELCOME_MESSAGE_MAX_LENGTH;

  return (
    <div className="welcome-editor" data-disabled={disabled || undefined} data-invalid={Boolean(error) || undefined}>
      <div className="welcome-editor__frame">
        <EditorContent editor={editor} />
        <div className="welcome-editor__toolbar">
          <div className="welcome-editor__actions" role="toolbar" aria-label="入群消息格式">
            <button
              type="button"
              className="welcome-editor__tool welcome-editor__tool--bold"
              aria-label="加粗"
              aria-pressed={active.bold}
              title="加粗（Cmd/Ctrl + B）"
              disabled={disabled || !editor}
              onMouseDown={event => event.preventDefault()}
              onClick={() => editor?.chain().focus().toggleBold().run()}
            >
              B
            </button>
            <button
              type="button"
              className="welcome-editor__tool"
              aria-label="编号列表"
              aria-pressed={active.orderedList}
              title="编号列表"
              disabled={disabled || !editor}
              onMouseDown={event => event.preventDefault()}
              onClick={() => editor?.chain().focus().toggleOrderedList().run()}
            >
              1. 编号
            </button>
            <button
              type="button"
              className="welcome-editor__tool welcome-editor__tool--link"
              aria-label="链接"
              aria-expanded={linkInput !== null}
              aria-pressed={active.link}
              title="为选中文字添加链接，或插入网址"
              disabled={disabled || !editor}
              onMouseDown={event => event.preventDefault()}
              onClick={() => {
                if (!editor) return;
                if (linkInput !== null) closeLink();
                else setLinkInput(editor.getAttributes('link').href ?? '');
              }}
            >
              <Link2 size={14} aria-hidden="true"/> 链接
            </button>
          </div>
          <div className="welcome-editor__meta">
            <span className="welcome-editor__count" data-over={overLimit || undefined}>
              {length} / {WELCOME_MESSAGE_MAX_LENGTH}
            </span>
            <button
              type="button"
              className="welcome-editor__reset"
              disabled={disabled || !canReset}
              onClick={onReset}
            >
              恢复默认
            </button>
          </div>
        </div>
        {linkInput !== null && (
          <form className="welcome-editor__link-form" noValidate onSubmit={event => {event.preventDefault(); applyLink();}}
            onKeyDown={event => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              closeLink();
            }}>
            <input autoFocus aria-label="链接地址" type="url" placeholder="https://example.com"
              value={linkInput} disabled={disabled} onChange={event => setLinkInput(event.target.value)}/>
            <Button type="submit" size="sm" disabled={disabled || !validLink}>应用链接</Button>
            <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={closeLink}>取消</Button>
          </form>
        )}
      </div>
      {error && (
        <p className="welcome-editor__error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
