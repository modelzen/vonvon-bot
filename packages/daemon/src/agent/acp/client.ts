import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { bridgeVersion } from '../../core/version';
import { log } from '../../core/logger';
import { mergeProcessEnv } from '../../platform/spawn';
import { binChildEnv } from '../../platform/tool-path';
import { JsonRpcPeer, type JsonRpcAnswer } from '../../provider/transport/jsonrpc';
import { OwnedProviderProcess } from '../owned-process';
import { UnsentRequestError } from '../types';
import type {
  AcpAgentCapabilities,
  AcpAgentInfo,
  AcpAuthMethod,
  AcpInitializeResult,
  AcpPermissionOutcome,
  AcpPermissionRequestParams,
  AcpSessionUpdateParams,
} from './types';

const EOF_GRACE_MS = 500;
const DEFAULT_INIT_TIMEOUT_MS = 20_000;
const STDERR_RING_LIMIT = 12;

export interface AcpClientOptions {
  bin: string;
  args: readonly string[];
  cwd: string;
  providerName: string;
  env?: Record<string, string>;
  quietOutput?: boolean;
  initializeTimeoutMs?: number;
  /** Decide how to answer incoming `session/request_permission` requests from the ACP agent. */
  onPermissionRequest?: (params: AcpPermissionRequestParams) => AcpPermissionOutcome | Promise<AcpPermissionOutcome>;
}

/** Pick the safest `allow_once` option for full-access runs; never pick `allow_always` so global user config stays untouched. */
export function allowOncePermissionOutcome(params: AcpPermissionRequestParams): AcpPermissionOutcome {
  const options = params.options ?? [];
  const allowOnce = options.find(opt => opt.kind === 'allow_once');
  if (allowOnce) return { outcome: 'selected', optionId: allowOnce.optionId };
  const allowAny = options.find(opt => typeof opt.kind === 'string' && opt.kind.startsWith('allow'));
  if (allowAny) return { outcome: 'selected', optionId: allowAny.optionId };
  return { outcome: 'cancelled' };
}

/** Reject every permission request (used by Judge and title helper processes to guarantee zero tool execution). */
export function denyAllPermissionOutcome(params: AcpPermissionRequestParams): AcpPermissionOutcome {
  const options = params.options ?? [];
  const rejectOnce = options.find(opt => opt.kind === 'reject_once');
  if (rejectOnce) return { outcome: 'selected', optionId: rejectOnce.optionId };
  const rejectAny = options.find(opt => typeof opt.kind === 'string' && opt.kind.startsWith('reject'));
  if (rejectAny) return { outcome: 'selected', optionId: rejectAny.optionId };
  return { outcome: 'cancelled' };
}

export class AcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private owned: OwnedProviderProcess | undefined;
  private peer: JsonRpcPeer | undefined;
  private closed = false;
  private hasExited = false;
  private closing: Promise<void> | undefined;
  private readonly stderrLines: string[] = [];
  private readonly updateListeners = new Set<(params: AcpSessionUpdateParams) => void>();
  private readonly exitListeners = new Set<(reason: Error) => void>();

  agentInfo: AcpAgentInfo | undefined;
  agentCapabilities: AcpAgentCapabilities = {};
  authMethods: AcpAuthMethod[] = [];
  protocolVersion = 1;

  constructor(private readonly opts: AcpClientOptions) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get exited(): boolean {
    return this.hasExited || this.closed;
  }

  recentStderr(): string {
    return this.stderrLines.join('\n').trim();
  }

  onSessionUpdate(listener: (params: AcpSessionUpdateParams) => void): () => void {
    this.updateListeners.add(listener);
    return () => { this.updateListeners.delete(listener); };
  }

  onExit(listener: (reason: Error) => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  async connect(): Promise<AcpInitializeResult> {
    if (this.closed) throw new UnsentRequestError(`${this.opts.providerName} ACP client closed`);
    const env = binChildEnv(
      this.opts.bin,
      mergeProcessEnv(process.env, { ...this.opts.env, FEISHU_CODEX_BRIDGE: '1' }),
    );
    const owned = new OwnedProviderProcess(
      this.opts.bin,
      [...this.opts.args],
      { cwd: this.opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
      this.opts.providerName,
    );
    const child = owned.child as ChildProcessWithoutNullStreams;
    this.owned = owned;
    this.child = child;
    log.info('agent', 'acp-spawn', { provider: this.opts.providerName, pid: child.pid ?? null, cwd: this.opts.cwd });

    let inputCloseTimer: NodeJS.Timeout | undefined;
    const notifyExit = (err: Error) => {
      for (const listener of [...this.exitListeners]) {
        try { listener(err); } catch { /* listener error isolated */ }
      }
      this.exitListeners.clear();
    };

    const peer = new JsonRpcPeer(child.stdout, child.stdin, error => {
      if (this.closed) return;
      this.closed = true;
      inputCloseTimer = setTimeout(() => {
        peer.close(error);
        notifyExit(error);
        void this.close().catch(closeError => log.fail('agent', closeError, { phase: 'acp-input-close', provider: this.opts.providerName }));
      }, EOF_GRACE_MS);
    });
    this.peer = peer;

    peer.onNotification = (method, params) => {
      if (method === 'session/update' && params && typeof params === 'object') {
        const updateParams = params as AcpSessionUpdateParams;
        for (const listener of [...this.updateListeners]) {
          try { listener(updateParams); } catch { /* listener error isolated */ }
        }
      }
    };

    peer.onRequest = async (method, params): Promise<JsonRpcAnswer> => {
      if (method === 'session/request_permission') {
        const req = (params && typeof params === 'object' ? params : {}) as AcpPermissionRequestParams;
        if (this.closed) return { result: { outcome: { outcome: 'cancelled' } } };
        const outcome = this.opts.onPermissionRequest
          ? await this.opts.onPermissionRequest(req)
          : denyAllPermissionOutcome(req);
        return { result: { outcome } };
      }
      return { error: { code: -32601, message: `Unsupported client method: ${method}` } };
    };

    peer.onInvalidFrame = line => {
      if (!this.opts.quietOutput) log.warn('agent', 'acp-nonjson', { provider: this.opts.providerName, line: line.slice(0, 120) });
    };

    void peer.closed.then(() => {
      clearTimeout(inputCloseTimer);
      this.closed = true;
      this.hasExited = true;
    });

    child.stderr.on('data', (d: Buffer) => {
      for (const rawLine of d.toString('utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        this.stderrLines.push(line.slice(0, 240));
        if (this.stderrLines.length > STDERR_RING_LIMIT) this.stderrLines.shift();
        if (!this.opts.quietOutput) log.warn('agent', 'acp-stderr', { provider: this.opts.providerName, line: line.slice(0, 200) });
      }
    });

    child.on('exit', (code, signal) => {
      log.info('agent', 'acp-exit', { provider: this.opts.providerName, pid: child.pid ?? null, code, signal });
      this.hasExited = true;
      this.closed = true;
      const err = new Error(`${this.opts.providerName} ACP exited (code=${code} signal=${signal})`);
      peer.close(err);
      notifyExit(err);
    });

    child.on('error', err => {
      this.closed = true;
      peer.close(err);
      notifyExit(err);
      void this.close().catch(closeErr => log.fail('agent', closeErr, { phase: 'acp-process-error-close', provider: this.opts.providerName }));
    });

    const outputClosed = (err: Error) => {
      peer.close(err);
      notifyExit(err);
      if (!this.hasExited) {
        this.closing ??= this.closeChild(4000, true);
        void this.closing.catch(closeErr => log.fail('agent', closeErr));
      }
    };
    child.stdin.on('error', outputClosed);
    child.stdin.on('close', () => outputClosed(new Error(`${this.opts.providerName} ACP stdin closed`)));

    const init = await this.request<AcpInitializeResult>('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'vonvon-bot', version: bridgeVersion() },
      clientCapabilities: {},
    }, this.opts.initializeTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS);

    this.protocolVersion = init?.protocolVersion ?? 1;
    this.agentInfo = init?.agentInfo;
    this.agentCapabilities = init?.agentCapabilities ?? {};
    this.authMethods = init?.authMethods ?? [];
    return init ?? {};
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed || !this.peer) return Promise.reject(new UnsentRequestError(`${this.opts.providerName} ACP client closed`));
    return this.peer.request<T>(method, params, timeoutMs);
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.peer?.notify(method, params);
  }

  close(graceMs = 4000): Promise<void> {
    this.closing ??= this.closeChild(graceMs);
    return this.closing;
  }

  private async closeChild(graceMs: number, waitForNaturalExit = false): Promise<void> {
    this.closed = true;
    this.peer?.close(new Error(`${this.opts.providerName} ACP client closed`));
    this.updateListeners.clear();
    const owned = this.owned;
    if (!owned) return;
    if (waitForNaturalExit) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([owned.exited, new Promise<void>(resolve => {
          timer = setTimeout(resolve, EOF_GRACE_MS);
        })]);
      } finally { clearTimeout(timer); }
    }
    await owned.close(graceMs);
  }
}
