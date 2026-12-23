import { describe, expect, it } from "vitest";
import { InMemoryConversationRepository } from "../src/adapters/in-memory/conversation-repository.js";
import { HandleInboundMessageUseCase, MultiBotRoutingUseCase, type AgentGatewayPort } from "../src/application/index.js";
import type { InboundMessage } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const guildMessage: InboundMessage = {
  id: "message",
  authorId: "user",
  location: { kind: "guild", channelId: "channel", guildId: "guild" },
  roleIds: ["member"],
  content: "Hi",
  createdAt: 4,
  mentionsBot: true,
  fromBot: false,
};

function setup(replyMode?: "inline" | "thread") {
  const chat = new FakeChatPlatform();
  const conversations = new InMemoryConversationRepository();
  const dispatched: Parameters<AgentGatewayPort["dispatch"]>[0][] = [];
  let nextId = 0;
  const useCase = new HandleInboundMessageUseCase(
    chat,
    { dispatch: async (request) => { dispatched.push(request); } },
    conversations,
    { now: () => 10 },
    {
      allowlist: { dmUserIds: ["user"], guilds: { guild: { channelIds: ["channel"], roleIds: ["member"] } } },
      historyLimit: 2,
      ...(replyMode ? { bots: { "channel-bot": { replyMode } } } : {}),
    },
    new MultiBotRoutingUseCase(
      { channels: { channel: "channel-bot" }, roles: { member: "role-bot" }, defaultBotId: "default" },
      ["channel-bot", "role-bot", "default"],
    ),
    () => `test-conversation-${++nextId}`,
  );
  return { chat, conversations, dispatched, useCase };
}

describe("HandleInboundMessageUseCase", () => {
  it.each([
    { fromBot: true },
    { mentionsBot: false },
    { roleIds: [] },
    { location: { kind: "guild", channelId: "other", guildId: "guild" } as const },
    { location: { kind: "dm", channelId: "dm", userId: "other" } as const },
  ])("ignores disallowed messages without invoking ports: %j", async (changes) => {
    const { chat, dispatched, useCase } = setup();
    expect(await useCase.execute({ ...guildMessage, ...changes })).toBe("ignored");
    expect(chat.calls).toEqual([]);
    expect(dispatched).toEqual([]);
  });

  it("keeps a channel conversation and references each mention even with a legacy thread mapping", async () => {
    const { chat, conversations, dispatched, useCase } = setup();
    const legacy = {
      key: JSON.stringify(["channel", "user", "channel-bot"]),
      conversationId: "legacy", userId: "user", botId: "channel-bot",
      target: { kind: "guild", guildId: "guild", channelId: "legacy-thread", parentChannelId: "channel" } as const,
    };
    await conversations.getOrCreate(legacy.key, async () => legacy);
    await Promise.all([
      useCase.execute(guildMessage),
      useCase.execute({ ...guildMessage, id: "another" }),
    ]);

    expect(chat.calls.some(({ action }) => action === "thread")).toBe(false);
    const key = JSON.stringify(["channel", "user", "channel-bot", "inline"]);
    expect(dispatched.map(({ conversation, replyToMessageId }) => ({
      key: conversation.key, target: conversation.target, replyToMessageId,
    }))).toEqual(["message", "another"].map((replyToMessageId) => ({
      key, target: guildMessage.location, replyToMessageId,
    })));
    expect(dispatched[0].conversation.conversationId).toBe(dispatched[1].conversation.conversationId);
    expect(await conversations.find(key)).toEqual(dispatched[0].conversation);
    expect(await conversations.find(legacy.key)).toEqual(legacy);
  });

  it("uses the existing thread as its destination and conversation scope in thread mode", async () => {
    const { chat, dispatched, useCase } = setup("thread");
    const location = { kind: "guild", channelId: "existing", guildId: "guild", parentChannelId: "channel" } as const;
    expect(await useCase.execute({ ...guildMessage, location })).toBe("dispatched");
    expect(chat.calls.some(({ action }) => action === "thread")).toBe(false);
    expect(dispatched[0].conversation).toMatchObject({
      key: JSON.stringify(["existing", "user", "channel-bot"]),
      target: location,
    });
    expect(dispatched[0].replyToMessageId).toBeUndefined();
  });

  it("types before fetching context and creates one thread across concurrent mentions in thread mode", async () => {
    const { chat, dispatched, useCase } = setup("thread");
    const previous = { id: "previous", authorId: "user", content: "History", createdAt: 3 };
    chat.history = [previous, guildMessage];
    await Promise.all([
      useCase.execute(guildMessage),
      useCase.execute({ ...guildMessage, id: "another" }),
    ]);

    expect(chat.calls[0]).toEqual({ action: "typing", channelId: "channel" });
    expect(chat.calls.filter(({ action }) => action === "thread")).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      conversation: { botId: "channel-bot", target: { channelId: "thread" } },
      history: [previous],
      receivedAt: 10,
    });
    expect(dispatched[0].conversation).toBe(dispatched[1].conversation);
  });

  it("applies allowlists before honoring an explicit bot choice", async () => {
    const { chat, dispatched, useCase } = setup();
    expect(await useCase.execute({ ...guildMessage, roleIds: [] }, "role-bot")).toBe("ignored");
    expect(await useCase.execute(guildMessage, "unknown")).toBe("ignored");
    expect(chat.calls).toEqual([]);

    expect(await useCase.execute(guildMessage, "role-bot")).toBe("dispatched");
    expect(dispatched[0].conversation.botId).toBe("role-bot");
  });

  it("reuses the rotated mapping from its thread and omits history from before the reset", async () => {
    const { chat, conversations, dispatched, useCase } = setup("thread");
    await useCase.execute(guildMessage);
    const original = dispatched[0].conversation;
    await conversations.rotate(original.key, "rotated-id", 10);

    const earlier = { id: "old", authorId: "user", content: "old history", createdAt: 9 };
    const later = { id: "recent", authorId: "user", content: "recent history", createdAt: 11 };
    chat.history = [earlier, later];
    await useCase.execute({ ...guildMessage, id: "follow-up", location: original.target, createdAt: 12 });

    expect(dispatched[1]).toMatchObject({
      conversation: { ...original, conversationId: "rotated-id", historySince: 10 },
      history: [later],
    });
    expect(chat.calls.filter(({ action }) => action === "thread")).toHaveLength(1);
  });

  it("reuses the persisted DM conversation and sends only safe attachment metadata without a mention", async () => {
    const { chat, conversations, dispatched, useCase } = setup();
    const location = { kind: "dm", channelId: "dm", userId: "user" } as const;
    const id = "100000000000000012";
    const file = {
      id, filename: "../note.txt", sizeBytes: 2,
      url: `https://cdn.discordapp.com/attachments/100000000000000011/${id}/note.txt?hm=synthetic`,
    };
    const bad = { ...file, url: "https://example.invalid/file" };
    await useCase.execute({ ...guildMessage, location, mentionsBot: false, attachments: [bad, file] });
    await useCase.execute({ ...guildMessage, id: "next", location, mentionsBot: false });
    const first = dispatched[0].conversation;
    expect(await conversations.find(first.key)).toEqual(first);
    expect(dispatched[1].conversation.conversationId).toBe(first.conversationId);
    expect(dispatched[0].message.attachments).toEqual([{ ...file, filename: "note.txt" }]);
    expect(chat.calls).toEqual([]);
  });

  it("dispatches allowed DMs through the default route without collecting context", async () => {
    const { chat, dispatched, useCase } = setup();
    const location = { kind: "dm", channelId: "dm", userId: "user" } as const;
    expect(await useCase.execute({ ...guildMessage, location, mentionsBot: false })).toBe("dispatched");
    expect(chat.calls).toEqual([]);
    expect(dispatched[0]).toMatchObject({ conversation: { target: location, botId: "default" }, history: [] });
  });
});
