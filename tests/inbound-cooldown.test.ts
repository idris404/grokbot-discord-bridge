import { afterEach, describe, expect, it, vi } from "vitest";
import example from "../bots.config.example.json";
import { parseBotsConfig } from "../src/adapters/config/bridge-config.js";
import { SqliteRepository } from "../src/adapters/sqlite/sqlite-repository.js";
import { RoutineWebhookGateway } from "../src/adapters/webhook/routine-webhook-gateway.js";
import {
  ConversationFeedback,
  DispatchRoutineUseCase,
  HandleInboundMessageUseCase,
  MultiBotRoutingUseCase,
} from "../src/application/index.js";
import { SlidingWindowRateLimit, type InboundMessage } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const userId = "100000000000000001";
const guildId = "100000000000000002";
const channelId = "100000000000000003";
const dmChannelId = "100000000000000004";
const guildLocation = { kind: "guild", guildId, channelId } as const;
const dmLocation = { kind: "dm", channelId: dmChannelId, userId } as const;

let repository: SqliteRepository | undefined;
let feedback: ConversationFeedback | undefined;

afterEach(() => {
  feedback?.close();
  feedback = undefined;
  repository?.close();
  repository = undefined;
});

function setup() {
  let now = 0;
  const clock = { now: () => now };
  const config = parseBotsConfig({
    ...example,
    userCooldownMs: 3_000,
    conversation: { autoReactions: true },
    bots: {
      primary: {
        ...example.bots.primary,
        webhook: { ...example.bots.primary.webhook, auth: { type: "none" } },
      },
    },
  });
  repository = SqliteRepository.open(":memory:");
  const chat = new FakeChatPlatform();
  feedback = new ConversationFeedback(chat, config.conversation);
  const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const log = vi.fn<(message: string) => void>();
  const webhook = new RoutineWebhookGateway(config.bots, {}, clock, send);
  const gateway = new DispatchRoutineUseCase(
    webhook,
    clock,
    new SlidingWindowRateLimit(config.userCooldownMs),
    new Map([["primary", config.bots.primary.routineId ?? "primary"]]),
    { bots: new Map(), log },
    { repository, limit: config.recapLimit },
    feedback,
  );
  const inbound = new HandleInboundMessageUseCase(
    chat,
    gateway,
    repository,
    clock,
    config,
    new MultiBotRoutingUseCase(config.routing, ["primary"]),
    () => "session-1",
  );
  const payloads = () => send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  return {
    inbound,
    chat,
    send,
    log,
    payloads,
    setNow: (value: number) => { now = value; },
  };
}

function guildMention(id: string, content: string, createdAt: number): InboundMessage {
  return {
    id,
    authorId: userId,
    authorName: "Alex",
    location: guildLocation,
    roleIds: [],
    content,
    createdAt,
    mentionsBot: true,
    fromBot: false,
  };
}

function allowedDm(id: string, content: string, createdAt: number): InboundMessage {
  return {
    id,
    authorId: userId,
    authorName: "Alex",
    location: dmLocation,
    roleIds: [],
    content,
    createdAt,
    mentionsBot: false,
    fromBot: false,
  };
}

describe("per-user cooldown without burst coalescing (3000 ms default)", () => {
  it("silently drops quick follow-up guild mentions within 3 s, returning 'rate-limited' without webhook delivery or logging", async () => {
    const { inbound, chat, send, log, payloads, setNow } = setup();

    setNow(0);
    expect(await inbound.execute(guildMention("m1", "<@bot> First part", 0))).toBe("dispatched");

    // Quick follow-ups within the 3000 ms per-user cooldown return "rate-limited"
    // without throwing, logging, reacting, recording recap, or hitting the webhook.
    setNow(500);
    expect(await inbound.execute(guildMention("m2", "<@bot> Second part", 500))).toBe("rate-limited");
    setNow(2_999);
    expect(await inbound.execute(guildMention("m3", "<@bot> Third part", 2_999))).toBe("rate-limited");

    expect(send).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    expect(chat.calls.filter(({ action }) => action === "send")).toEqual([]);
    expect(chat.calls.filter(({ action }) => action === "react")).toEqual([
      { action: "react", channelId, value: { messageId: "m1", emoji: "👀" } },
    ]);

    // At exactly 3000 ms after the last accepted run, a new message dispatches separately;
    // the dropped follow-ups never appear in the webhook payload or conversation recap.
    setNow(3_000);
    expect(await inbound.execute(guildMention("m4", "<@bot> After cooldown", 3_000))).toBe("dispatched");

    expect(send).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalled();
    expect(payloads().map((body) => ({
      id: body.message.id,
      content: body.message.content,
      recapIds: (body.recap ?? []).map((entry: { messageId: string }) => entry.messageId),
    }))).toEqual([
      { id: "m1", content: "<@bot> First part", recapIds: [] },
      { id: "m4", content: "<@bot> After cooldown", recapIds: ["m1"] },
    ]);
  });

  it("silently drops quick follow-up allowed DMs within 3 s, returning 'rate-limited' without webhook delivery or logging", async () => {
    const { inbound, chat, send, log, payloads, setNow } = setup();

    setNow(0);
    expect(await inbound.execute(allowedDm("dm1", "First DM", 0))).toBe("dispatched");
    const callsAfterFirst = chat.calls.length;

    setNow(800);
    expect(await inbound.execute(allowedDm("dm2", "Second DM", 800))).toBe("rate-limited");
    setNow(2_999);
    expect(await inbound.execute(allowedDm("dm3", "Third DM", 2_999))).toBe("rate-limited");

    expect(send).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    expect(chat.calls).toHaveLength(callsAfterFirst);
    expect(chat.calls.filter(({ action }) => action === "send")).toEqual([]);
    expect(chat.calls.filter(({ action }) => action === "react")).toEqual([
      { action: "react", channelId: dmChannelId, value: { messageId: "dm1", emoji: "👀" } },
    ]);

    setNow(3_000);
    expect(await inbound.execute(allowedDm("dm4", "After cooldown", 3_000))).toBe("dispatched");

    expect(send).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalled();
    expect(payloads().map((body) => ({
      id: body.message.id,
      content: body.message.content,
      recapIds: (body.recap ?? []).map((entry: { messageId: string }) => entry.messageId),
    }))).toEqual([
      { id: "dm1", content: "First DM", recapIds: [] },
      { id: "dm4", content: "After cooldown", recapIds: ["dm1"] },
    ]);
  });
});
