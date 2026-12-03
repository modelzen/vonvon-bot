import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { log } from '../../core/logger';
import { errorKindFromText } from '../error-kind';
import type {
  AgentEvent,
  AgentInput,
  AgentRun,
  AgentThread,
  CompactResult,
  ReasoningEffort,
  ToolKind,
  TurnOptions,
} from '../types';
import type { AcpClient } from './client';
import { extractAcpModels, publicAcpError, sanitizeAcpError } from './models';
import type { AcpConfigOption, AcpPromptResult, AcpProviderSpec, AcpSessionUpdateParams, AcpSetConfigOptionResult } from './types';

function mapAcpToolKind(kind: unknown): ToolKind {
  switch (kind) {
    case 'execute':
      return 'command';
    case 'read':
    case 'edit':
    case 'delete':
    case 'move':
      return 'file';
    case 'search':
    case 'fetch':
      return 'search';
    default:
      return 'tool';
  }
}

function imageMimeType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    default: return 'image/png';
  }
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  if (Array.isArray(content)) {
    return content.map(extractTextContent).filter(Boolean).join('\n');
  }
  if (typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (obj.content) return extractTextContent(obj.content);
    if (typeof obj.path === 'string' && typeof obj.newText === 'string') {
      return `修改文件：${obj.path}`;
    }
  }
  return '';
}

async function buildPromptBlocks(
  input: AgentInput,
  supportsImage: boolean,
  prefixText?: string,
): Promise<Array<Record<string, unknown>>> {
  const blocks: Array<Record<string, unknown>> = [];
  const textParts: string[] = [];
  if (prefixText?.trim()) textParts.push(prefixText.trim());
  if (input.text?.trim()) textParts.push(input.text);
  const imageFallbacks: string[] = [];
  for (const imagePath of input.images ?? []) {
    if (supportsImage) {
      try {
        const bytes = await readFile(imagePath);
        blocks.push({
          type: 'image',
          mimeType: imageMimeType(imagePath),
          data: bytes.toString('base64'),
        });
        continue;
      } catch { /* fall through to path hint */ }
    }
    imageFallbacks.push(`[图片路径: ${imagePath}]`);
  }
  if (imageFallbacks.length) textParts.push(imageFallbacks.join('\n'));
  const combined = textParts.join('\n\n').trim();
  if (combined) blocks.unshift({ type: 'text', text: combined });
  if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
  return blocks;
}

class AsyncEventQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length) {
      this.waiters.shift()!({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return {
      [Symbol.asyncIterator]() { return this; },
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise(resolve => this.waiters.push(resolve));
      },
      return: async () => {
        this.close();
        return { value: undefined as never, done: true };
      },
    };
  }
}

export interface AcpThreadOptions {
  spec: AcpProviderSpec;
  client: AcpClient;
  sessionId: string;
  configOptionIds: { model?: string; thoughtLevel?: string; mode?: string };
  supportedEfforts?: ReasoningEffort[];
  currentModel?: string;
  currentEffort?: ReasoningEffort;
  pendingInstructions?: string;
  onConfigOptionsObserved?: (options: AcpConfigOption[], allowInitialDefault?: boolean) => void;
  onCloseCleanup?: () => Promise<void>;
}

export class AcpThread implements AgentThread {
  readonly sessionId: string;
  readonly supportsSteer = false;

  private readonly spec: AcpProviderSpec;
  private readonly client: AcpClient;
  private configOptionIds: { model?: string; thoughtLevel?: string; mode?: string };
  private supportedEfforts: ReasoningEffort[] | undefined;
  private currentModel: string | undefined;
  private currentEffort: ReasoningEffort | undefined;
  private pendingInstructions: string | undefined;
  private readonly onConfigOptionsObserved?: (options: AcpConfigOption[], allowInitialDefault?: boolean) => void;
  private readonly onCloseCleanup?: () => Promise<void>;
  private closed = false;
  private closing: Promise<void> | undefined;

  constructor(opts: AcpThreadOptions) {
    this.spec = opts.spec;
    this.client = opts.client;
    this.sessionId = opts.sessionId;
    this.configOptionIds = { ...opts.configOptionIds };
    this.supportedEfforts = opts.supportedEfforts ? [...opts.supportedEfforts] : undefined;
    this.currentModel = opts.currentModel;
    this.currentEffort = opts.currentEffort;
    this.pendingInstructions = opts.pendingInstructions;
    this.onConfigOptionsObserved = opts.onConfigOptionsObserved;
    this.onCloseCleanup = opts.onCloseCleanup;
  }

  isAlive(): boolean {
    return !this.closed && !this.client.exited;
  }

  async injectContext(text: string): Promise<void> {
    if (!text.trim()) return;
    this.pendingInstructions = this.pendingInstructions
      ? `${this.pendingInstructions}\n\n${text.trim()}`
      : text.trim();
  }

  runStreamed(input: AgentInput, turn?: TurnOptions): AgentRun {
    const queue = new AsyncEventQueue<AgentEvent>();
    const turnId = `acp-${randomUUID().slice(0, 8)}`;
    let lastAct = Date.now();
    let msgItemCounter = 0;
    let currentTextItemId: string | undefined;
    let currentThoughtItemId: string | undefined;
    const seenTools = new Set<string>();

    const touch = () => { lastAct = Date.now(); };

    const handleUpdate = (params: AcpSessionUpdateParams) => {
      if (params.sessionId && params.sessionId !== this.sessionId) return;
      const update = params.update;
      if (!update || typeof update !== 'object') return;
      touch();
      const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

      switch (kind) {
        case 'agent_message_chunk': {
          currentThoughtItemId = undefined;
          const delta = extractTextContent(update.content);
          if (!delta) break;
          currentTextItemId ??= `${turnId}-msg-${++msgItemCounter}`;
          queue.push({ type: 'text_delta', itemId: currentTextItemId, delta });
          break;
        }
        case 'agent_thought_chunk': {
          currentTextItemId = undefined;
          const delta = extractTextContent(update.content);
          if (!delta) break;
          currentThoughtItemId ??= `${turnId}-thought-${++msgItemCounter}`;
          queue.push({ type: 'thinking_delta', itemId: currentThoughtItemId, delta });
          break;
        }
        case 'tool_call': {
          currentTextItemId = undefined;
          currentThoughtItemId = undefined;
          const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : `${turnId}-tool-${++msgItemCounter}`;
          seenTools.add(toolId);
          const title = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : '工具调用';
          const detail = update.rawInput ? (typeof update.rawInput === 'string' ? update.rawInput : JSON.stringify(update.rawInput)).slice(0, 300) : undefined;
          queue.push({
            type: 'tool_use',
            itemId: toolId,
            title,
            ...(detail ? { detail } : {}),
            kind: mapAcpToolKind(update.kind),
          });
          break;
        }
        case 'tool_call_update': {
          const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : `${turnId}-tool-${++msgItemCounter}`;
          const status = typeof update.status === 'string' ? update.status : '';
          if (!seenTools.has(toolId)) {
            seenTools.add(toolId);
            const title = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : '工具调用';
            queue.push({ type: 'tool_use', itemId: toolId, title, kind: mapAcpToolKind(update.kind) });
          }
          if (status === 'completed' || status === 'failed' || status === 'error') {
            const output = extractTextContent(update.content) || extractTextContent(update.rawOutput);
            queue.push({
              type: 'tool_result',
              itemId: toolId,
              ...(output ? { output } : {}),
              exitCode: status === 'completed' ? 0 : 1,
            });
          }
          break;
        }
        case 'usage_update': {
          const used = typeof update.used === 'number' ? update.used : undefined;
          const size = typeof update.size === 'number' ? update.size : null;
          if (used !== undefined) {
            queue.push({ type: 'context_usage', usedTokens: used, contextWindow: size });
          }
          break;
        }
        case 'config_option_update': {
          const configOptions = Array.isArray(update.configOptions) ? update.configOptions as AcpConfigOption[] : undefined;
          if (configOptions?.length) {
            this.applyObservedConfigOptions(configOptions);
          }
          break;
        }
        default:
          break;
      }
    };

    const unsubscribe = this.client.onSessionUpdate(handleUpdate);
    const unsubExit = this.client.onExit(err => {
      const diag = sanitizeAcpError(err, this.client.recentStderr());
      log.fail('agent', err ?? new Error(diag), { backend: this.spec.id, phase: 'acp-thread-exit', diagnostic: diag });
      queue.push({ type: 'error', message: publicAcpError(this.spec, err, this.client.recentStderr(), 'session'), willRetry: false, kind: errorKindFromText(diag) });
      queue.close();
    });

    void (async () => {
      try {
        queue.push({ type: 'system', threadId: this.sessionId });
        queue.push({ type: 'turn_started', turnId });
        await this.applyTurnOverrides(turn);

        const prefix = this.pendingInstructions;
        this.pendingInstructions = undefined;
        const prompt = await buildPromptBlocks(
          input,
          Boolean(this.client.agentCapabilities.promptCapabilities?.image),
          prefix,
        );
        const result = await this.client.request<AcpPromptResult>('session/prompt', {
          sessionId: this.sessionId,
          prompt,
        });
        if (result?.usage) {
          queue.push({
            type: 'usage',
            ...(typeof result.usage.inputTokens === 'number' ? { inputTokens: result.usage.inputTokens } : {}),
            ...(typeof result.usage.outputTokens === 'number' ? { outputTokens: result.usage.outputTokens } : {}),
          });
        }
        queue.push({ type: 'done', turnId });
      } catch (error) {
        const diag = sanitizeAcpError(error, this.client.recentStderr());
        log.fail('agent', error, { backend: this.spec.id, phase: 'acp-thread-turn', diagnostic: diag });
        queue.push({
          type: 'error',
          message: publicAcpError(this.spec, error, this.client.recentStderr(), 'session'),
          willRetry: false,
          kind: errorKindFromText(diag),
        });
      } finally {
        unsubscribe();
        unsubExit();
        queue.close();
      }
    })();

    return {
      events: queue,
      turnId: () => turnId,
      lastActivity: () => lastAct,
    };
  }

  private applyObservedConfigOptions(configOptions: AcpConfigOption[], allowInitialDefault = false): void {
    const extracted = extractAcpModels({ configOptions }, this.spec.vendor);
    this.configOptionIds = {
      ...(extracted.configOptionIds.model ?? this.configOptionIds.model ? { model: extracted.configOptionIds.model ?? this.configOptionIds.model } : {}),
      ...(extracted.configOptionIds.thoughtLevel ? { thoughtLevel: extracted.configOptionIds.thoughtLevel } : {}),
      ...(extracted.configOptionIds.mode ?? this.configOptionIds.mode ? { mode: extracted.configOptionIds.mode ?? this.configOptionIds.mode } : {}),
    };
    this.supportedEfforts = extracted.supportedEfforts;
    this.currentEffort = extracted.currentThoughtLevel;
    this.onConfigOptionsObserved?.(configOptions, allowInitialDefault);
  }

  private async applyTurnOverrides(turn?: TurnOptions): Promise<void> {
    if (!turn) return;
    if (turn.model && turn.model !== this.currentModel) {
      await this.setModel(turn.model);
      this.currentModel = turn.model;
    }
    const effortSupported = !this.supportedEfforts || this.supportedEfforts.includes(turn.effort ?? '');
    if (turn.effort && turn.effort !== this.currentEffort && this.configOptionIds.thoughtLevel && effortSupported) {
      try {
        const reply = await this.client.request<AcpSetConfigOptionResult | undefined>('session/set_config_option', {
          sessionId: this.sessionId,
          configId: this.configOptionIds.thoughtLevel,
          value: turn.effort,
        }, 10_000);
        this.currentEffort = turn.effort;
        if (reply?.configOptions?.length) {
          this.applyObservedConfigOptions(reply.configOptions, false);
          this.currentEffort = turn.effort;
        }
      } catch (err) {
        log.warn('agent', 'acp-set-effort-failed', { backend: this.spec.id, effort: turn.effort, error: sanitizeAcpError(err) });
      }
    }
  }

  private async setModel(model: string): Promise<void> {
    if (this.configOptionIds.model) {
      const reply = await this.client.request<AcpSetConfigOptionResult | undefined>('session/set_config_option', {
        sessionId: this.sessionId,
        configId: this.configOptionIds.model,
        value: model,
      }, 10_000);
      if (reply?.configOptions?.length) {
        this.applyObservedConfigOptions(reply.configOptions, true);
      }
      return;
    }
    await this.client.request('session/set_model', {
      sessionId: this.sessionId,
      modelId: model,
    }, 10_000);
  }

  runGoal(_objective: string, _turn?: TurnOptions): AgentRun {
    throw new Error(`${this.spec.displayName} 暂不支持 /goal 自主多轮模式`);
  }

  async clearGoal(): Promise<void> {
    // no-op: ACP backend does not support goal mode
  }

  async steer(_input: AgentInput, _expectedTurnId: string): Promise<void> {
    throw new Error(`${this.spec.displayName} 暂不支持运行中引导（steer）`);
  }

  async abort(_turnId: string): Promise<void> {
    if (this.closed || this.client.exited) return;
    this.client.notify('session/cancel', { sessionId: this.sessionId });
  }

  async compact(): Promise<CompactResult> {
    throw new Error(`${this.spec.displayName} 暂不支持 /compact 手动压缩`);
  }

  close(): Promise<void> {
    this.closed = true;
    this.closing ??= this.closeInternal();
    return this.closing;
  }

  private async closeInternal(): Promise<void> {
    try {
      if (!this.client.exited && this.client.agentCapabilities.sessionCapabilities?.close) {
        await this.client.request('session/close', { sessionId: this.sessionId }, 3_000).catch(() => undefined);
      }
      await this.client.close();
    } finally {
      await this.onCloseCleanup?.().catch(() => undefined);
    }
  }
}
