import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import example from "../bots.config.example.json";
import { parseBotsConfig } from "../src/adapters/config/bridge-config.js";
import { SqliteRepository } from "../src/adapters/sqlite/sqlite-repository.js";
import { RoutineWebhookGateway } from "../src/adapters/webhook/routine-webhook-gateway.js";
import {
  AskUseCase,
  ChallengeDmPairingUseCase,
  ConversationFeedback,
  DispatchRoutineUseCase,
  HandleInboundMessageUseCase,
  MultiBotRoutingUseCase,
  RotateConversationUseCase,
} from "../src/application/index.js";
import { DmPairingRateLimit, SlidingWindowRateLimit, type InboundMessage } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const allowedUser = "100000000000000001";
const otherUser = "100000000000000009";
const unauthorizedDmUser = "100000000000000099";
const guildId = "100000000000000002";
const allowedChannel = "100000000000000003";
const secondChannel = "100000000000000004";
const blockedChannel = "100000000000000005";
const allowedRole = "100000000000000006";
const dmChannel = "100000000000000007";
const unauthorizedDmChannel = "100000000000000008";

const guildLocation = { kind: "guild", guildId, channelId: allowedChannel } as const;
const secondGuildLocation = { kind: "guild", guildId, channelId: secondChannel } as const;
const blockedGuildLocation = { kind: "guild", guildId, channelId: blockedChannel } as const;
const dmLocation = { kind: "dm", channelId: dmChannel, userId: allowedUser } as const;
const unauthorizedDmLocation = { kind: "dm", channelId: unauthorizedDmChannel, userId: unauthorizedDmUser } as const;

let activeRepositories: SqliteRepository[] = [];
let activeFeedbacks: ConversationFeedback[] = [];
let activeInbounds: HandleInboundMessageUseCase[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});

afterEach(async () => {
  for (const inbound of activeInbounds) await inbound.close();
  activeInbounds = [];
  for (const feedback of activeFeedbacks) feedback.close();
  activeFeedbacks = [];
  for (const repository of activeRepositories) repository.close();
  activeRepositories = [];
  vi.useRealTimers();
});

interface SetupOptions {
  burstWindowMs?: number;
  userCooldownMs?: number;
  historyLimit?: number;
  recapLimit?: number;
  replyToBotTrigger?: boolean;
  replyWindowMinutes?: number;
  autoReactions?: boolean;
  replyMode?: "inline" | "thread";
  requireRole?: boolean;
  withFallback?: boolean;
}

function setup(options: SetupOptions = {}) {
  const primaryWebhook = {
    ...example.bots.primary.webhook,
    auth: { type: "bearer" as const, tokenEnv: "TEST_WEBHOOK_TOKEN" },
    maxRetries: 0,
  };
  const config = parseBotsConfig({
    allowlist: {
      dmUserIds: [allowedUser],
      guilds: {
        [guildId]: {
          channelIds: [allowedChannel, secondChannel],
          ...(options.requireRole ? { roleIds: [allowedRole] } : {}),
        },
      },
    },
    historyLimit: options.historyLimit ?? 10,
    recapLimit: options.recapLimit ?? 10,
    userCooldownMs: options.userCooldownMs ?? 3_000,
    conversation: {
      burstWindowMs: options.burstWindowMs ?? 1_500,
      replyToBotTrigger: options.replyToBotTrigger ?? false,
      replyWindowMinutes: options.replyWindowMinutes ?? 30,
      autoReactions: options.autoReactions ?? false,
    },
    routing: {
      channels: { [allowedChannel]: "primary", [secondChannel]: "secondary" },
      roles: {},
      defaultBotId: "primary",
    },
    bots: {
      primary: {
        replyMode: options.replyMode ?? "inline",
        routineId: "routine-primary",
        ...(options.withFallback ? { fallbackBotId: "backup" } : {}),
        webhook: primaryWebhook,
      },
      secondary: {
        replyMode: options.replyMode ?? "inline",
        routineId: "routine-secondary",
        webhook: { ...primaryWebhook, url: "https://example.invalid/secondary" },
      },
      ...(options.withFallback ? {
        backup: {
          routineId: "routine-backup",
          webhook: { ...primaryWebhook, url: "https://example.invalid/backup" },
        },
      } : {}),
    },
  });

  const repository = SqliteRepository.open(":memory:");
  activeRepositories.push(repository);
  const chat = new FakeChatPlatform();
  const clock = { now: Date.now };
  const feedback = new ConversationFeedback(chat, config.conversation);
  activeFeedbacks.push(feedback);
  const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const log = vi.fn<(message: string) => void>();
  const logError = vi.fn<(message: string) => void>();
  const limiter = new SlidingWindowRateLimit(config.userCooldownMs);
  const botIds = Object.keys(config.bots);
  const fallbacks = new Map<string, string>();
  for (const [id, bot] of Object.entries(config.bots)) {
    if (bot.fallbackBotId) fallbacks.set(id, bot.fallbackBotId);
  }
  const gateway = new DispatchRoutineUseCase(
    new RoutineWebhookGateway(config.bots, { TEST_WEBHOOK_TOKEN: "synthetic-secret-token" }, clock, send),
    clock,
    limiter,
    new Map(botIds.map((id) => [id, config.bots[id].routineId ?? id])),
    { bots: fallbacks, log },
    { repository, limit: config.recapLimit },
    feedback,
  );
  const routing = new MultiBotRoutingUseCase(config.routing, botIds);
  const dmPairing = new ChallengeDmPairingUseCase(
    chat, repository, clock, new DmPairingRateLimit(), () => "PAIR23", { allowlist: config.allowlist },
  );
  let session = 0;
  const newId = () => `session-${++session}`;
  const inbound = new HandleInboundMessageUseCase(
    chat, gateway, repository, clock, config, routing, newId, dmPairing, logError,
  );
  activeInbounds.push(inbound);
  const ask = new AskUseCase(inbound);
  const rotate = new RotateConversationUseCase(repository, routing, config.allowlist, clock, newId);
  const payloads = () => send.mock.calls.map(([url, init]) => ({
    url: String(url),
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)),
  }));
  return { inbound, ask, rotate, chat, send, log, logError, limiter, repository, feedback, payloads, config };
}

function guildMsg(
  id: string,
  content: string,
  overrides: Partial<InboundMessage> = {},
): InboundMessage {
  return {
    id,
    authorId: allowedUser,
    authorName: "Alex",
    location: guildLocation,
    roleIds: [allowedRole],
    content,
    createdAt: Date.now(),
    mentionsBot: true,
    fromBot: false,
    ...overrides,
  };
}

function dmMsg(
  id: string,
  content: string,
  overrides: Partial<InboundMessage> = {},
): InboundMessage {
  return {
    id,
    authorId: allowedUser,
    authorName: "Alex",
    location: dmLocation,
    roleIds: [],
    content,
    createdAt: Date.now(),
    mentionsBot: false,
    fromBot: false,
    ...overrides,
  };
}

describe("opt-in burst coalescing (conversation.burstWindowMs)", () => {
  it("keeps default behavior unchanged when burstWindowMs is 0 (immediate dispatch, cooldown active, no burst log)", async () => {
    const { inbound, feedback, send, logError, payloads } = setup({ burstWindowMs: 0, userCooldownMs: 3_000 });
    expect(await inbound.execute(guildMsg("m1", "<@bot> First"))).toBe("dispatched");
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0].body).not.toHaveProperty("messages");
    expect(await inbound.execute(guildMsg("m2", "<@bot> Second"))).toBe("rate-limited");
    expect(send).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
    feedback.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("coalesces rapid guild mentions within burstWindowMs into one run without cooldown drops, excludes batch from history, and records recap", async () => {
    const { inbound, chat, send, payloads } = setup({ burstWindowMs: 1_500, userCooldownMs: 3_000, autoReactions: true });
    const earlier = { id: "m0", authorId: otherUser, authorName: "Sam", content: "Earlier context", createdAt: 9_000 };
    const m1 = guildMsg("m1", "<@bot> Plan game night", { createdAt: 10_000 });
    const p1 = inbound.execute(m1);

    await vi.advanceTimersByTimeAsync(400);
    const m2 = guildMsg("m2", "<@bot> Friday at 8 PM", { createdAt: 10_400 });
    const p2 = inbound.execute(m2);

    await vi.advanceTimersByTimeAsync(600);
    const m3 = guildMsg("m3", "<@bot> Four players", { createdAt: 11_000 });
    const p3 = inbound.execute(m3);

    // Populate channel history with earlier context plus the three buffered messages.
    chat.history = [earlier, m1, m2, m3];

    // Still inside the 1500 ms window from m1 (now = 11_499): nothing dispatched yet.
    await vi.advanceTimersByTimeAsync(499);
    expect(send).not.toHaveBeenCalled();

    // At exactly 1500 ms from m1 (now = 11_500): single webhook run with all 3 messages in order.
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.all([p1, p2, p3])).toEqual(["dispatched", "dispatched", "dispatched"]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(chat.calls.filter(({ action }) => action === "history")).toHaveLength(1);
    expect(chat.calls.filter(({ action }) => action === "react")).toEqual([
      { action: "react", channelId: allowedChannel, value: { messageId: "m3", emoji: "👀" } },
    ]);

    const firstRun = payloads()[0].body;
    expect(firstRun.message).toEqual({
      id: "m3", authorId: allowedUser, authorName: "Alex", content: "<@bot> Four players", createdAt: 11_000,
    });
    expect(firstRun.messages).toEqual([
      { id: "m1", authorId: allowedUser, authorName: "Alex", content: "<@bot> Plan game night", createdAt: 10_000 },
      { id: "m2", authorId: allowedUser, authorName: "Alex", content: "<@bot> Friday at 8 PM", createdAt: 10_400 },
      { id: "m3", authorId: allowedUser, authorName: "Alex", content: "<@bot> Four players", createdAt: 11_000 },
    ]);
    expect(firstRun.history).toEqual([earlier]);
    expect(firstRun.conversation.target.replyToMessageId).toBe("m3");
    expect(firstRun).not.toHaveProperty("recap");

    // Next turn after cooldown sees all 3 prior messages in recap.
    await vi.advanceTimersByTimeAsync(3_000);
    const p4 = inbound.execute(guildMsg("m4", "<@bot> Any snacks?", { createdAt: Date.now() }));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await p4).toBe("dispatched");
    expect(send).toHaveBeenCalledTimes(2);
    expect(payloads()[1].body).not.toHaveProperty("messages");
    expect(payloads()[1].body.recap.map((entry: { messageId: string }) => entry.messageId)).toEqual(["m1", "m2", "m3"]);
  });

  it("coalesces rapid allowed DMs within burstWindowMs and keeps added latency within the window", async () => {
    const { inbound, send, payloads } = setup({ burstWindowMs: 1_000, userCooldownMs: 3_000 });
    const p1 = inbound.execute(dmMsg("d1", "Hey", { createdAt: 10_000 }));
    await vi.advanceTimersByTimeAsync(600);
    const p2 = inbound.execute(dmMsg("d2", "Can we reschedule?", { createdAt: 10_600 }));
    await vi.advanceTimersByTimeAsync(300);
    const p3 = inbound.execute(dmMsg("d3", "To Tuesday", { createdAt: 10_900 }));

    // Window is anchored to the first message: flushes at t0 + 1000 ms (not 1900 ms).
    await vi.advanceTimersByTimeAsync(100);
    expect(await Promise.all([p1, p2, p3])).toEqual(["dispatched", "dispatched", "dispatched"]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0].body.messages.map((entry: { id: string }) => entry.id)).toEqual(["d1", "d2", "d3"]);
    expect(payloads()[0].body.message.id).toBe("d3");
  });

  it("delivers back-to-back batches within userCooldownMs when burstWindowMs > 0 (even when burstWindowMs < userCooldownMs)", async () => {
    const { inbound, ask, send, logError, payloads } = setup({ burstWindowMs: 1_000, userCooldownMs: 3_000 });

    // Even a slash command right beforehand that starts userCooldownMs does not drop the following burst.
    expect(await ask.execute({
      interactionId: "ask-0", userId: allowedUser, roleIds: [], createdAt: 10_000, location: dmLocation,
    }, "Quick slash")).toBe("dispatched");

    // Batch 1 starts at t = 10_100, flushes at t = 11_100 (well inside 3000 ms cooldown from ask-0).
    await vi.advanceTimersByTimeAsync(100);
    const b1a = inbound.execute(dmMsg("b1a", "Batch 1 part 1", { createdAt: 10_100 }));
    await vi.advanceTimersByTimeAsync(400);
    const b1b = inbound.execute(dmMsg("b1b", "Batch 1 part 2", { createdAt: 10_500 }));
    await vi.advanceTimersByTimeAsync(600);
    expect(await Promise.all([b1a, b1b])).toEqual(["dispatched", "dispatched"]);

    // Batch 2 starts 200 ms after Batch 1 flushed and flushes at t = 12_300 (< 11_100 + 3000 ms): still delivered.
    await vi.advanceTimersByTimeAsync(200);
    const b2a = inbound.execute(dmMsg("b2a", "Batch 2 part 1", { createdAt: 11_300 }));
    await vi.advanceTimersByTimeAsync(300);
    const b2b = inbound.execute(dmMsg("b2b", "Batch 2 part 2", { createdAt: 11_600 }));
    await vi.advanceTimersByTimeAsync(700);
    expect(await Promise.all([b2a, b2b])).toEqual(["dispatched", "dispatched"]);

    // Single message dispatched through the burst path 100 ms later also succeeds within userCooldownMs.
    await vi.advanceTimersByTimeAsync(100);
    const b3 = inbound.execute(dmMsg("b3", "Single follow-up", { createdAt: 12_400 }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await b3).toBe("dispatched");

    expect(send).toHaveBeenCalledTimes(4);
    expect(logError).not.toHaveBeenCalled();
    expect(payloads().slice(1).map(({ body }) => (body.messages ?? [body.message]).map((m: { id: string }) => m.id)))
      .toEqual([["b1a", "b1b"], ["b2a", "b2b"], ["b3"]]);
  });

  it("rejects unauthorized DMs, non-allowlisted channels, missing roles, bots, and non-triggers even during an active batch", async () => {
    const { inbound, chat, send, payloads } = setup({
      burstWindowMs: 1_500,
      userCooldownMs: 3_000,
      replyToBotTrigger: true,
      replyWindowMinutes: 10,
      requireRole: true,
    });
    const botRef = { id: "bot-msg", authorId: "self", authorName: "Bridge", isBot: true, excerpt: "Ready" };
    const otherRef = { id: "other-msg", authorId: otherUser, authorName: "Sam", isBot: false, excerpt: "Hi" };
    chat.references.set("bot-msg", { message: botRef, fromSelf: true, createdAt: Date.now() - 1_000 });
    chat.references.set("other-msg", { message: otherRef, fromSelf: false, createdAt: Date.now() - 1_000 });

    // Start an active guild batch for allowedUser.
    const valid1 = inbound.execute(guildMsg("valid-1", "<@bot> Start", { createdAt: 10_000 }));
    await vi.advanceTimersByTimeAsync(200);

    // Every rejected message settles immediately and never enters the batch or reaches the webhook.
    expect(await inbound.execute(dmMsg("unauth-dm", "Let me in", {
      authorId: unauthorizedDmUser, location: unauthorizedDmLocation,
    }))).toBe("pairing-sent");
    expect(await inbound.execute(guildMsg("blocked-ch", "<@bot> Blocked channel", {
      location: blockedGuildLocation,
    }))).toBe("ignored");
    expect(await inbound.execute(guildMsg("no-role", "<@bot> Missing role", {
      roleIds: [],
    }))).toBe("ignored");
    expect(await inbound.execute(guildMsg("from-bot", "<@bot> Bot echo", {
      fromBot: true,
    }))).toBe("ignored");
    expect(await inbound.execute(guildMsg("no-mention", "Just chatting", {
      mentionsBot: false,
    }))).toBe("ignored");
    expect(await inbound.execute(guildMsg("reply-other", "Replying to Sam", {
      mentionsBot: false, referenceId: "other-msg",
    }))).toBe("ignored");
    expect(await inbound.execute(dmMsg("mismatched-dm", "Spoofed DM", {
      authorId: otherUser, location: dmLocation,
    }))).toBe("ignored");

    // A valid reply-to-bot trigger from the same authorized user DOES join the active batch.
    const valid2 = inbound.execute(guildMsg("valid-2", "And one more detail", {
      mentionsBot: false, referenceId: "bot-msg", createdAt: 10_200,
    }));

    await vi.advanceTimersByTimeAsync(1_300);
    expect(await Promise.all([valid1, valid2])).toEqual(["dispatched", "dispatched"]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0].body.messages.map((entry: { id: string }) => entry.id)).toEqual(["valid-1", "valid-2"]);
    expect(payloads()[0].body.messages[1].referencedMessage).toEqual(botRef);
  });

  it("isolates different users, different channels, different routed bots, and immediate slash commands", async () => {
    const { inbound, ask, send, payloads } = setup({ burstWindowMs: 1_500, userCooldownMs: 0 });

    const user1Ch1 = inbound.execute(guildMsg("u1-c1", "<@bot> Primary channel", { createdAt: 10_000 }));
    const user2Ch1 = inbound.execute(guildMsg("u2-c1", "<@bot> Other user", { authorId: otherUser, authorName: "Sam", createdAt: 10_001 }));
    const user1Ch2 = inbound.execute(guildMsg("u1-c2", "<@bot> Secondary channel", { location: secondGuildLocation, createdAt: 10_002 }));

    // Slash command bypasses burst buffering and dispatches immediately.
    const slashResult = await ask.execute({
      interactionId: "slash-1", userId: allowedUser, roleIds: [allowedRole], createdAt: 10_003, location: dmLocation,
    }, "Immediate slash");
    expect(slashResult).toBe("dispatched");
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0].body.message.id).toBe("slash-1");

    await vi.advanceTimersByTimeAsync(1_500);
    expect(await Promise.all([user1Ch1, user2Ch1, user1Ch2])).toEqual(["dispatched", "dispatched", "dispatched"]);
    expect(send).toHaveBeenCalledTimes(4);

    const routed = payloads().slice(1).map(({ url, body }) => ({
      url,
      botId: body.conversation.botId,
      userId: body.conversation.userId,
      id: body.message.id,
      hasBatch: "messages" in body,
    }));
    expect(routed).toEqual([
      { url: "https://example.invalid/primary", botId: "primary", userId: allowedUser, id: "u1-c1", hasBatch: false },
      { url: "https://example.invalid/primary", botId: "primary", userId: otherUser, id: "u2-c1", hasBatch: false },
      { url: "https://example.invalid/secondary", botId: "secondary", userId: allowedUser, id: "u1-c2", hasBatch: false },
    ]);
  });

  it("creates one thread in thread mode and preserves per-message attachments across a batch", async () => {
    const { inbound, chat, send, payloads } = setup({ burstWindowMs: 1_000, userCooldownMs: 3_000, replyMode: "thread" });
    const voice = {
      id: "100000000000000011", filename: "note.ogg", sizeBytes: 120, contentType: "audio/ogg",
      url: "https://cdn.discordapp.com/attachments/100000000000000003/100000000000000011/note.ogg",
      isVoiceMessage: true as const, durationSecs: 2.5,
    };
    const bad = { ...voice, id: "100000000000000012", url: "https://example.invalid/bad.ogg" };

    const p1 = inbound.execute(guildMsg("t1", "<@bot>", { createdAt: 10_000, attachments: [bad, voice] }));
    await vi.advanceTimersByTimeAsync(300);
    const p2 = inbound.execute(guildMsg("t2", "<@bot> Follow-up text", { createdAt: 10_300 }));
    await vi.advanceTimersByTimeAsync(700);

    expect(await Promise.all([p1, p2])).toEqual(["dispatched", "dispatched"]);
    expect(chat.calls.filter(({ action }) => action === "thread")).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0].body.conversation.target).toEqual({
      kind: "guild", guildId, channelId: "thread", parentChannelId: allowedChannel,
    });
    expect(payloads()[0].body.messages).toEqual([
      { id: "t1", authorId: allowedUser, authorName: "Alex", content: "<@bot>", createdAt: 10_000, attachments: [voice] },
      { id: "t2", authorId: allowedUser, authorName: "Alex", content: "<@bot> Follow-up text", createdAt: 10_300 },
    ]);
    expect(payloads()[0].body).not.toHaveProperty("attachments");
  });

  it("flushes the previous session before buffering messages after a /new conversation rotation", async () => {
    const { inbound, rotate, send, payloads } = setup({ burstWindowMs: 1_500, userCooldownMs: 0 });

    const p1 = inbound.execute(dmMsg("old-1", "Old topic", { createdAt: 10_000 }));
    await vi.advanceTimersByTimeAsync(300);
    expect(await rotate.execute({ location: dmLocation, userId: allowedUser, roleIds: [] })).toBe("rotated");
    const p2 = inbound.execute(dmMsg("new-1", "New topic", { createdAt: 10_300 }));

    // Rotating flushed old-1 immediately; new-1 waits for its burst window.
    expect(await p1).toBe("dispatched");
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await p2).toBe("dispatched");
    expect(send).toHaveBeenCalledTimes(2);
    expect(payloads()[0].body.conversation.conversationId).not.toBe(payloads()[1].body.conversation.conversationId);
    expect(payloads()[0].body.message.id).toBe("old-1");
    expect(payloads()[1].body.message.id).toBe("new-1");
  });

  it("logs conversation key and message IDs (never content or tokens) on webhook failures after fallback and on hourly budget rejections", async () => {
    const dmKey = JSON.stringify([dmChannel, allowedUser, "primary"]);
    const secondaryKey = JSON.stringify([secondChannel, allowedUser, "secondary", "inline"]);

    // 1. Webhook failure with no fallback rejects all callers, cancels feedback, and logs one safe error line.
    const failing = setup({ burstWindowMs: 1_000, userCooldownMs: 3_000, autoReactions: true });
    failing.send.mockResolvedValueOnce(new Response(null, { status: 500 }));
    const f1 = failing.inbound.execute(dmMsg("e1", "SUPER_SECRET_BODY_1", { createdAt: 10_000 }));
    const f2 = failing.inbound.execute(dmMsg("e2", "SUPER_SECRET_BODY_2", { createdAt: 10_100 }));
    const settled = Promise.allSettled([f1, f2]);
    await vi.advanceTimersByTimeAsync(1_000);
    const results = await settled;
    expect(results).toEqual([
      { status: "rejected", reason: expect.objectContaining({ message: "Routine webhook returned HTTP 500" }) },
      { status: "rejected", reason: expect.objectContaining({ message: "Routine webhook returned HTTP 500" }) },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    expect(failing.logError).toHaveBeenCalledTimes(1);
    expect(failing.logError.mock.calls[0][0]).toContain(dmKey);
    expect(failing.logError.mock.calls[0][0]).toContain("e1,e2");
    expect(failing.logError.mock.calls[0][0]).not.toContain("SUPER_SECRET_BODY");
    expect(failing.logError.mock.calls[0][0]).not.toContain("synthetic-secret-token");

    // 2. Webhook failure when fallback also fails logs once; successful fallback does not log an error.
    const withFallback = setup({ burstWindowMs: 1_000, userCooldownMs: 3_000, withFallback: true });
    withFallback.send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    withFallback.send.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const fb1 = withFallback.inbound.execute(dmMsg("fb1", "One", { createdAt: 10_000 }));
    const fb2 = withFallback.inbound.execute(dmMsg("fb2", "Two", { createdAt: 10_100 }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.all([fb1, fb2])).toEqual(["dispatched", "dispatched"]);
    expect(withFallback.send).toHaveBeenCalledTimes(2);
    expect(withFallback.send.mock.calls[1][1]?.body).toBe(withFallback.send.mock.calls[0][1]?.body);
    expect(withFallback.payloads()[1].headers.get("idempotency-key"))
      .toBe(withFallback.payloads()[0].headers.get("idempotency-key"));
    expect(withFallback.log).toHaveBeenCalledWith(
      "Webhook accepted by fallback bot backup after primary bot primary failed (HTTP 503)",
    );
    expect(withFallback.logError).not.toHaveBeenCalled();

    withFallback.send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    withFallback.send.mockResolvedValueOnce(new Response(null, { status: 502 }));
    const ff1 = withFallback.inbound.execute(dmMsg("ff1", "PRIVATE_FALLBACK_TEXT", { createdAt: 11_100 }));
    const ffSettled = Promise.allSettled([ff1]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await ffSettled).toEqual([
      { status: "rejected", reason: expect.objectContaining({ message: "Routine webhook returned HTTP 503" }) },
    ]);
    expect(withFallback.logError).toHaveBeenCalledTimes(1);
    expect(withFallback.logError.mock.calls[0][0]).toContain(dmKey);
    expect(withFallback.logError.mock.calls[0][0]).toContain("ff1");
    expect(withFallback.logError.mock.calls[0][0]).not.toContain("PRIVATE_FALLBACK_TEXT");
    expect(withFallback.logError.mock.calls[0][0]).not.toContain("synthetic-secret-token");

    // 3. Routine hourly limit (200/h) and global hourly limit (300/h) return "rate-limited" and log undelivered IDs.
    const capped = setup({ burstWindowMs: 1_000, userCooldownMs: 3_000 });
    for (let i = 0; i < 200; i++) capped.limiter.tryRetry("routine-primary", Date.now());
    const r1 = capped.inbound.execute(dmMsg("r1", "SECRET_ROUTINE_1", { createdAt: 10_000 }));
    const r2 = capped.inbound.execute(dmMsg("r2", "SECRET_ROUTINE_2", { createdAt: 10_100 }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.all([r1, r2])).toEqual(["rate-limited", "rate-limited"]);
    expect(capped.send).not.toHaveBeenCalled();
    expect(capped.logError).toHaveBeenCalledTimes(1);
    expect(capped.logError.mock.calls[0][0]).toContain("routine-limit");
    expect(capped.logError.mock.calls[0][0]).toContain(dmKey);
    expect(capped.logError.mock.calls[0][0]).toContain("r1,r2");
    expect(capped.logError.mock.calls[0][0]).not.toContain("SECRET_ROUTINE");
    expect(capped.logError.mock.calls[0][0]).not.toContain("synthetic-secret-token");

    for (let i = 0; i < 100; i++) capped.limiter.tryRetry("routine-secondary", Date.now());
    const g1 = capped.inbound.execute(guildMsg("g1", "<@bot> SECRET_GLOBAL_1", { location: secondGuildLocation, createdAt: 11_000 }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await g1).toBe("rate-limited");
    expect(capped.send).not.toHaveBeenCalled();
    expect(capped.logError).toHaveBeenCalledTimes(2);
    expect(capped.logError.mock.calls[1][0]).toContain("global-limit");
    expect(capped.logError.mock.calls[1][0]).toContain(secondaryKey);
    expect(capped.logError.mock.calls[1][0]).toContain("g1");
    expect(capped.logError.mock.calls[1][0]).not.toContain("SECRET_GLOBAL");
    expect(capped.logError.mock.calls[1][0]).not.toContain("synthetic-secret-token");
  });

  it("flushes buffered messages immediately on shutdown without losing data or leaking timers", async () => {
    const { inbound, feedback, send, payloads } = setup({ burstWindowMs: 5_000, userCooldownMs: 3_000 });

    const p1 = inbound.execute(dmMsg("s1", "Before shutdown 1", { createdAt: 10_000 }));
    await vi.advanceTimersByTimeAsync(300);
    const p2 = inbound.execute(dmMsg("s2", "Before shutdown 2", { createdAt: 10_300 }));
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    feedback.close();
    await inbound.close();
    expect(await Promise.all([p1, p2])).toEqual(["dispatched", "dispatched"]);
    expect(vi.getTimerCount()).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0].body.messages.map((entry: { id: string }) => entry.id)).toEqual(["s1", "s2"]);
  });

  it("preserves chronological order even when an earlier message resolves its reference lookup slowly", async () => {
    const { inbound, chat, send, payloads } = setup({ burstWindowMs: 1_000, userCooldownMs: 3_000 });
    const ref = { id: "quoted", authorId: otherUser, authorName: "Sam", isBot: false, excerpt: "Quote" };
    let releaseRef!: () => void;
    const delayed = new Promise<void>((resolve) => { releaseRef = resolve; });
    vi.spyOn(chat, "fetchReference").mockImplementationOnce(async () => {
      await delayed;
      return { message: ref, fromSelf: false, createdAt: 9_000 };
    });

    const p1 = inbound.execute(guildMsg("first", "<@bot> First with quote", { referenceId: "quoted", createdAt: 10_000 }));
    await vi.advanceTimersByTimeAsync(100);
    const p2 = inbound.execute(guildMsg("second", "<@bot> Second fast", { createdAt: 10_100 }));
    await vi.advanceTimersByTimeAsync(50);
    releaseRef();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.all([p1, p2])).toEqual(["dispatched", "dispatched"]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(payloads()[0].body.messages.map((entry: { id: string }) => entry.id)).toEqual(["first", "second"]);
    expect(payloads()[0].body.messages[0].referencedMessage).toEqual(ref);
    expect(payloads()[0].body.message.id).toBe("second");
  });

  it("allows back-to-back batches without user-cooldown collisions when burstWindowMs >= userCooldownMs", async () => {
    const { inbound, send, payloads } = setup({ burstWindowMs: 3_000, userCooldownMs: 3_000 });

    const b1 = inbound.execute(dmMsg("b1", "Batch 1", { createdAt: 10_000 }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await b1).toBe("dispatched");

    // Immediately send next batch 1 ms after flush; it flushes 3001 ms later (>= 3000 ms cooldown).
    await vi.advanceTimersByTimeAsync(1);
    const b2a = inbound.execute(dmMsg("b2a", "Batch 2 part 1", { createdAt: 13_001 }));
    await vi.advanceTimersByTimeAsync(500);
    const b2b = inbound.execute(dmMsg("b2b", "Batch 2 part 2", { createdAt: 13_501 }));
    await vi.advanceTimersByTimeAsync(2_500);

    expect(await Promise.all([b2a, b2b])).toEqual(["dispatched", "dispatched"]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(payloads()[1].body.messages.map((entry: { id: string }) => entry.id)).toEqual(["b2a", "b2b"]);
  });
});
