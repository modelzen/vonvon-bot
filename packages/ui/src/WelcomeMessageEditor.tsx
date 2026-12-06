import { useEffect, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import { TextSelection } from '@tiptap/pm/state';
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
import { isSafeLinkHref, markdownToWelcomeDoc, normalizeWelcomeLinkInput, welcomeDocToMarkdown } from './welcome-message-markdown';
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

const EMPTY_ACTIVE = { bold: false, italic: false, code: false, bulletList: false, orderedList: false, canLink: false };
type LinkDraft = { from: number; to: number; label: string; href: string };

function linkSelection(editor: Editor) {
  const { $from, $to } = editor.state.selection;
  const selection = TextSelection.between($from, $to);
  if (selection.$from.parent.isTextblock && selection.$from.sameParent(selection.$to)) return selection;
}

export default function WelcomeMessageEditor({
  value,
  disabled = false,
  canReset = false,
  error,
  onChange,
  onReset,
  onReady,
}: WelcomeMessageEditorProps) {
  const [linkDraft, setLinkDraft] = useState<LinkDraft>();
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
      setLinkDraft(undefined);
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
    setLinkDraft(undefined);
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
            canLink: Boolean(linkSelection(instance)),
          }
        : EMPTY_ACTIVE,
  }) ?? EMPTY_ACTIVE;

  function openLink() {
    if (!editor) return;
    const href = editor.getAttributes('link').href;
    if (editor.state.selection.empty && typeof href === 'string') editor.commands.extendMarkRange('link');
    const selection = linkSelection(editor);
    if (!selection) return;
    const { from, to } = selection;
    setLinkDraft({ from, to, label: editor.state.doc.textBetween(from, to), href: typeof href === 'string' ? href : '' });
  }

  function closeLink() {
    setLinkDraft(undefined);
    editor?.commands.focus();
  }

  const href = linkDraft?.label.trim() ? normalizeWelcomeLinkInput(linkDraft.href) : undefined;
  function applyLink() {
    if (!editor || disabled || !linkDraft || !href) return;
    const { from, to, label } = linkDraft;
    const { doc, storedMarks } = editor.state;
    const chain = editor.chain().focus();
    if (from !== to && doc.textBetween(from, to) === label) {
      chain.setTextSelection({ from, to }).unsetCode().setLink({ href }).run();
    } else {
      const start = doc.resolve(from);
      const marks = (from === to ? storedMarks ?? start.marks() : start.marksAcross(doc.resolve(to)) ?? [])
        .filter(mark => mark.type.name !== 'link' && mark.type.name !== 'code')
        .map(mark => mark.toJSON());
      chain.insertContentAt({ from, to }, { type: 'text', text: label, marks: [...marks, { type: 'link', attrs: { href } }] }).run();
    }
    setLinkDraft(undefined);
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
              title="无序列表"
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
              title="有序列表"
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
              aria-expanded={Boolean(linkDraft)}
              title="添加或编辑链接"
              disabled={disabled || !active.canLink}
              onMouseDown={event => event.preventDefault()}
              onClick={linkDraft ? closeLink : openLink}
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
        {linkDraft && (
          <form className="welcome-editor__link-form" noValidate onSubmit={event => {event.preventDefault(); applyLink();}}
            onKeyDown={event => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              closeLink();
            }}>
            <label>
              显示文字
              <input autoFocus={linkDraft.from === linkDraft.to} type="text" value={linkDraft.label}
                disabled={disabled} onChange={event => setLinkDraft({...linkDraft, label:event.target.value})}/>
            </label>
            <label>
              链接地址
              <input autoFocus={linkDraft.from !== linkDraft.to} type="text" inputMode="url" autoComplete="url" placeholder="example.com"
                value={linkDraft.href} disabled={disabled} onChange={event => setLinkDraft({...linkDraft, href:event.target.value})}/>
            </label>
            <Button type="submit" size="sm" disabled={disabled || !href}>应用链接</Button>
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
