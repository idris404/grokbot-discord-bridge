import { describe, expect, it, vi } from "vitest";
import { InMemoryConversationRepository } from "../src/adapters/in-memory/conversation-repository.js";
import {
  AddReactionUseCase, AuthorizeOutboundTarget, FetchHistoryUseCase, ManageOwnMessageUseCase, OutboundAccessDeniedError,
  SendFileUseCase, SendProactiveMessageUseCase, SendReplyUseCase, TriggerTypingUseCase,
} from "../src/application/index.js";
import { maxOutboundFileBytes } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

function setup() {
  const chat = new FakeChatPlatform();
  const conversations = new InMemoryConversationRepository();
  chat.locations.set("channel", { kind: "guild", channelId: "channel", guildId: "guild" });
  chat.locations.set("other", { kind: "guild", channelId: "other", guildId: "guild" });
  chat.locations.set("dm", { kind: "dm", channelId: "dm", userId: "user" });
  chat.dmChannels.set("user", { kind: "dm", channelId: "dm", userId: "user" });
  const authorize = new AuthorizeOutboundTarget(chat, conversations, {
    dmUserIds: ["user"],
    guilds: { guild: { channelIds: ["channel"], roleIds: ["member"] } },
  });
  return { chat, conversations, authorize };
}

const operations = [
  ["edit", (chat: FakeChatPlatform, auth: AuthorizeOutboundTarget, channelId: string) =>
    new ManageOwnMessageUseCase(chat, auth).edit({ channelId, messageId: "m", content: "fixed" }),
  { action: "edit", value: { messageId: "m", content: "fixed" } }],
  ["delete", (chat: FakeChatPlatform, auth: AuthorizeOutboundTarget, channelId: string) =>
    new ManageOwnMessageUseCase(chat, auth).delete({ channelId, messageId: "m" }),
  { action: "delete", value: { messageId: "m" } }],
  ["reply", (chat: FakeChatPlatform, auth: AuthorizeOutboundTarget, channelId: string) =>
    new SendReplyUseCase(chat, auth).execute({ channelId, messageId: "m", content: "reply" }),
  { action: "send", value: { content: "reply", replyToMessageId: "m" } }],
  ["send", (chat: FakeChatPlatform, auth: AuthorizeOutboundTarget, channelId: string) =>
    new SendProactiveMessageUseCase(chat, auth).execute({ channelId, content: "proactive" }),
  { action: "send", value: { content: "proactive", replyToMessageId: undefined } }],
  ["history", (chat: FakeChatPlatform, auth: AuthorizeOutboundTarget, channelId: string) =>
    new FetchHistoryUseCase(chat, auth).execute({ channelId, limit: 3 }), { action: "history", value: 3 }],
  ["typing", (chat: FakeChatPlatform, auth: AuthorizeOutboundTarget, channelId: string) =>
    new TriggerTypingUseCase(chat, auth).execute({ channelId }), { action: "typing" }],
  ["reaction", (chat: FakeChatPlatform, auth: AuthorizeOutboundTarget, channelId: string) =>
    new AddReactionUseCase(chat, auth).execute({ channelId, messageId: "m", emoji: "👍" }),
  { action: "react", value: { messageId: "m", emoji: "👍" } }],
] as const;

describe("outbound use cases", () => {
  it.each(operations)("%s operates only on authorized Discord targets", async (_name, execute, effect) => {
    const { chat, authorize } = setup();
    chat.history = [{ id: "m", authorId: "user", createdAt: 0, content: "hello" }];
    const result = await execute(chat, authorize, "dm");
    expect(chat.calls.at(-1)).toEqual({ ...effect, channelId: "dm" });
    if (effect.action === "history") expect(result).toEqual(chat.history);

    for (const denied of ["other", "unknown", "channel"]) {
      await expect(execute(chat, authorize, denied)).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    }
    expect(chat.calls.filter(({ action }) => action !== "resolve")).toHaveLength(1);
  });

  it("uses a bound conversation and current Discord roles for role-restricted channels", async () => {
    const { chat, conversations, authorize } = setup();
    const target = { kind: "guild", channelId: "channel", guildId: "guild" } as const;
    await conversations.getOrCreate("known", async () => ({ key: "known", conversationId: "test-conversation-id", botId: "bot", userId: "user", target }));
    const typing = new TriggerTypingUseCase(chat, authorize);

    chat.memberRoles.set(JSON.stringify(["guild", "user"]), ["member"]);
    await expect(typing.execute({ channelId: "channel", conversationKey: "unknown" })).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    await expect(typing.execute({ channelId: "dm", conversationKey: "known" })).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    await typing.execute({ channelId: "channel", conversationKey: "known" });

    chat.memberRoles.clear();
    await expect(typing.execute({ channelId: "channel", conversationKey: "known" })).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    expect(chat.calls.filter(({ action }) => action === "typing")).toHaveLength(1);
  });

  it("validates reply references and history bounds before querying Discord", async () => {
    const { chat, authorize } = setup();
    await expect(new SendReplyUseCase(chat, authorize).execute({ channelId: "dm", content: "hello" })).rejects.toThrow("reference");
    await expect(new FetchHistoryUseCase(chat, authorize).execute({ channelId: "dm", limit: 101 })).rejects.toThrow(RangeError);
    expect(chat.calls).toEqual([]);
  });
});

describe("proactive DM delivery and file uploads", () => {
  it("checks the recipient before opening a DM and refuses a mismatched Discord recipient", async () => {
    const { chat, authorize } = setup();
    const send = new SendProactiveMessageUseCase(chat, authorize);
    await expect(send.execute({ userId: "blocked", content: "should not send" })).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    expect(chat.calls).toEqual([]);
    await send.execute({ userId: "user", content: "reminder" });
    expect(chat.calls).toMatchObject([
      { action: "open-dm", channelId: "user" },
      { action: "send", channelId: "dm", value: { content: "reminder" } },
    ]);
    chat.dmChannels.set("user", { kind: "dm", userId: "other", channelId: "other-dm" });
    await expect(send.execute({ userId: "user", content: "blocked" })).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    expect(chat.calls.filter(({ action }) => action === "send")).toHaveLength(1);
  });

  it("validates an existing conversation against the recipient before opening the DM", async () => {
    const { chat, authorize, conversations } = setup();
    await conversations.getOrCreate("dm-key", async () => ({
      key: "dm-key", conversationId: "id", botId: "bot", userId: "user",
      target: { kind: "dm", channelId: "dm", userId: "user" },
    }));
    const send = new SendProactiveMessageUseCase(chat, authorize);
    await expect(send.execute({ userId: "user", content: "blocked", conversationKey: "unknown" }))
      .rejects.toBeInstanceOf(OutboundAccessDeniedError);
    expect(chat.calls).toEqual([]);
    await send.execute({ userId: "user", content: "ok", conversationKey: "dm-key" });
    expect(chat.calls.at(-1)?.action).toBe("send");
  });

  it("uploads a sanitized file by channel or recipient, using the same allowlist", async () => {
    const { chat, authorize } = setup();
    const send = new SendFileUseCase(chat, authorize);
    const bytes = new Uint8Array([0, 255]);
    await send.execute({ channelId: "dm", file: { filename: "../sample.bin", bytes }, content: "caption" });
    await send.execute({ userId: "user", file: { filename: "../sample.bin", bytes } });
    await expect(send.execute({ channelId: "other", file: { filename: "sample.bin", bytes } })).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    await expect(send.execute({ userId: "blocked", file: { filename: "sample.bin", bytes } })).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    expect(chat.calls.filter(({ action }) => action === "file")).toEqual([
      { action: "file", channelId: "dm", value: { file: { filename: "sample.bin", bytes }, content: "caption" } },
      { action: "file", channelId: "dm", value: { file: { filename: "sample.bin", bytes }, content: undefined } },
    ]);
  });

  it("rejects empty or oversized uploads and oversized captions before resolving Discord", async () => {
    const { chat, authorize } = setup();
    const send = new SendFileUseCase(chat, authorize);
    for (const size of [0, maxOutboundFileBytes + 1]) {
      await expect(send.execute({ userId: "user", file: { filename: "sample.bin", bytes: new Uint8Array(size) } })).rejects.toThrow(RangeError);
    }
    await expect(send.execute({
      userId: "user", file: { filename: "sample.bin", bytes: new Uint8Array([1]) }, content: "x".repeat(2_001),
    })).rejects.toThrow(RangeError);
    expect(chat.calls).toEqual([]);
  });
});

describe("multi-message replies", () => {
  it.each([undefined, 25])("delays only between bubbles and records completion once (delay %s)", async (delay) => {
    vi.useFakeTimers();
    try {
      const { chat, authorize } = setup();
      const markExchangeReplied = vi.fn();
      const reply = new SendReplyUseCase(chat, authorize, {
        repository: { markExchangeReplied, recordExchange: () => [] }, clock: { now: Date.now },
      }, undefined, delay);
      const content = ["one", "two", "three", "four", "five"];
      const delivery = reply.execute({ channelId: "dm", messageId: "origin", content });
      const sent = () => chat.calls.filter(({ action }) => action === "send");
      await vi.advanceTimersByTimeAsync((delay ?? 600) * 4 - 1);
      expect(sent()).toHaveLength(4);
      expect(markExchangeReplied).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await delivery;
      expect(sent().map(({ value }) => value)).toEqual(content.map((text, i) => ({
        content: text, replyToMessageId: i === 0 ? "origin" : undefined,
      })));
      expect(markExchangeReplied).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("denies mismatched conversations and channels and rechecks roles for later messages", async () => {
    const { chat, authorize, conversations } = setup();
    const target = { kind: "guild", channelId: "channel", guildId: "guild" } as const;
    await conversations.getOrCreate("key", async () => ({
      key: "key", conversationId: "session", botId: "bot", userId: "user", target,
    }));
    const reply = new SendReplyUseCase(chat, authorize, undefined, undefined, 0);
    const input = { channelId: "channel", messageId: "origin", content: ["first", "second"] };
    for (const request of [input, { ...input, channelId: "other" }, { ...input, channelId: "dm", conversationKey: "key" }]) {
      await expect(reply.execute(request)).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    }
    expect(chat.calls.some(({ action }) => action === "send")).toBe(false);
    vi.spyOn(chat, "getMemberRoleIds").mockResolvedValueOnce(["member"]).mockResolvedValueOnce([]);
    await expect(reply.execute({ ...input, conversationKey: "key" })).rejects.toBeInstanceOf(OutboundAccessDeniedError);
    expect(chat.calls.filter(({ action }) => action === "send")).toEqual([
      { action: "send", channelId: "channel", value: { content: "first", replyToMessageId: "origin" } },
    ]);
  });

  it("stops after partial delivery without recording completion or replaying earlier messages", async () => {
    const { chat, authorize } = setup();
    const repository = { markExchangeReplied: vi.fn(), recordExchange: () => [] };
    const reply = new SendReplyUseCase(chat, authorize, { repository, clock: { now: Date.now } }, undefined, 0);
    const send = vi.spyOn(chat, "sendMessage").mockResolvedValueOnce().mockRejectedValueOnce(new Error("offline"));
    await expect(reply.execute({ channelId: "dm", messageId: "m", content: ["a", "b", "c"] })).rejects.toThrow("offline");
    expect(send).toHaveBeenCalledTimes(2);
    expect(repository.markExchangeReplied).not.toHaveBeenCalled();
  });

  it("rejects a list item that would split into multiple chunks before sending any messages", async () => {
    const { chat, authorize } = setup();
    const content = ["first", "```\n" + "x".repeat(1996)];
    await expect(new SendReplyUseCase(chat, authorize).execute({ channelId: "dm", messageId: "m", content }))
      .rejects.toThrow("one Discord message");
    expect(chat.calls).toEqual([]);
  });
});

it("rechecks current roles for each edit and delete even with a valid conversation key", async () => {
  const { chat, authorize, conversations } = setup();
  const target = { kind: "guild", channelId: "channel", guildId: "guild" } as const;
  await conversations.getOrCreate("key", async () => ({
    key: "key", conversationId: "session", botId: "bot", userId: "user", target,
  }));
  const manage = new ManageOwnMessageUseCase(chat, authorize);
  const input = { channelId: "channel", messageId: "m", conversationKey: "key" };
  chat.memberRoles.set(JSON.stringify(["guild", "user"]), ["member"]);
  await manage.edit({ ...input, content: "fixed" });
  chat.memberRoles.clear();
  await expect(manage.edit({ ...input, content: "again" })).rejects.toBeInstanceOf(OutboundAccessDeniedError);
  await expect(manage.delete(input)).rejects.toBeInstanceOf(OutboundAccessDeniedError);
  expect(chat.calls.filter(({ action }) => action === "edit" || action === "delete")).toHaveLength(1);
});
