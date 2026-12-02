import {useCallback, useEffect, useRef, useState} from 'react';
import type {BackendEntry, CollaborationReply, Command, CommandResult, DesktopSnapshot, EnvironmentOperation, EnvironmentReply, EnvironmentRequest, EnvironmentToolState, ToolInstallOperation} from '@vonvon/protocol';
import {useClient} from '../client-context';
import {isAcpTool, providerAuthenticated, providerBackends, providerInstalled, providerSignature, type SetupProvider} from './provider-state';

type Models = Extract<CollaborationReply, {kind: 'providerModels'}>;
type Install = Extract<EnvironmentReply, {kind: 'backendInstallStatus'}>['operation'];
type Check = {
  state: 'checking' | 'ready' | 'unavailable';
  provider: SetupProvider;
  signature: string;
  models?: Models['models'];
  message?: string;
  note?: string;
  stale?: boolean;
};
const errorText = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试。';

/** Owns one Provider's setup & verification state. Native configuration is read, never fabricated. */
export function useProviderSetup(provider: SetupProvider, snapshot: DesktopSnapshot, ready: boolean, run: (command: Command) => Promise<CommandResult>) {
  const client = useClient();
  const backend = providerBackends[provider];
  const acp = isAcpTool(provider);
  const [tools, setTools] = useState<EnvironmentToolState[]>([]);
  const [entry, setEntry] = useState<BackendEntry>();
  const [check, setCheck] = useState<Check>();
  const lastModels = useRef<Models['models'] | undefined>(undefined);
  const [install, setInstall] = useState<Install>(null);
  const [toolInstall, setToolInstall] = useState<ToolInstallOperation | null>(null);
  const [login, setLogin] = useState<EnvironmentOperation | null>(null);
  const [working, setWorking] = useState(false);
  const [pendingToolInstall, setPendingToolInstall] = useState(false);
  const [issue, setIssue] = useState('');
  const mounted = useRef(true);
  const modelRefreshPending = useRef(false);
  const sequence = useRef(0);
  const infoSequence = useRef(0);
  const statusSequence = useRef(0);
  const providerNow = useRef(provider); providerNow.current = provider;
  const pendingRequests = useRef(0);
  const observedLoginId = useRef<string | undefined>(undefined);
  const observedToolInstallId = useRef<string | undefined>(undefined);
  const tool = snapshot.tools.find(item => item.tool === provider);
  const signature = providerSignature(tool);
  const accept = useCallback((reply: EnvironmentReply) => {
    if (!mounted.current) return;
    if (reply.kind === 'refused') throw new Error(reply.message);
    if (reply.kind === 'tools') setTools(reply.tools);
    if (reply.kind === 'backends') setEntry(reply.entries.find(item => item.id === backend));
    if (reply.kind === 'backendInstallStatus') setInstall(reply.operation);
    if (reply.kind === 'toolInstall') {
      if (reply.operation?.kind === 'running' && reply.operation.tool === provider) observedToolInstallId.current = reply.operation.id;
      setToolInstall(reply.operation);
    }
    if (reply.kind === 'operation') {
      if (reply.operation?.kind === 'running' && reply.operation.purpose.kind === 'login' && reply.operation.purpose.tool === provider) observedLoginId.current = reply.operation.id;
      setLogin(reply.operation);
    }
  }, [backend, provider]);
  const readReplies = useCallback(async (requests: EnvironmentRequest[], seq: {current: number}) => {
    const mine = ++seq.current;
    await Promise.all(requests.map(async request => {
      try {
        const reply = await client.environment(request);
        if (mounted.current && providerNow.current === provider && mine === seq.current) accept(reply);
      } catch {
        if (mounted.current && providerNow.current === provider && mine === seq.current) setIssue('状态读取未完成，请重新检测。');
      }
    }));
  }, [client, provider, accept]);
  const pollStatus = useCallback(() => {
    if (acp) return Promise.resolve();
    return readReplies([
      {type: 'backendInstallStatus', id: backend}, {type: 'toolInstallStatus'}, {type: 'loginStatus'},
    ], statusSequence);
  }, [acp, backend, readReplies]);
  const read = useCallback(() => Promise.all([
    readReplies(acp ? [{type: 'backendCatalog'}] : [{type: 'scan'}, {type: 'backendCatalog'}], infoSequence),
    pollStatus(),
  ]).then(() => undefined), [acp, readReplies, pollStatus]);
  const verify = useCallback(async (refresh = false) => {
    const mine = ++sequence.current;
    if (refresh) modelRefreshPending.current = true;
    const currentRequest = () => mounted.current && providerNow.current === provider && mine === sequence.current;
    const previous = lastModels.current;
    setCheck({state: 'checking', provider, signature: '', models: previous, stale: Boolean(previous?.length)});
    setIssue('');
    try {
      if (provider === 'claude' || acp) {
        const catalog = await client.environment({type: 'backendCatalog'});
        if (!currentRequest()) return;
        accept(catalog);
        if (catalog.kind === 'backends' && catalog.entries.some(item => item.id === backend && item.depState === 'installed')) {
          const loginReply = await client.environment({type: 'backendLogin', id: backend, refresh});
          if (!currentRequest()) return;
          accept(loginReply);
        }
      }
      if (refresh) await run({type: 'refresh', tools: true});
      if (!currentRequest()) return;
      const current = (await client.snapshot()).tools.find(item => item.tool === provider);
      if (!currentRequest()) return;
      const currentSignature = providerSignature(current);
      if (!acp && (provider === 'claude' || current?.installation === 'installed')) {
        await readReplies([{type: 'scan'}], infoSequence);
        if (!currentRequest()) return;
      }
      if (!providerInstalled(current)) {
        if (currentRequest()) {
          setCheck({
            state: 'unavailable',
            provider,
            signature: currentSignature,
            models: previous,
            stale: Boolean(previous?.length),
            message: !current || current.installation === 'unknown'
              ? current?.message || '暂时无法确认安装状态，请重新检测。'
              : current.installHint || current.message,
          });
        }
        return;
      }
      if (!acp && !providerAuthenticated(current)) {
        if (currentRequest()) {
          setCheck({
            state: 'unavailable',
            provider,
            signature: currentSignature,
            models: previous,
            stale: Boolean(previous?.length),
            message: current?.authentication === 'unknown' ? current.message : current?.authHint,
          });
        }
        return;
      }
      const models = await client.collaboration({action: 'providerModels', backend, ...(modelRefreshPending.current ? {refresh: true} : {})});
      if (!currentRequest()) return;
      modelRefreshPending.current = false;
      if (models.kind !== 'providerModels') throw new Error('模型读取未完成，请重试。');
      if (models.state === 'ready' && models.models.length > 0) {
        lastModels.current = models.models;
        setCheck({state: 'ready', provider, signature: currentSignature, models: models.models, ...(models.note ? {note: models.note} : {})});
      } else {
        setCheck({
          state: 'unavailable',
          provider,
          signature: currentSignature,
          models: previous,
          stale: Boolean(previous?.length),
          message: models.message || '模型读取失败，请检查配置并重试。',
          ...(models.note ? {note: models.note} : {}),
        });
      }
    } catch (error) {
      if (currentRequest()) setCheck({state: 'unavailable', provider, signature: '', models: previous, stale: Boolean(previous?.length), message: errorText(error)});
    }
  }, [client, provider, acp, backend, accept, run, readReplies]);
  const latest = useRef({read, pollStatus, verify}); latest.current = {read, pollStatus, verify};
  useEffect(() => {mounted.current = true; return () => {mounted.current = false; sequence.current++; infoSequence.current++; statusSequence.current++;};}, []);
  useEffect(() => {
    sequence.current++; infoSequence.current++; statusSequence.current++;
    observedLoginId.current = undefined; observedToolInstallId.current = undefined;
    lastModels.current = undefined;
    setCheck(undefined); setInstall(null); setToolInstall(null); setLogin(null); setEntry(undefined); setTools([]); setIssue(''); setPendingToolInstall(false);
    if (ready) {void latest.current.read(); void latest.current.verify();}
  }, [ready, provider]);
  const lastSignature = useRef(signature);
  useEffect(() => {
    if (lastSignature.current === signature) return;
    lastSignature.current = signature;
    if (ready) void latest.current.verify();
  }, [signature, ready]);

  async function request(next: EnvironmentRequest) {
    const requestedProvider = provider;
    pendingRequests.current++; setWorking(true); setIssue('');
    try {
      const reply = await client.environment(next);
      if (mounted.current && providerNow.current === requestedProvider) {
        if (reply.kind === 'backendInstallStatus' || reply.kind === 'toolInstall' || reply.kind === 'operation') statusSequence.current++;
        accept(reply);
      }
      return reply;
    } catch (error) {
      if (mounted.current && providerNow.current === requestedProvider) setIssue(errorText(error));
      return undefined;
    } finally {
      pendingRequests.current--;
      if (mounted.current) setWorking(pendingRequests.current > 0);
    }
  }
  async function installTool(toolName: 'codex' | 'claude', update = false) {
    setPendingToolInstall(true);
    try { return await request({type: update ? 'update' : 'install', tool: toolName}); }
    finally {if (mounted.current && providerNow.current === provider) setPendingToolInstall(false);}
  }
  async function installProvider(update = false) {
    if (acp || !tool || tool.installation === 'unknown') {await verify(true); return;}
    if (provider === 'codex') {
      const source = tools.find(item => item.tool === 'codex');
      if (source?.installation === 'external' || source?.source === 'explicit') {await verify(true); return;}
    }
    sequence.current++; setCheck(undefined);
    const reply = await (provider === 'codex' ? installTool('codex', update) : request({type: 'backendInstall', id: backend, update}));
    if (!mounted.current || providerNow.current !== provider) return;
    if (reply?.kind === 'backendInstall' || reply?.kind === 'applied') {
      void read();
      if (provider === 'codex' && !observedToolInstallId.current) void verify();
    }
  }
  const activeInstall = provider === 'claude' && install?.state === 'running' ? install : undefined;
  const relevantToolInstall = toolInstall?.kind === 'running' && toolInstall.tool === provider ? toolInstall : undefined;
  const activeLogin = login?.kind === 'running' && login.purpose.kind === 'login' && login.purpose.tool === provider ? login : undefined;
  const polling = Boolean(activeInstall || pendingToolInstall || relevantToolInstall || activeLogin);
  useEffect(() => {
    if (!ready || !polling) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await latest.current.pollStatus();
      if (live) timer = setTimeout(() => void poll(), 1200);
    }
    timer = setTimeout(() => void poll(), 1200);
    return () => {live = false; clearTimeout(timer);};
  }, [ready, polling]);
  const terminal = `${provider === 'claude' ? `${install?.operationId}:${install?.state}` : ''}|${toolInstall && toolInstall.id === observedToolInstallId.current ? `${toolInstall.id}:${toolInstall.kind}` : ''}|${login && login.id === observedLoginId.current ? `${login.id}:${login.kind}` : ''}`;
  const priorTerminal = useRef(terminal);
  useEffect(() => {
    if (priorTerminal.current === terminal) return;
    priorTerminal.current = terminal;
    if (provider === 'claude' && install && install.state !== 'running' || toolInstall && toolInstall.id === observedToolInstallId.current && toolInstall.kind !== 'running' || login && login.id === observedLoginId.current && login.kind !== 'running') {
      void latest.current.read();
      void latest.current.verify();
    }
  }, [terminal]);
  const installError = install?.replay.filter(item => item.type === 'error').at(-1);
  const operationMessage = provider === 'claude' && install?.state === 'failed' ? installError?.message ?? '安装未完成，请重试。'
    : toolInstall?.id === observedToolInstallId.current && toolInstall?.kind === 'failed' ? toolInstall.message
    : login?.id === observedLoginId.current && (login?.kind === 'failed' || login?.kind === 'timedOut') ? login.message : undefined;
  const authReady = providerAuthenticated(tool) || (acp && check?.state === 'ready' && Boolean(check.models?.length));
  const canContinue = ready && !working && !activeInstall && !relevantToolInstall && !activeLogin && providerInstalled(tool) && authReady && check?.state === 'ready' && check.provider === provider && Boolean(check.models?.length);
  return {
    tool, tools, entry, check,
    issue: issue || operationMessage || (tool?.installation === 'unknown' || providerInstalled(tool) && tool?.authentication === 'unknown' && !acp ? tool?.message : undefined),
    working, activeInstall, relevantToolInstall, activeLogin, canContinue,
    verify: () => verify(true), read, installProvider,
    cancelInstall: () => activeInstall ? request({type: 'cancelBackendInstall', operationId: activeInstall.operationId}) : relevantToolInstall ? request({type: 'cancelInstall', operationId: relevantToolInstall.id}) : undefined,
    cancelLogin: () => activeLogin ? request({type: 'cancelLogin', operationId: activeLogin.id}) : undefined,
    installTool, request,
  };
}
