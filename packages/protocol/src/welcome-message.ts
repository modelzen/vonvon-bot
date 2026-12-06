import { z } from "zod";
import { isAcpBackendId, providerMetaByBackend, providerMetaByTool } from "./providers.js";

/** Official Vonvon Bot commands manual URL (created-group chat Tab & default welcome message). */
export const VONVON_COMMANDS_DOC_URL = "https://vonvon.bot/docs/commands/";

/** Maximum allowed length (in UTF-16 code units) for an optional group welcome message. */
export const WELCOME_MESSAGE_MAX_LENGTH = 2000;

/** Disallow ASCII control chars except newline (`\n`), carriage return (`\r`), and tab (`\t`). */
const WELCOME_CONTROL_CHAR = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;

/** Normalize CRLF/CR line endings and trim outer whitespace. */
export function normalizeWelcomeMessage(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").trim();
}

/** User-facing validation check matching {@link welcomeMessageSchema}. */
export function welcomeMessageProblem(raw: string): string | undefined {
  const normalized = normalizeWelcomeMessage(raw);
  if (!normalized) return "请输入入群消息，或切换为「不发送」。";
  if (normalized.length > WELCOME_MESSAGE_MAX_LENGTH) {
    return `入群消息不能超过 ${WELCOME_MESSAGE_MAX_LENGTH} 字。`;
  }
  if (WELCOME_CONTROL_CHAR.test(normalized)) {
    return "入群消息不能包含控制字符。";
  }
  return undefined;
}

/**
 * Optional one-shot rich-text (Markdown) message posted into a Feishu group right after
 * creating or binding it, delivered as a native Feishu `post` message (`tag: "md"`).
 */
export const welcomeMessageSchema = z
  .string()
  .refine((value) => normalizeWelcomeMessage(value).length > 0, "入群消息不能为空")
  .refine(
    (value) => normalizeWelcomeMessage(value).length <= WELCOME_MESSAGE_MAX_LENGTH,
    `入群消息不能超过 ${WELCOME_MESSAGE_MAX_LENGTH} 字`,
  )
  .refine((value) => !WELCOME_CONTROL_CHAR.test(value), "入群消息不能包含控制字符")
  .transform(normalizeWelcomeMessage);

export type WelcomeConversation = "threads" | "shared" | "smart";

export interface WelcomeCapabilities {
  goal?: boolean;
  compact?: boolean;
  resume?: boolean;
}

export interface DefaultWelcomeMessageInput {
  conversation: WelcomeConversation;
  /** Effective 免@ state for `threads` / `shared` (`smart` ignores it). Defaults to `conversation === "threads"`. */
  noMention?: boolean;
  /** Provider tool slug (`codex`, `claude`, `antigravity`, `dsh`) or backend ID (`codex-appserver`, ...). */
  provider?: string;
  /** Explicit capability overrides; defaults derive from `provider` (ACP omits `/goal` and `/compact`). */
  capabilities?: WelcomeCapabilities;
  /** Commands documentation URL; defaults to {@link VONVON_COMMANDS_DOC_URL}. */
  docUrl?: string;
}

function defaultCapabilitiesFor(provider?: string): Required<WelcomeCapabilities> {
  if (!provider) return { goal: true, compact: true, resume: true };
  const meta = providerMetaByTool(provider) ?? providerMetaByBackend(provider);
  const acp = meta ? meta.access === "acp" : isAcpBackendId(provider);
  return acp
    ? { goal: false, compact: false, resume: true }
    : { goal: true, compact: true, resume: true };
}

function providerDisplayName(provider?: string): string {
  if (!provider) return "Codex";
  const meta = providerMetaByTool(provider) ?? providerMetaByBackend(provider);
  return meta?.displayName ?? provider;
}

function talkInstruction(noMention: boolean, tail: string): string {
  return noMention
    ? `直接发消息（免@）→ ${tail}`
    : `**@我 + 内容** → ${tail}（本群默认需 @）`;
}

function numberedList(lines: string[]): string {
  return lines.map((line, index) => `${index + 1}. ${line}`).join("\n");
}

/**
 * Build the default Markdown welcome message prefilled in the group creation / binding dialog.
 * Mirrors the group's selected conversation mode, 免@ state, and Provider capabilities so the
 * user starts with an accurate guide and can freely edit or replace it.
 */
export function buildDefaultWelcomeMessage(input: DefaultWelcomeMessageInput): string {
  const { conversation } = input;
  const noMention = conversation === "smart" ? false : (input.noMention ?? conversation === "threads");
  const defaults = defaultCapabilitiesFor(input.provider);
  const showGoal = input.capabilities?.goal ?? defaults.goal;
  const showCompact = input.capabilities?.compact ?? defaults.compact;
  const showResume = input.capabilities?.resume ?? defaults.resume;
  const agentName = providerDisplayName(input.provider);
  const docUrl = input.docUrl ?? VONVON_COMMANDS_DOC_URL;

  const goalLine = "/goal 目标 → 自主多轮跑到完成（卡上 ⏹ 终止 / 🎯 结束目标）";
  const ctxLine = showCompact
    ? "/context · /compact → 看 / 压缩上下文"
    : "/context → 看上下文占比";

  const blocks: string[] = [
    `👋 **欢迎使用 Vonvon Bot** — 本群已绑定项目目录，在群里就能驱动本机 **${agentName}** 干活。`,
  ];

  if (conversation !== "threads") {
    const modeHeading =
      conversation === "smart"
        ? "💬 **智能开话题** — 不用 @ 我，我会读群消息，合适时接话。主区一条会话；聊到新的事，我自己开话题。"
        : "💬 **连续交谈** — 主区一条会话，上下文一直连着。";
    const lines = [
      ...(conversation === "smart"
        ? ["直接说话 → 我看情况接话或开话题", "**@我 + 内容** → 我马上看，该回就回"]
        : [talkInstruction(noMention, "交给我处理")]),
      ...(showGoal ? [goalLine] : []),
      "/model → 切换模型 / 推理强度",
      `/new（或 /clear）→ 开新会话（管理员，${showResume ? "旧的能 /resume 回来，" : ""}飞书消息保留）`,
      ...(showResume ? ["/resume → 切回历史会话（管理员）"] : []),
      "/help → 命令速查卡",
    ];
    blocks.push(modeHeading, numberedList(lines));
  } else {
    const mainLines = [
      "**@我 + 内容** → 开一个新话题并开始（一个话题一条会话）",
      ...(showGoal ? [goalLine] : []),
      ...(showResume ? ["/resume → 恢复历史会话"] : []),
    ];
    const topicLines = [
      talkInstruction(noMention, "继续当前会话"),
      "/model → 切换模型 / 推理强度",
      ctxLine,
      "/help → 任意场景查看当前可用命令",
    ];
    blocks.push("**👥 主群区**", numberedList(mainLines), "**🧵 话题内**", numberedList(topicLines));
  }

  if (docUrl) {
    blocks.push(`📖 完整命令手册：[查看完整使用手册](${docUrl})`);
  }

  return blocks.join("\n\n");
}
