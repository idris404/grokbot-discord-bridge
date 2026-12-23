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

function setup() {
  const chat = new FakeChatPlatform();
  const dispatched: Parameters<AgentGatewayPort["dispatch"]>[0][] = [];
  const useCase = new HandleInboundMessageUseCase(
    chat,
    { dispatch: async (request) => { dispatched.push(request); } },
    new InMemoryConversationRepository(),
    { now: () => 10 },
    {
      allowlist: { dmUserIds: ["user"], guilds: { guild: { channelIds: ["channel"], roleIds: ["member"] } } },
      historyLimit: 2,
    },
    new MultiBotRoutingUseCase(
      { channels: { channel: "channel-bot" }, roles: { member: "role-bot" }, defaultBotId: "default" },
      ["channel-bot", "role-bot", "default"],
    ),
  );
  return { chat, dispatched, useCase };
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

  it("types before fetching context and creates one thread across concurrent mentions", async () => {
    const { chat, dispatched, useCase } = setup();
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

  it("dispatches allowed DMs through the default route without collecting context", async () => {
    const { chat, dispatched, useCase } = setup();
    const location = { kind: "dm", channelId: "dm", userId: "user" } as const;
    expect(await useCase.execute({ ...guildMessage, location, mentionsBot: false })).toBe("dispatched");
    expect(chat.calls).toEqual([]);
    expect(dispatched[0]).toMatchObject({ conversation: { target: location, botId: "default" }, history: [] });
  });
});
