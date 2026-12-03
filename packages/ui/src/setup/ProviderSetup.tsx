import {useEffect, useRef, useState} from 'react';
import {ArrowRight, Check, ChevronDown, ChevronRight, KeyRound, Package, RefreshCw, ShieldAlert} from 'lucide-react';
import type {CollaborationReply, Command, CommandResult, DesktopSnapshot, ToolState} from '@vonvon/protocol';
import {backendInstallProgress} from '@vonvon/protocol';
import {ConfirmDialog} from '../reference/components/ui/Dialog';
import {Button, IconButton} from '../reference/components/ui';
import {useActiveDevice, useClient} from '../client-context';
import {configureProvider, onDeviceText, remoteToolsNote, whereName} from '../device-copy';
import {settingAnchor} from '../search';
import {OperationActivity} from '../management/OperationActivity';
import {ProviderIcon} from '../settings/ProviderBadge';
import {ProviderPathSettings} from '../settings/ProviderPathSettings';
import {
  SETUP_PROVIDERS,
  isAcpTool,
  preferredProvider,
  providerAuthenticated,
  providerBackends,
  providerInstalled,
  providerNames,
  providerSignature,
  providerVendors,
  type SetupProvider,
} from './provider-state';
import {useProviderSetup} from './useProviderSetup';
import {CodexPathSettings} from '../settings/SettingsPanel';
import './provider-setup.css';

type Props = {
  snapshot: DesktopSnapshot;
  ready: boolean;
  busy: boolean;
  run: (command: Command) => Promise<CommandResult>;
  onContinue?: (provider: SetupProvider) => void;
  initialProvider?: SetupProvider;
};

export function SetupProgress({step}: {step: 1 | 2 | 3}) {
  return <ol className="provider-progress" aria-label="开始使用">
    {['准备 Provider', '添加 Bot', '连接群'].map((label, index) => <li key={label} aria-current={step === index + 1 ? 'step' : undefined} data-complete={step > index + 1 || undefined}>
      <span>{step > index + 1 ? <Check size={11} aria-hidden="true"/> : index + 1}</span>{label}
    </li>)}
  </ol>;
}

export function ProviderSetup(props: Props) {
  const [choice, setChoice] = useState<SetupProvider>();
  const selected = choice ?? props.initialProvider ?? preferredProvider(props.snapshot.tools);
  return <section className="provider-setup" aria-label="准备 Provider">
    <header className="provider-heading">
      <h1>先准备一个 Provider</h1>
      <p>选择一个准备好的 Provider，Vonvon 将直接复用它的原生配置与模型列表。</p>
    </header>
    <div className="provider-choices" role="group" aria-label="选择 Provider">
      {SETUP_PROVIDERS.map(id => {
        const tool = props.snapshot.tools.find(item => item.tool === id);
        const readyNow = providerInstalled(tool) && providerAuthenticated(tool);
        const installedNow = providerInstalled(tool);
        return <button key={id} type="button" className="provider-choice" aria-pressed={selected === id} onClick={() => setChoice(id)}>
          <span className="provider-choice__icon"><ProviderIcon provider={id} size={24}/></span>
          <strong>{providerNames[id]}</strong>
          <span>{providerVendors[id]}{readyNow ? ' · 已就绪' : installedNow ? ' · 已安装' : ''}</span>
          <span className="provider-choice__mark" aria-hidden="true">{selected === id && <Check size={10}/>}</span>
        </button>;
      })}
    </div>
    <ProviderPreparation key={selected} {...props} provider={selected}/>
  </section>;
}

type StatusTone = 'ready' | 'warn' | 'missing' | 'checking';

const CLAUDE_PREVIEW_ALIASES: Readonly<Record<string, string>> = {
  haiku: 'Haiku',
  sonnet: 'Sonnet',
  opus: 'Opus',
  opusplan: 'Opus Plan',
  'haiku[1m]': 'Haiku · 1M',
  'sonnet[1m]': 'Sonnet · 1M',
  'opus[1m]': 'Opus · 1M',
};

function previewModelLabel(provider: SetupProvider, model: {id: string; displayName?: string; source?: string}): {title: string; hint: string} {
  if (provider === 'claude' && Object.hasOwn(CLAUDE_PREVIEW_ALIASES, model.id)) {
    const alias = CLAUDE_PREVIEW_ALIASES[model.id]!;
    const target = model.source || (model.displayName && model.displayName.toLowerCase() !== alias.toLowerCase() && model.displayName !== model.id ? model.displayName : undefined);
    return {
      title: target ? `${alias} (${target.split('/').at(-1)})` : alias,
      hint: target ? `${alias} → ${target}` : model.id,
    };
  }
  const title = model.displayName || model.id;
  return {title, hint: model.source ? `${model.id} · ${model.source}` : model.id};
}

function providerStatus(id: SetupProvider, tool?: ToolState, liveReady = false): {label: string; tone: StatusTone} {
  if (!tool || tool.installation === 'unknown') return {label: '待检查', tone: 'checking'};
  if (tool.installation === 'missing') return {label: id === 'claude' ? '缺少运行组件' : '未安装', tone: 'missing'};
  if (tool.compatibility?.status === 'tooOld') return {label: '需要更新', tone: 'warn'};
  if (providerAuthenticated(tool) || liveReady) return {label: '已就绪', tone: 'ready'};
  if (tool.authentication === 'signedOut') return {label: '待配置', tone: 'warn'};
  return {label: '待检查', tone: 'checking'};
}

const PERMISSION_MODE_LABELS: Readonly<Record<string, string>> = {
  qa: '只读',
  write: '工作区可写',
  full: '完全访问',
};

function isFullOnlyTool(tool?: ToolState): boolean {
  return Boolean(tool?.supportedModes?.length === 1 && tool.supportedModes[0] === 'full');
}

function formatPermissionModes(modes?: readonly string[]): string {
  if (!modes?.length) return '只读 / 工作区可写 / 完全访问';
  if (modes.length === 1 && modes[0] === 'full') return '仅支持完全访问';
  return modes.map(mode => PERMISSION_MODE_LABELS[mode] ?? mode).join(' / ');
}

export function ProviderManager(props: Props & {reveal?: SetupProvider}) {
  const where = useActiveDevice();
  const remoteNote = where.isRemote && <p className="provider-check" role="note">{remoteToolsNote(where)}</p>;
  const [selected, setSelected] = useState<SetupProvider | null>();
  const [showUninstalled, setShowUninstalled] = useState(false);
  const [liveReadyByProvider, setLiveReadyByProvider] = useState<Partial<Record<SetupProvider, boolean>>>({});
  useEffect(() => {if (props.reveal) setSelected(props.reveal);}, [props.reveal]);
  const provider = selected === undefined ? props.reveal : selected;

  if (provider) {
    const detailTool = props.snapshot.tools.find(item => item.tool === provider);
    return <section className="provider-setup provider-detail--compact" aria-label="Provider" id={settingAnchor(providerNames[provider])}>
      <header className="provider-detail-heading">
        <span className="provider-detail-icon"><ProviderIcon provider={provider} size={28}/></span>
        <div>
          <nav className="provider-breadcrumb" aria-label="Provider 路径">
            <button type="button" onClick={() => setSelected(null)}>Provider</button>
            <ChevronRight size={14} aria-hidden="true"/>
            <h1 aria-current="page">{providerNames[provider]}</h1>
          </nav>
          <p>{providerVendors[provider]}{isFullOnlyTool(detailTool) ? ' · 仅支持完全访问' : ''}</p>
        </div>
      </header>
      {remoteNote}
      <ProviderPreparation key={provider} {...props} provider={provider} management/>
    </section>;
  }

  const detectedProviders = SETUP_PROVIDERS.filter(id => {
    const tool = props.snapshot.tools.find(item => item.tool === id);
    return Boolean(tool && tool.installation !== 'missing');
  });
  const missingProviders = SETUP_PROVIDERS.filter(id => {
    const tool = props.snapshot.tools.find(item => item.tool === id);
    return !tool || tool.installation === 'missing';
  });
  const primaryProviders = detectedProviders.length > 0 ? detectedProviders : [...SETUP_PROVIDERS];
  const hiddenProviders = detectedProviders.length > 0 ? missingProviders : [];

  const renderItem = (id: SetupProvider) => {
    const tool = props.snapshot.tools.find(item => item.tool === id);
    const {label: status, tone} = providerStatus(id, tool, Boolean(liveReadyByProvider[id]));
    const subtitleParts: string[] = [];
    if (tool?.version) {
      subtitleParts.push(id === 'claude' ? `Agent SDK · ${tool.version}` : tool.version);
    } else {
      subtitleParts.push(providerVendors[id]);
    }
    if (isFullOnlyTool(tool)) subtitleParts.push('仅支持完全访问');
    if (tool?.candidates && tool.candidates.length > 1) subtitleParts.push(`检测到 ${tool.candidates.length} 个副本`);
    return <div className="provider-list-item" key={id}>
      <button type="button" className="provider-list-row" onClick={() => setSelected(id)}>
        <span className="provider-row-icon"><ProviderIcon provider={id} size={24}/></span>
        <span className="provider-row-copy">
          <strong className="provider-row-title">{providerNames[id]}</strong>
          <small>{subtitleParts.join(' · ')}</small>
        </span>
        <span className={`provider-list-status provider-list-status--${tone}`}>
          <span className={`provider-status-dot provider-status-dot--${tone}`} aria-hidden="true"/>
          <span>{status}</span>
        </span>
        <ChevronRight size={15} aria-hidden="true"/>
      </button>
      <ProviderModelPreview
        provider={id}
        tool={tool}
        ready={props.ready}
        onLiveReady={ok => setLiveReadyByProvider(prev => (prev[id] === ok ? prev : {...prev, [id]: ok}))}
      />
    </div>;
  };

  return <section className="provider-setup" aria-label="Provider" id={settingAnchor('Provider')}>
    <header className="provider-heading">
      <h1>Provider</h1>
      <p>直接复用各 Provider 的原生认证与可用模型列表，无需在 Vonvon 中重复填写自定义模型。</p>
    </header>
    {remoteNote}
    <div className="provider-list">
      {primaryProviders.map(renderItem)}
      {hiddenProviders.length > 0 && <div className="provider-list-fold">
        <button
          type="button"
          className="provider-list-fold__toggle"
          aria-expanded={showUninstalled}
          onClick={() => setShowUninstalled(open => !open)}
        >
          <span>{showUninstalled ? `收起其余 ${hiddenProviders.length} 个未安装 Provider` : `显示其余 ${hiddenProviders.length} 个未安装 Provider`}</span>
          <ChevronDown size={14} className={showUninstalled ? 'is-open' : ''} aria-hidden="true"/>
        </button>
        {showUninstalled && <div className="provider-list-fold__body">{hiddenProviders.map(renderItem)}</div>}
      </div>}
    </div>
  </section>;
}

function ProviderModelPreview({
  provider,
  tool,
  ready,
  onLiveReady,
}: {
  provider: SetupProvider;
  tool?: ToolState;
  ready: boolean;
  onLiveReady?: (ok: boolean) => void;
}) {
  const client = useClient();
  const where = useActiveDevice();
  const signature = providerSignature(tool);
  const acp = isAcpTool(provider);
  const available = ready && providerInstalled(tool) && (providerAuthenticated(tool) || (acp && tool?.authentication !== 'signedOut'));
  const [retry, setRetry] = useState(0);
  const readRetry = useRef(0);
  const onLiveReadyRef = useRef(onLiveReady);
  onLiveReadyRef.current = onLiveReady;
  const [catalog, setCatalog] = useState<{
    signature: string;
    reply?: Extract<CollaborationReply, {kind: 'providerModels'}>;
    stale?: boolean;
    refreshing?: boolean;
    errorMessage?: string;
  }>();

  useEffect(() => {
    let current = true;
    setCatalog(previous => previous?.signature === signature ? {...previous, refreshing: true, errorMessage: undefined} : undefined);
    const refresh = retry > readRetry.current;
    readRetry.current = retry;
    if (available) {
      void client.collaboration({action: 'providerModels', backend: providerBackends[provider], ...(refresh ? {refresh: true} : {})}).then(reply => {
        if (!current) return;
        if (reply.kind === 'providerModels' && reply.state === 'ready' && reply.models.length) {
          setCatalog({signature, reply});
          onLiveReadyRef.current?.(true);
        } else {
          const message = reply.kind === 'providerModels' ? reply.message : reply.kind === 'refused' ? reply.message : undefined;
          setCatalog(previous => ({
            signature,
            reply: previous?.signature === signature && previous.reply?.models.length ? previous.reply : (reply.kind === 'providerModels' ? reply : undefined),
            stale: Boolean(previous?.signature === signature && previous.reply?.models.length),
            errorMessage: message,
          }));
          if (!acp) onLiveReadyRef.current?.(false);
        }
      }).catch(error => {
        if (!current) return;
        setCatalog(previous => ({
          signature,
          reply: previous?.signature === signature ? previous.reply : undefined,
          stale: Boolean(previous?.signature === signature && previous.reply?.models.length),
          errorMessage: error instanceof Error ? error.message : undefined,
        }));
      });
    } else {
      onLiveReadyRef.current?.(false);
    }
    return () => {current = false;};
  }, [client, provider, acp, available, signature, retry]);

  if (!available) return null;
  const result = catalog?.signature === signature ? catalog : undefined;
  const models = result?.reply?.models.filter(model => !model.hidden);
  const note = result?.reply?.note;
  const name = providerNames[provider];

  return <div className="provider-list-models" aria-label={`${name} 可用模型`}>
    <span className="provider-list-models__label">
      <span>
        可用模型{models?.length ? ` · ${models.length}` : ''}
        {result?.refreshing ? ' · 正在刷新…' : result?.stale ? ' · 上次读取，刷新失败' : ''}
      </span>
      <IconButton
        size="sm"
        variant="ghost"
        label={`刷新 ${name} 模型`}
        title={`刷新 ${name} 模型`}
        disabled={Boolean(result?.refreshing)}
        onClick={() => setRetry(value => value + 1)}
      >
        <RefreshCw size={14} strokeWidth={1.7} className={result?.refreshing ? 'provider-spin' : ''} aria-hidden="true"/>
      </IconButton>
    </span>
    {models?.length ? (
      <ul>
        {models.map(model => {
          const {title, hint} = previewModelLabel(provider, model);
          return <li key={model.id} title={hint}>{title}</li>;
        })}
      </ul>
    ) : (
      <span className="provider-list-models__state" role="status">
        {result ? onDeviceText(where, result.errorMessage || '暂时无法读取模型列表') : '正在读取…'}
        {result && (
          <IconButton size="sm" variant="ghost" label="重试" title="重新读取可用模型" onClick={() => setRetry(value => value + 1)}>
            <RefreshCw size={14} strokeWidth={1.7} aria-hidden="true"/>
          </IconButton>
        )}
      </span>
    )}
    {note && <p className="provider-list-models__note" role="note">{onDeviceText(where, note)}</p>}
  </div>;
}

export function ProviderPreparation({
  provider,
  snapshot,
  ready,
  busy,
  run,
  onContinue,
  management = false,
}: Props & {provider: SetupProvider; management?: boolean}) {
  const compact = management;
  const where = useActiveDevice();
  const state = useProviderSetup(provider, snapshot, ready, run);
  const [uninstallOpen, setUninstallOpen] = useState(false);
  const [cliUninstall, setCliUninstall] = useState(false);
  const [managementNotice, setManagementNotice] = useState('');
  const acp = isAcpTool(provider);
  const name = providerNames[provider];
  const componentName = provider === 'claude' ? 'Claude Agent SDK' : name;
  const installed = providerInstalled(state.tool);
  const auth = providerAuthenticated(state.tool) || (acp && state.check?.state === 'ready' && Boolean(state.check.models?.length));
  const detectionUnknown = !state.tool || state.tool.installation === 'unknown';
  const needsUpdate = !detectionUnknown && state.tool?.compatibility?.status === 'tooOld';
  const checking = state.check?.state === 'checking';
  const installing = Boolean(state.activeInstall || state.relevantToolInstall);
  const connecting = Boolean(state.activeLogin);
  const disabled = !ready || busy || state.working;
  const source = state.tools.find(item => item.tool === provider);
  // A managed copy is on no PATH: the terminal steps name what starts it (0.9.0 Linux acceptance).
  const command = source?.command ?? (provider === 'antigravity' ? 'agy' : provider);
  const codexSource = provider === 'codex' ? source : undefined;
  const managedCodex = codexSource?.installation === 'managed' && codexSource.source !== 'explicit';
  const externalCodex = codexSource?.installation === 'external' || codexSource?.source === 'explicit';
  const codexCanInstall = !acp && (provider !== 'codex' || managedCodex || codexSource?.installation === 'missing' || state.tool?.installation === 'missing' && !externalCodex);
  // The configuration, the install and the fix are the shown device's: 「X」 on a remote one, 本机 here (review 246-2).
  const here = whereName(where);
  const existing = where.isRemote ? `${here}上已有` : '本机已有';
  const codexSourceLabels: Record<string, string> = {app: 'Codex App', npm: 'npm', homebrew: 'Homebrew', standalone: '独立安装', explicit: '显式指定', managed: 'Vonvon 管理', unknown: existing};
  const codexSourceLabel = codexSource?.source === 'explicit' ? '显式指定' : codexSource?.installation === 'managed' ? 'Vonvon 管理' : codexSource?.installation === 'external'
    ? codexSourceLabels[codexSource.source ?? 'unknown'] ?? existing : '未安装';
  const acpSourceLabels: Record<string, string> = {explicit: '自定义路径', override: '自定义路径', env: '环境变量', path: '系统 PATH', search: existing};
  const acpSourceLabel = state.tool?.source ? acpSourceLabels[state.tool.source] ?? existing : installed ? existing : '未检测到';
  const currentVersion = provider === 'codex'
    ? source ? source.version : detectionUnknown ? null : state.tool?.version?.replace(/^codex-cli\s+/, '') ?? null
    : detectionUnknown ? null : state.tool?.version?.replace(/^codex-cli\s+/, '') ?? source?.version ?? null;
  const latestVersion = source?.latestVersion;
  const cliFailed = provider === 'claude' && source?.runtimeStatus === 'failed';
  const cliLabel = !source ? '正在检测…' : source.installation === 'missing' ? '未检测到' : cliFailed ? '无法启动' : source.runtimeStatus === 'unknown' ? '暂时无法确认' : '已安装';
  const installOutput = state.activeInstall?.replay.flatMap(item => item.type === 'log' ? [item.chunk] : []).join('') ?? '';
  const installLabel = installing
    ? state.activeInstall
      ? installOutput.includes(backendInstallProgress.verifying) ? '正在校验安装结果…' : installOutput ? '正在下载并安装组件，可能需要几分钟…' : '正在准备安装…'
      : '正在安装，请稍候…'
    : installed
      ? `已安装${currentVersion ? ` · ${currentVersion}` : ''}`
      : needsUpdate
        ? '需要更新'
        : state.tool?.installation === 'missing'
          ? (acp ? '未检测到可执行文件' : '未安装')
          : checking || !state.check && !state.issue
            ? '正在检测…'
            : '检测异常';
  const authLabel = detectionUnknown
    ? '等待检测结果'
    : !installed
      ? (acp ? '安装后自动检测' : externalCodex ? '更新后检测' : '安装后检测')
      : state.check?.state === 'checking'
        ? '正在检查…'
        : auth
          ? (where.isRemote ? `已读取${here}上的配置` : '已读取本机配置')
          : state.tool?.authentication === 'signedOut'
            ? '未检测到可用配置'
            : '暂时无法确认';
  const candidates = state.tool?.candidates ?? [];
  const resolvedExecutable = provider === 'codex' ? (source?.executable ?? state.tool?.executable) : (state.tool?.executable ?? source?.executable);
  const visibleModels = state.check?.models?.filter(model => !model.hidden);

  async function checkVersion() {
    if (provider === 'codex') {
      const scanned = await state.request({type: 'scan'});
      if (scanned?.kind !== 'tools') setManagementNotice('暂时无法刷新安装信息，请重新检测。');
      else setManagementNotice('');
      return;
    }
    if (acp) {
      await state.verify();
      setManagementNotice('已重新检测安装状态与模型列表。');
      return;
    }
    const reply = await state.request({type: 'backendVersion', id: 'claude-agent'});
    if (reply?.kind === 'backendVersion') {
      setManagementNotice(reply.latest ? `验证版本：${reply.latest}` : '暂时无法查询最新版本。');
    }
  }
  async function manageCli(action: 'install' | 'update' | 'uninstall' | 'authStatus') {
    const reply = await (action === 'install' || action === 'update' ? state.installTool('claude', action === 'update') : state.request({type: action, tool: 'claude'}));
    if (reply?.kind === 'applied' || reply?.kind === 'auth') {setManagementNotice(reply.message); setCliUninstall(false); await state.read(); await state.verify();}
  }
  async function uninstall() {
    const reply = await state.request(provider === 'codex' ? {type: 'uninstall', tool: 'codex'} : {type: 'backendUninstall', id: 'claude-agent'});
    if (reply?.kind === 'applied') {setUninstallOpen(false); setManagementNotice(reply.message); await state.read(); await state.verify();}
  }

  return <div className="provider-preparation">
    <div className="provider-steps">
      <div className="provider-step">
        <span className={`provider-step__number${installed && !installing ? ' is-complete' : ''}`}>
          {compact ? <Package size={16}/> : installed && !installing ? <Check size={13}/> : '1'}
        </span>
        <div className="provider-step__copy">
          <strong>{compact ? componentName : `${detectionUnknown || externalCodex || acp ? '检测' : '安装'} ${componentName}`}</strong>
          {installing ? <OperationActivity label={installLabel}/> : <span>{installLabel}</span>}
        </div>
        {installing ? <Button size="sm" disabled={!ready} onClick={() => void state.cancelInstall()}>取消</Button>
          : detectionUnknown ? <IconButton size="sm" variant="ghost" label="重新检测" title="重新检测" disabled={disabled || checking} onClick={() => void state.verify()}><RefreshCw size={15} strokeWidth={1.7} aria-hidden="true"/></IconButton>
          : !installed ? codexCanInstall
            ? <Button size="sm" disabled={disabled} onClick={() => void state.installProvider(needsUpdate)}>{needsUpdate ? (provider === 'claude' ? '更新 SDK' : '更新') : (provider === 'claude' ? '安装 SDK' : '安装')}</Button>
            : <IconButton size="sm" variant="ghost" label="重新检测" title="重新检测" disabled={disabled || checking} onClick={() => void state.verify()}><RefreshCw size={15} strokeWidth={1.7} aria-hidden="true"/></IconButton>
          : compact ? null : <Check size={16} className="provider-ready-icon" aria-label="已安装"/>}
      </div>
      <div className="provider-step">
        <span className={`provider-step__number${auth && installed ? ' is-complete' : ''}`}>
          {compact ? <KeyRound size={16}/> : auth && installed ? <Check size={13}/> : '2'}
        </span>
        <div className="provider-step__copy">
          <strong>{where.isRemote ? `${here}上的配置` : '本机配置'}</strong>
          <span>{authLabel}</span>
        </div>
        {!detectionUnknown && <Button size="sm" disabled={disabled || !installed || installing || state.check?.state === 'checking'} onClick={() => void state.verify()}>{auth ? '重新检测' : '检测配置'}</Button>}
      </div>
    </div>

    {externalCodex && needsUpdate && !management && (
      <p className="provider-check">{onDeviceText(where, codexSource?.updateInstructions || '请通过原安装方式更新 Codex，完成后点「重新检测」。')}</p>
    )}

    <p className="provider-config-guide">
      {configureProvider(where, provider)}
      {provider === 'codex' ? <>可以用 Codex App 或 <code>{command}</code> 命令行配置。</>
        : provider === 'claude' ? <>可以用 Claude Code（<code>{command}</code>）配置。</>
          : !installed && state.tool?.installHint ? <> {onDeviceText(where, state.tool.installHint)}</>
            : !auth && state.tool?.authHint ? <> {onDeviceText(where, state.tool.authHint)}</>
              : !auth ? <>请先在终端使用 <code>{command}</code> 完成配置并确认可以正常对话。</> : null}
    </p>

    {isFullOnlyTool(state.tool) && (
      <div className="provider-acp-note" role="note">
        <ShieldAlert size={14} aria-hidden="true"/>
        <span>{name} 暂不支持受限沙箱模式，在群聊中使用时仅开放「完全访问」权限。</span>
      </div>
    )}

    {candidates.length > 1 && (
      <div className="provider-problem" role="status">
        <p>
          {where.isRemote ? `${here}上` : '本机'}检测到 {candidates.length} 个 {name} 可执行文件，当前使用{' '}
          <code>{resolvedExecutable ?? candidates[0]}</code>。如发现可用模型与终端不一致，可在下方指定路径。
        </p>
      </div>
    )}

    {cliFailed && <div className="provider-problem" role="status">{where.isRemote
      ? <>{here}上的 Claude Code 无法启动。请先在{here}的终端运行 <code>{command}</code>，修复问题并确认可以使用，再回来重新检测。Vonvon 会复用{here}上 Claude 的认证或 API 配置。</>
      : <>本机 Claude Code 无法启动。请先在终端运行 <code>{command}</code>，修复问题并确认可以使用，再回来重新检测。Vonvon 会复用本机 Claude 的认证或 API 配置。</>}</div>}

    {state.check?.state === 'checking' && installed && auth && <p className="provider-check"><OperationActivity label="正在读取可用模型…" state="connecting"/></p>}
    {state.canContinue && !compact && <p className="provider-check provider-check--ready" role="status"><Check size={14}/>{name} 已准备好<span>· {visibleModels?.length ?? 0} 个模型</span></p>}
    {!installing && (state.issue || state.check?.message) && <div className="provider-problem" role="status">
      <p>{onDeviceText(where, state.issue || state.check?.message || '')}</p>
      {!detectionUnknown && <IconButton size="sm" variant="ghost" label="重新检测" title="重新检测" disabled={disabled || state.check?.state === 'checking'} onClick={() => {void state.read().catch(() => {}); void state.verify();}}><RefreshCw size={15} strokeWidth={1.7} aria-hidden="true"/></IconButton>}
    </div>}

    {onContinue && <footer className="provider-footer"><Button variant="primary" disabled={!state.canContinue || busy} icon={<ArrowRight size={15}/>} onClick={() => {if (state.canContinue) onContinue(provider);}}>继续</Button></footer>}

    {management && <>
      {installed && (
        <div className="provider-models-heading">
          <span>实时模型目录{visibleModels?.length ? ` · ${visibleModels.length} 个模型` : ''}{state.check?.stale ? ' · 上次读取' : ''}</span>
          <Button size="sm" disabled={disabled || state.check?.state === 'checking'} onClick={() => void state.verify()}>刷新模型</Button>
        </div>
      )}
      {state.check?.note && <p className="provider-check" role="note">{onDeviceText(where, state.check.note)}</p>}
      {visibleModels?.length ? (
        <details className="provider-models" open>
          <summary><span>可用模型</span><span>{visibleModels.length}</span></summary>
          <div className="provider-models__list">
            {visibleModels.map(model => {
              const efforts = model.supportedEfforts ?? [];
              return (
                <div key={model.id}>
                  <div className="provider-model-row-head">
                    <strong title={model.id}>{model.displayName || model.id}</strong>
                    {model.source && <span className="provider-model-source">{model.source}</span>}
                  </div>
                  {(model.displayName && model.displayName !== model.id || efforts.length > 0) && (
                    <span className="provider-model-meta">
                      {model.displayName && model.displayName !== model.id ? model.id : ''}
                      {model.displayName && model.displayName !== model.id && efforts.length > 0 ? ' · ' : ''}
                      {efforts.length > 0 ? `思考：${efforts.join(' / ')}` : ''}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </details>
      ) : null}
      {state.check?.state === 'unavailable' && state.check.stale && (
        <p className="provider-check" role="status">模型列表是上次读取的结果；本次刷新失败，请稍后重试。</p>
      )}

      <div className="provider-meta">
        <h2>{provider === 'claude' ? 'Agent SDK 安装信息' : '安装与连接信息'}</h2>
        <dl>
          <div>
            <dt>安装来源</dt>
            <dd>{detectionUnknown ? checking ? '正在检测…' : '暂时无法确认'
              : provider === 'claude' ? (!state.entry ? '正在检测…' : state.entry.depState === 'installed' ? 'Vonvon 管理' : '未安装')
                : acp ? acpSourceLabel
                  : (!source ? '正在检测…' : codexSourceLabel)}</dd>
          </div>
          {(provider === 'codex' || acp) && <>
            <div><dt>当前版本</dt><dd>{currentVersion ?? (state.tool?.installation === 'missing' ? '未安装' : '暂时无法确认')}</dd></div>
            {provider === 'codex' && <div><dt>最新版本</dt><dd>{latestVersion ?? (!source ? '正在检测…' : '暂时无法查询')}</dd></div>}
            <div><dt>安装位置</dt><dd><code>{resolvedExecutable ?? (state.tool?.installation === 'missing' ? '未检测到' : '暂时无法确认')}</code></dd></div>
          </>}
          {state.tool?.configPath && (
            <div><dt>原生配置</dt><dd><code>{state.tool.configPath}</code></dd></div>
          )}
          <div><dt>模型来源</dt><dd>{state.tool?.authentication === 'notRequired' ? '现有 API 配置' : 'Provider 原生配置'}</dd></div>
          <div><dt>执行权限</dt><dd>{formatPermissionModes(state.tool?.supportedModes)}</dd></div>
        </dl>
        <div className="provider-management-actions">
          <Button size="sm" disabled={disabled || installing} onClick={() => void checkVersion()}>{acp ? '重新检测' : '检查版本'}</Button>
          {installed && (provider === 'claude' || managedCodex) && <Button size="sm" disabled={disabled || installing || connecting} onClick={() => void state.installProvider(true)}>{provider === 'claude' ? '更新 SDK' : `更新 ${name}`}</Button>}
          {!acp && (provider === 'codex' ? source?.source !== 'explicit' && source?.canUninstall : state.entry?.canUninstall) && (
            <Button size="sm" disabled={disabled || installing || connecting} onClick={() => setUninstallOpen(true)}>
              {provider === 'claude' ? '卸载 SDK' : '卸载托管副本'}
            </Button>
          )}
        </div>
        {managementNotice && <p className="provider-check" role="status">{onDeviceText(where, managementNotice)}</p>}
        {provider === 'codex' && externalCodex && <p className="provider-check">{onDeviceText(where, codexSource?.updateInstructions || '请通过原安装方式更新 Codex，完成后点击「检查版本」和「刷新模型」。')}</p>}
        {managedCodex && installed && <p className="provider-check">正在执行的任务不会中断；完成后，下一轮对话会使用更新的 Codex。</p>}
        {provider === 'claude' && <p className="provider-check">更新或重装 SDK 后，请到「应用与启动」重启后台服务，以加载新版本。</p>}
      </div>

      {provider === 'codex' && (
        <details className="provider-cli provider-codex-advanced" open={candidates.length > 1 || undefined}>
          <summary>高级设置</summary>
          <CodexPathSettings/>
        </details>
      )}

      {acp && (
        <details className="provider-cli provider-path-advanced" open={!installed || candidates.length > 1 || undefined}>
          <summary>可执行文件路径</summary>
          <ProviderPathSettings
            backendId={providerBackends[provider]}
            detectedCandidates={candidates}
            onSaved={() => void state.verify()}
          />
        </details>
      )}

      {provider === 'claude' && <details className="provider-cli">
        <summary>Claude Code · {cliLabel}</summary>
        <p>在 Claude Code 里配置好账号或自定义 API，Vonvon 用{whereName(where)}上已有的配置。</p>
        <dl>
          <div><dt>安装来源</dt><dd>{!source ? '正在检测…' : source.installation === 'managed' ? 'Vonvon 管理' : source?.installation === 'external' ? existing : '未检测到'}</dd></div>
          {source?.version && <div><dt>当前版本</dt><dd>{source.version}</dd></div>}
          {source?.executable && <div><dt>安装位置</dt><dd>{source.executable}</dd></div>}
          {source?.latestVersion && <div><dt>最新版本</dt><dd>{source.latestVersion}</dd></div>}
        </dl>
        <div className="provider-management-actions">
          <Button size="sm" disabled={disabled || installing || !source} onClick={() => void manageCli(source?.installation === 'missing' ? 'install' : 'update')}>
            {source?.installation === 'missing' ? '安装 Claude Code' : '更新 Claude Code'}
          </Button>
          <Button size="sm" disabled={disabled || source?.installation === 'missing'} onClick={() => void manageCli('authStatus')}>检查配置</Button>
          {source?.canUninstall && <Button size="sm" disabled={disabled || installing} onClick={() => setCliUninstall(true)}>卸载 Claude Code 托管副本</Button>}
        </div>
      </details>}

      <ConfirmDialog open={cliUninstall} title="卸载 Claude Code 托管副本" description="保留 Claude Agent SDK、账号与群设置。" confirmLabel="卸载" tone="danger" pending={state.working} onCancel={() => setCliUninstall(false)} onConfirm={() => void manageCli('uninstall')}/>
      <ConfirmDialog open={uninstallOpen} title={`卸载 ${componentName}${provider === 'codex' ? ' 托管副本' : ''}`} description={`保留账号与群设置。${where.isRemote ? `${here}上的` : '本机'}其他安装不受影响。`} confirmLabel="卸载" tone="danger" pending={state.working} onCancel={() => setUninstallOpen(false)} onConfirm={() => void uninstall()}/>
    </>}
  </div>;
}
