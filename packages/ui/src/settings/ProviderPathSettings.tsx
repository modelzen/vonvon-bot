import {useCallback, useEffect, useState} from 'react';
import {backendLabel, type HostSettingsView} from '@vonvon/protocol';
import {useClient} from '../client-context';
import {SettingsGroup, SettingsRow} from '../reference/components/system-settings';
import {Button, InlineNotice} from '../reference/components/ui';

/** Unified executable path editor for any CLI / ACP Provider (Codex, Antigravity, OpenCode, DeepSeek Harness). */
export function ProviderPathSettings({
  backendId,
  detectedCandidates = [],
  onSaved,
}: {
  backendId: string;
  detectedCandidates?: readonly string[];
  onSaved?: () => void;
}) {
  const client = useClient();
  const [view, setView] = useState<HostSettingsView>();
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const name = backendLabel(backendId);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const reply = await client.settings({type: 'read', scope: {kind: 'host'}});
      if (reply.kind !== 'view' || reply.view.scope.kind !== 'host' || !('runtime' in reply.view)) {
        throw new Error(reply.kind === 'refused' ? reply.message : '无法读取路径配置。');
      }
      setView(reply.view);
      const current = backendId === 'codex-appserver'
        ? reply.view.sections.execution.stored.codexBin
        : reply.view.sections.execution.stored.providerBins?.[backendId] ?? null;
      setDraft(current ?? '');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法读取路径配置。');
    } finally {
      setLoading(false);
    }
  }, [client, backendId]);

  useEffect(() => {void load();}, [load]);

  const savedValue = view
    ? (backendId === 'codex-appserver'
      ? view.sections.execution.stored.codexBin
      : view.sections.execution.stored.providerBins?.[backendId] ?? null)
    : null;
  const readonly = view?.sections.execution.access.kind === 'readonly';

  async function commit(nextPath: string | null) {
    if (!view || readonly || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const patch = backendId === 'codex-appserver'
        ? {codexBin: nextPath}
        : {providerBins: {[backendId]: nextPath}};
      const reply = await client.settings({
        type: 'save',
        edit: {scope: {kind: 'host'}, section: 'execution', revision: view.sections.execution.revision, patch},
      });
      if (reply.kind === 'refused') throw new Error(reply.message);
      if (reply.kind !== 'saved') throw new Error('保存未完成，请重试。');
      if (reply.result.kind === 'rejected') {
        throw new Error(reply.result.fields.map(field => field.message).join('；'));
      }
      if (reply.result.kind === 'conflict') {
        await load();
        throw new Error('配置已在别处更新，已刷新最新值，请重新确认。');
      }
      if (reply.result.kind === 'unavailable') {
        throw new Error(reply.result.reason.kind === 'readonly' ? reply.result.reason.message : '当前不可编辑。');
      }
      setNotice(nextPath ? '已保存可执行文件路径。' : '已恢复自动查找。');
      await load();
      onSaved?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败，请重试。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsGroup
      label={`${name} 可执行文件路径`}
      footer={backendId === 'codex-appserver'
        ? '指定绝对路径可覆盖自动扫描（例如多份 Codex 安装时锁定某一副本）；清空并点「恢复自动查找」即按系统路径自动检测。'
        : `后台服务若扫描不到 ${name} CLI，可在此填写绝对路径（如 ~/.local/bin/... 的完整路径），保存后立即用于检测与运行。`}
    >
      <SettingsRow
        title="自定义路径"
        description={savedValue ? `已指定：${savedValue}` : '当前为自动查找'}
        trailing={
          <div className="provider-path-controls">
            <input
              type="text"
              className="settings-field provider-path-input"
              aria-label={`${name} 可执行文件绝对路径`}
              placeholder={loading ? '正在读取…' : '输入绝对路径，例如 /usr/local/bin/...'}
              value={draft}
              disabled={loading || saving || readonly}
              onChange={event => {setDraft(event.target.value); setError(''); setNotice('');}}
            />
            <Button
              size="sm"
              variant="primary"
              loading={saving}
              disabled={loading || readonly || !draft.trim() || draft.trim() === (savedValue ?? '')}
              onClick={() => void commit(draft.trim())}
            >
              保存
            </Button>
            {savedValue && (
              <Button size="sm" variant="ghost" disabled={loading || saving || readonly} onClick={() => void commit(null)}>
                恢复自动查找
              </Button>
            )}
          </div>
        }
      />
      {detectedCandidates.length > 1 && (
        <SettingsRow
          title={`检测到 ${detectedCandidates.length} 个本机副本`}
          description="点击下方任一候选路径即可快速指定使用该副本"
          trailing={
            <div className="provider-candidate-chips">
              {detectedCandidates.map(candidate => (
                <button
                  key={candidate}
                  type="button"
                  className={`provider-candidate-chip${draft === candidate ? ' is-picked' : ''}`}
                  disabled={loading || saving || readonly}
                  onClick={() => setDraft(candidate)}
                  title={candidate}
                >
                  <code>{candidate}</code>
                </button>
              ))}
            </div>
          }
        />
      )}
      {error && <InlineNotice title="路径未保存" tone="danger">{error}</InlineNotice>}
      {notice && <p className="settings-save-status" role="status">{notice}</p>}
    </SettingsGroup>
  );
}
