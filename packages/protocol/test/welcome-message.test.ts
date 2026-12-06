import { describe, expect, it } from "vitest";
import {
  buildDefaultWelcomeMessage,
  collaborationRequestSchema,
  commandSchema,
  normalizeWelcomeMessage,
  VONVON_COMMANDS_DOC_URL,
  WELCOME_MESSAGE_MAX_LENGTH,
  welcomeMessageProblem,
  welcomeMessageSchema,
} from "../src/index.js";

describe("welcomeMessageSchema and validation", () => {
  it("accepts non-empty Markdown with newlines and rejects blank, overlong, or control-char text", () => {
    expect(welcomeMessageSchema.safeParse("你好\n- 第一条\n1. 编号").success).toBe(true);
    expect(welcomeMessageSchema.parse("  保留换行\r\n\t缩进  ")).toBe("保留换行\n\t缩进");
    expect(welcomeMessageSchema.safeParse("").success).toBe(false);
    expect(welcomeMessageSchema.safeParse("   \n\t  ").success).toBe(false);
    expect(welcomeMessageSchema.safeParse("a".repeat(WELCOME_MESSAGE_MAX_LENGTH)).success).toBe(true);
    expect(welcomeMessageSchema.safeParse("a".repeat(WELCOME_MESSAGE_MAX_LENGTH + 1)).success).toBe(false);
    expect(welcomeMessageSchema.safeParse("hello\x00world").success).toBe(false);

    expect(normalizeWelcomeMessage("  a\r\nb\rc  ")).toBe("a\nb\nc");
    expect(welcomeMessageProblem("   ")).toContain("请输入入群消息");
    expect(welcomeMessageProblem("x".repeat(WELCOME_MESSAGE_MAX_LENGTH + 1))).toContain(`${WELCOME_MESSAGE_MAX_LENGTH}`);
    expect(welcomeMessageProblem("bad\x07text")).toContain("控制字符");
    expect(welcomeMessageProblem("欢迎加入本群！")).toBeUndefined();
  });

  it("allows optional welcomeMessage on createProject and bindGroup requests", () => {
    const createBase = {
      action: "createProject" as const,
      agentId: "cli_test",
      name: "海外项目群",
      folder: { kind: "default" as const },
      tool: "codex" as const,
      conversation: "threads" as const,
    };
    expect(collaborationRequestSchema.safeParse(createBase).success).toBe(true);
    expect(collaborationRequestSchema.safeParse({ ...createBase, welcomeMessage: "欢迎加入！" }).success).toBe(true);
    expect(collaborationRequestSchema.safeParse({ ...createBase, welcomeMessage: "   " }).success).toBe(false);

    const bindBase = {
      type: "bindGroup" as const,
      agentId: "cli_test",
      groupId: "oc_group1",
      projectName: "海外项目群",
      folder: { kind: "default" as const },
      tool: "claude" as const,
      conversation: "shared" as const,
    };
    expect(commandSchema.safeParse(bindBase).success).toBe(true);
    expect(commandSchema.safeParse({ ...bindBase, welcomeMessage: "- 直接 @ 我" }).success).toBe(true);
    expect(commandSchema.safeParse({ ...bindBase, welcomeMessage: "" }).success).toBe(false);
  });
});

describe("buildDefaultWelcomeMessage", () => {
  it("uses official docs link and respects conversation mode, noMention, and provider capabilities", () => {
    const threads = buildDefaultWelcomeMessage({ conversation: "threads", noMention: true, provider: "codex" });
    expect(threads).toContain("Codex");
    expect(threads).toContain("**👥 主群区**");
    expect(threads).toContain("免@");
    expect(threads).toContain("/goal");
    expect(threads).toContain("/compact");
    expect(threads).toContain("/resume");
    expect(threads).toContain(VONVON_COMMANDS_DOC_URL);

    const threadsMention = buildDefaultWelcomeMessage({ conversation: "threads", noMention: false, provider: "claude" });
    expect(threadsMention).toContain("Claude");
    expect(threadsMention).not.toContain("直接发消息（免@）");
    expect(threadsMention).toContain("本群默认需 @");

    const smart = buildDefaultWelcomeMessage({ conversation: "smart", noMention: true, provider: "codex" });
    expect(smart).toContain("智能开话题");
    expect(smart).toContain("我会读群消息，合适时接话。");
    expect(smart).not.toContain("免@");

    const acp = buildDefaultWelcomeMessage({ conversation: "threads", noMention: true, provider: "antigravity" });
    expect(acp).toContain("Antigravity");
    expect(acp).not.toContain("/goal");
    expect(acp).not.toContain("/compact");
    expect(acp).toContain("/resume");
    expect(acp).toContain("/context");
  });
});
