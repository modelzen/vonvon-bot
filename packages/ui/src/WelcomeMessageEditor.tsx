import { useEffect, useRef } from 'react';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import Bold from '@tiptap/extension-bold';
import Italic from '@tiptap/extension-italic';
import Code from '@tiptap/extension-code';
import HardBreak from '@tiptap/extension-hard-break';
import Link from '@tiptap/extension-link';
import { BulletList, ListItem, ListKeymap, OrderedList } from '@tiptap/extension-list';
import { Placeholder, UndoRedo } from '@tiptap/extensions';
import { normalizeWelcomeMessage, WELCOME_MESSAGE_MAX_LENGTH } from '@vonvon/protocol';
import { isSafeLinkHref, markdownToWelcomeDoc, welcomeDocToMarkdown } from './welcome-message-markdown';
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

const EMPTY_ACTIVE = { bold: false, italic: false, code: false, bulletList: false, orderedList: false };

export default function WelcomeMessageEditor({
  value,
  disabled = false,
  canReset = false,
  error,
  onChange,
  onReset,
  onReady,
}: WelcomeMessageEditorProps) {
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
      Italic,
      Code,
      BulletList,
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
        placeholder: '输入入群后要发到群里的消息（行首输入 - 变圆点，输入 1. 变蓝色编号）…',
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
  }, [editor, value]);

  const active = useEditorState({
    editor,
    selector: ({ editor: instance }) =>
      instance
        ? {
            bold: instance.isActive('bold'),
            italic: instance.isActive('italic'),
            code: instance.isActive('code'),
            bulletList: instance.isActive('bulletList'),
            orderedList: instance.isActive('orderedList'),
          }
        : EMPTY_ACTIVE,
  }) ?? EMPTY_ACTIVE;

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
              className="welcome-editor__tool welcome-editor__tool--italic"
              aria-label="斜体"
              aria-pressed={active.italic}
              title="斜体（Cmd/Ctrl + I）"
              disabled={disabled || !editor}
              onMouseDown={event => event.preventDefault()}
              onClick={() => editor?.chain().focus().toggleItalic().run()}
            >
              I
            </button>
            <button
              type="button"
              className="welcome-editor__tool welcome-editor__tool--code"
              aria-label="行内代码"
              aria-pressed={active.code}
              title="行内代码（Cmd/Ctrl + E）"
              disabled={disabled || !editor}
              onMouseDown={event => event.preventDefault()}
              onClick={() => editor?.chain().focus().toggleCode().run()}
            >
              &lt;/&gt;
            </button>
            <span className="welcome-editor__divider" aria-hidden="true" />
            <button
              type="button"
              className="welcome-editor__tool"
              aria-label="无序列表"
              aria-pressed={active.bulletList}
              title="无序列表（行首输入 - 加空格）"
              disabled={disabled || !editor}
              onMouseDown={event => event.preventDefault()}
              onClick={() => editor?.chain().focus().toggleBulletList().run()}
            >
              • 列表
            </button>
            <button
              type="button"
              className="welcome-editor__tool"
              aria-label="有序列表"
              aria-pressed={active.orderedList}
              title="有序列表（行首输入 1. 加空格）"
              disabled={disabled || !editor}
              onMouseDown={event => event.preventDefault()}
              onClick={() => editor?.chain().focus().toggleOrderedList().run()}
            >
              1. 编号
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
      </div>
      {error && (
        <p className="welcome-editor__error" role="alert">
          {error}
        </p>
      )}
      <p className="welcome-editor__hint">
        行首输入 <code>- </code> 变圆点、输入 <code>1. </code> 变蓝色编号；发出后以飞书普通富文本消息展示。
      </p>
    </div>
  );
}
