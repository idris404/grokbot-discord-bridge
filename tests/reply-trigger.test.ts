import { expect, it, vi } from "vitest";
import example from "../bots.config.example.json";
import { parseBotsConfig } from "../src/adapters/config/bridge-config.js";
import { InMemoryConversationRepository } from "../src/adapters/in-memory/conversation-repository.js";
import { RoutineWebhookGateway } from "../src/adapters/webhook/routine-webhook-gateway.js";
import { HandleInboundMessageUseCase, MultiBotRoutingUseCase } from "../src/application/index.js";
import type { InboundMessage } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const guildId = "100000000000000001";
const channelId = "100000000000000002";
const role = "100000000000000003";
const location = { kind: "guild", guildId, channelId } as const;
const now = 2_000_000;
const reply: InboundMessage = {
  location, id: "reply", referenceId: "prev", authorId: "user", content: "Why?", createdAt: now,
  roleIds: [role], mentionsBot: false, fromBot: false,
};
const original = { id: "prev", authorName: "Bridge", authorId: "self", isBot: true, excerpt: "Hi" };
const enabled = { replyToBotTrigger: true };

function setup(conversation?: unknown) {
  const config = parseBotsConfig({
    ...example, conversation, routing: { channels: {}, roles: {}, defaultBotId: "primary" },
    allowlist: { guilds: { [guildId]: { channelIds: [channelId], roleIds: [role] } }, dmUserIds: [] },
  });
  const chat = new FakeChatPlatform();
  chat.references.set("prev", { message: original, fromSelf: true, createdAt: now - 60_000 });
  const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const clock = { now: () => now };
  const webhook = { ...config.bots.primary.webhook, auth: { type: "none" as const } };
  const inbound = new HandleInboundMessageUseCase(
    chat, new RoutineWebhookGateway({ primary: { webhook } }, {}, clock, send), new InMemoryConversationRepository(),
    clock, config, new MultiBotRoutingUseCase(config.routing, ["primary"]), () => "session",
    { execute: async () => "pairing-sent" },
  );
  return { chat, send, inbound, config };
}

it("defaults to explicit guild mentions and a 30-minute window", async () => {
  const { config, inbound, send, chat } = setup();
  expect(config.conversation).toMatchObject({ replyToBotTrigger: false, replyWindowMinutes: 30 });
  expect(await inbound.execute(reply)).toBe("ignored");
  expect(send).not.toHaveBeenCalled();
  expect(chat.calls).toEqual([]);
});

it.each([{ replyToBotTrigger: "false" }, { replyWindowMinutes: 0 }, { replyWindowMinutes: 1441 }, { replyChannelIds: ["*"] }])(
  "rejects invalid reply policy %j", (policy) => expect(() => setup(policy)).toThrow("(conversation)"),
);

it("dispatches one recent direct reply with the correct outgoing and quoted message IDs", async () => {
  const { inbound, send } = setup(enabled);
  expect(await inbound.execute(reply)).toBe("dispatched");
  expect(send).toHaveBeenCalledTimes(1);
  const payload = JSON.parse(String(send.mock.calls[0][1]?.body));
  expect(payload.message.referencedMessage).toEqual(original);
  expect(payload.conversation.target.replyToMessageId).toBe("reply");
});

it("applies the channel restriction to thread parents and never blocks explicit mentions", async () => {
  const thread = { ...reply, location: { ...location, channelId: "thread", parentChannelId: channelId } };
  expect(await setup({ ...enabled, replyChannelIds: [channelId] }).inbound.execute(thread)).toBe("dispatched");
  const { inbound, chat, send } = setup({ ...enabled, replyChannelIds: [] });
  expect(await inbound.execute(thread)).toBe("ignored");
  expect(chat.calls).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  expect(await inbound.execute({ ...thread, mentionsBot: true })).toBe("dispatched");
});

it.each([
  { referenceId: undefined }, { fromBot: true }, { roleIds: [] },
  { location: { ...location, channelId: "denied" } }, { location: { ...location, guildId: "denied" } },
  { location: { kind: "dm", channelId: "dm", userId: "user" } as const },
])("blocks plain, bot and unauthorized messages before reference lookup or webhook delivery %j", async (changes) => {
  const { inbound, chat, send } = setup(enabled);
  const input = { ...reply, ...changes };
  expect(await inbound.execute(input)).toBe(input.location.kind === "dm" ? "pairing-sent" : "ignored");
  expect(send).not.toHaveBeenCalled();
  expect(chat.calls).toEqual([]);
});

it("ignores deleted references, other people and other bots", async () => {
  const { chat, send, inbound } = setup(enabled);
  chat.references.clear();
  expect(await inbound.execute(reply)).toBe("ignored");
  for (const isBot of [true, false]) {
    const message = { ...original, authorId: "other", isBot };
    chat.references.set("prev", { message, fromSelf: false, createdAt: now });
    expect(await inbound.execute(reply)).toBe("ignored");
  }
  expect(send).not.toHaveBeenCalled();
});

it("excludes the exact age limit and future timestamps", async () => {
  const { chat, send, inbound } = setup({ ...enabled, replyWindowMinutes: 1 });
  expect(await inbound.execute(reply)).toBe("ignored");
  chat.references.set("prev", { message: original, fromSelf: true, createdAt: now + 1 });
  expect(await inbound.execute(reply)).toBe("ignored");
  expect(send).not.toHaveBeenCalled();
});
