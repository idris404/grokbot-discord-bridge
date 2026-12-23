import { afterEach, describe, expect, it, vi } from "vitest";
import { parseBotsConfig } from "../src/adapters/config/bridge-config.js";
import { SqliteRepository } from "../src/adapters/sqlite/sqlite-repository.js";
import { RoutineWebhookGateway } from "../src/adapters/webhook/routine-webhook-gateway.js";
import {
  AuthorizeOutboundTarget, DispatchRoutineUseCase, HandleInboundMessageUseCase, MultiBotRoutingUseCase, SendReplyUseCase,
} from "../src/application/index.js";
import { SlidingWindowRateLimit, type InboundMessage } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const target = { kind: "dm", channelId: "dm", userId: "100000000000000001" } as const;

let repository: SqliteRepository;

afterEach(() => repository.close());

function setup(recapLimit: number, messageField = "message", userCooldownMs = 0) {
  const config = parseBotsConfig({
    allowlist: { dmUserIds: [target.userId], guilds: {} },
    routing: { channels: {}, roles: {}, defaultBotId: "primary" },
    recapLimit, userCooldownMs,
    bots: {
      primary: {
        webhook: {
          url: "https://example.invalid/routine", auth: { type: "none" },
          payload: { message: messageField, context: "history", conversation: "conversation" },
        },
      },
    },
  });
  repository = SqliteRepository.open(":memory:");
  const chat = new FakeChatPlatform();
  chat.locations.set(target.channelId, target);
  const clock = { now: () => 10 };
  const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const gateway = new DispatchRoutineUseCase(
    new RoutineWebhookGateway(config.bots, {}, clock, send), clock,
    new SlidingWindowRateLimit(config.userCooldownMs), new Map([["primary", "routine"]]),
    undefined, { repository, limit: config.recapLimit },
  );
  const inbound = new HandleInboundMessageUseCase(
    chat, gateway, repository, clock, config, new MultiBotRoutingUseCase(config.routing, ["primary"]), () => "session",
  );
  const reply = new SendReplyUseCase(chat, new AuthorizeOutboundTarget(chat, repository, config.allowlist), { repository, clock });
  const conversation = () => repository.findByTarget(target.channelId, target.userId, "primary");
  return { inbound, reply, chat, conversation, payload: () => JSON.parse(String(send.mock.lastCall?.[1]?.body)) };
}

function message(id: string, createdAt: number, location = target): InboundMessage {
  return {
    id, content: `prompt ${id}`, createdAt, location, authorId: location.userId,
    roleIds: [], fromBot: false, mentionsBot: false,
  };
}

describe("routine conversation recap", () => {
  it("retains the original display name across renames and safely omits missing references", async () => {
    const { inbound, chat, payload } = setup(2);
    const reference = { id: "prev", authorId: "other", authorName: "Other", excerpt: "Hi", isBot: false };
    chat.references.set("prev", { message: reference, fromSelf: false, createdAt: 0 });
    await inbound.execute({ ...message("a", 1), authorName: "First", referenceId: "prev" });
    expect(payload().message).toMatchObject({ authorName: "First", referencedMessage: reference });
    await inbound.execute({ ...message("b", 2), authorName: "Second", referenceId: "deleted" });
    expect(payload().message).not.toHaveProperty("referencedMessage");
    expect(payload().recap[0]).toMatchObject({ authorId: target.userId, authorName: "First" });
  });

  it("omits the first recap, reports delivered replies, and sends the latest prior exchanges oldest first", async () => {
    const { inbound, reply, chat, payload } = setup(2);
    await inbound.execute(message("a", 1));
    expect(payload()).toEqual({
      message: { id: "a", content: "prompt a", createdAt: 1, authorId: target.userId },
      history: [],
      conversation: {
        key: JSON.stringify(["dm", target.userId, "primary"]), conversationId: "session",
        botId: "primary", userId: target.userId, target,
      },
    });
    await reply.execute({ channelId: "dm", messageId: "a", content: "Delivered" });
    await inbound.execute(message("b", 1));
    vi.spyOn(chat, "sendMessage").mockRejectedValueOnce(new Error("delivery failed"));
    await expect(reply.execute({ channelId: "dm", messageId: "b", content: "Attempted" })).rejects.toThrow("delivery failed");
    await inbound.execute(message("c", 2));
    expect(payload().recap).toEqual([
      { messageId: "a", content: "prompt a", createdAt: 1, replied: true, repliedAt: 10 },
      { messageId: "b", content: "prompt b", createdAt: 1, replied: false },
    ]);
    await inbound.execute(message("c", 2));
    expect(payload().recap.map(({ messageId }: { messageId: string }) => messageId)).toEqual(["b"]);
    await inbound.execute(message("d", 3));
    expect(payload().recap.map(({ messageId }: { messageId: string }) => messageId)).toEqual(["b", "c"]);
  });

  it("keeps the existing payload and skips storage when recapLimit is zero", async () => {
    const { inbound, payload } = setup(0);
    const record = vi.spyOn(repository, "recordExchange");
    await inbound.execute(message("a", 1));
    await inbound.execute(message("b", 2));
    expect(payload()).not.toHaveProperty("recap");
    expect(Object.keys(payload())).toEqual(["message", "history", "conversation"]);
    expect(record).not.toHaveBeenCalled();
  });

  it("preserves an existing recap field mapping", async () => {
    const { inbound, payload } = setup(10, "recap");
    await inbound.execute(message("a", 1));
    expect(payload()).not.toHaveProperty("_recap");
    await inbound.execute(message("b", 2));
    expect(payload().recap).toMatchObject({ id: "b" });
    expect(payload()._recap).toEqual([{ messageId: "a", content: "prompt a", createdAt: 1, replied: false }]);
  });

  it("isolates separate conversations and clears history on rotation", async () => {
    const { inbound, conversation, payload } = setup(10);
    await inbound.execute(message("a", 1));
    const original = (await conversation())!;
    repository.save({ ...original, key: "other", conversationId: "other", target: { ...target, channelId: "other" } });
    await inbound.execute(message("b", 2, { ...target, channelId: "other" }));
    expect(payload()).not.toHaveProperty("recap");
    await repository.rotate(original.key, "reset", 2);
    expect(repository.recordExchange(original, message("stale", 3), 10)).toEqual([]);
    await inbound.execute(message("c", 4));
    expect(payload()).not.toHaveProperty("recap");
    expect(payload().conversation.conversationId).toBe("reset");
  });

  it("stores only messages admitted by the routine budget", async () => {
    const { inbound, conversation } = setup(10, "message", 100);
    expect(await inbound.execute(message("a", 1))).toBe("dispatched");
    expect(await inbound.execute(message("b", 2))).toBe("rate-limited");
    expect(repository.recordExchange((await conversation())!, message("c", 3), 10)).toEqual([
      { messageId: "a", content: "prompt a", createdAt: 1, replied: false },
    ]);
  });
});

it("preserves voice metadata on the routine webhook without requiring text", async () => {
  const { inbound, payload } = setup(0);
  const voice = {
    id: "100000000000000002", filename: "note.ogg", sizeBytes: 120, contentType: "audio/ogg",
    url: "https://cdn.discordapp.com/attachments/100000000000000001/100000000000000002/note.ogg",
    isVoiceMessage: true as const, durationSecs: 2.75,
  };
  await inbound.execute({ ...message("voice", 1), content: "", attachments: [voice] });
  expect(payload().attachments).toEqual([voice]);
  expect(payload().message.content).toBe("");
});
