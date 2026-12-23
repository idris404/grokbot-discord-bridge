import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import example from "../bots.config.example.json";
import { parseBotsConfig } from "../src/adapters/config/bridge-config.js";
import { SqliteRepository } from "../src/adapters/sqlite/sqlite-repository.js";
import { RoutineWebhookGateway } from "../src/adapters/webhook/routine-webhook-gateway.js";
import {
  DispatchRoutineUseCase, HandleInboundMessageUseCase, MultiBotRoutingUseCase, type AgentDispatchRequest,
} from "../src/application/index.js";
import { SlidingWindowRateLimit } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const target = { kind: "guild", guildId: "test-guild", channelId: "test-channel" } as const;
const request: AgentDispatchRequest = {
  conversation: { botId: "primary", key: "test-key", conversationId: "test-session", target, userId: "test-user" },
  message: {
    id: "test-message", authorId: "test-user", content: "test prompt", createdAt: 0, location: target,
    roleIds: [], mentionsBot: true, fromBot: false,
  },
  history: [{ id: "prior", authorId: "test-user", content: "test history", createdAt: 0 }],
  recap: [{ messageId: "prior", content: "test recap", createdAt: 0, replied: false }],
  receivedAt: 1,
  replyToMessageId: "test-message",
};
const primaryUrl = example.bots.primary.webhook.url;
const fallbackUrl = "https://example.invalid/fallback";
const primarySecret = "synthetic-primary-secret";
const fallbackSecret = "synthetic-fallback-secret";

function setup(recapRepository?: SqliteRepository) {
  const primary = example.bots.primary;
  const config = parseBotsConfig({
    ...example,
    bots: {
      primary: { ...primary, fallbackBotId: "backup", webhook: { ...primary.webhook, timeoutMs: 1, maxRetries: 2 } },
      backup: {
        fallbackBotId: "third",
        webhook: {
          ...primary.webhook,
          url: fallbackUrl,
          auth: { type: "header", name: "X-Test-Credential", tokenEnv: "FALLBACK_TEST_SECRET" },
          payload: { message: "otherMessage", context: "otherHistory", conversation: "otherConversation", messageFormat: "text" },
        },
      },
      third: { webhook: { ...primary.webhook, url: "https://example.invalid/third", auth: { type: "none" } } },
    },
  });
  const send = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
  const wait = vi.fn(async () => {});
  const log = vi.fn();
  const clock = { now: () => 0 };
  const limiter = new SlidingWindowRateLimit(3000);
  const webhook = new RoutineWebhookGateway(config.bots, {
    ROUTINE_WEBHOOK_SECRET: primarySecret, FALLBACK_TEST_SECRET: fallbackSecret,
  }, clock, send, wait);
  const bots = Object.keys(config.bots);
  const dispatch = new DispatchRoutineUseCase(webhook, clock, limiter, new Map(bots.map((id) => [id, id])), {
    bots: new Map(bots.flatMap((id) => {
      const fallbackId = config.bots[id].fallbackBotId;
      return fallbackId ? [[id, fallbackId]] : [];
    })),
    log,
  }, recapRepository ? { repository: recapRepository, limit: 10 } : undefined);
  return { dispatch, send, wait, log, limiter };
}

describe("webhook fallback", () => {
  it("uses only the primary when delivery succeeds", async () => {
    const { dispatch, send, log } = setup();
    await dispatch.dispatch(request);
    expect(send.mock.calls.map(([url]) => url)).toEqual([primaryUrl]);
    expect(log).toHaveBeenCalledWith("Webhook accepted by primary bot primary");
  });

  it.each([
    { kind: "network", reason: "network", attempts: 1 },
    { kind: "timeout", reason: "timeout", attempts: 1 },
    { kind: "HTTP", reason: "HTTP 503", attempts: 3 },
  ])("falls back once with the exact body and reply target after $kind failure", async ({ kind, reason, attempts }) => {
    const { dispatch, send, wait, log } = setup();
    send.mockImplementation(async (url, options) => {
      if (url === fallbackUrl) return new Response(null, { status: 204 });
      if (kind === "HTTP") return new Response(primarySecret, { status: 503 });
      if (kind === "network") throw new Error(primarySecret);
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error(primarySecret)), { once: true });
      });
    });

    await dispatch.dispatch(request);

    expect(send.mock.calls.map(([url]) => url)).toEqual([...Array(attempts).fill(primaryUrl), fallbackUrl]);
    const primary = send.mock.calls[0][1];
    const fallback = send.mock.calls.at(-1)?.[1];
    expect(fallback?.body).toBe(primary?.body);
    expect(JSON.parse(String(fallback?.body)).recap).toEqual(request.recap);
    expect(JSON.parse(String(fallback?.body)).conversation).toEqual({
      ...request.conversation, target: { ...target, replyToMessageId: request.message.id },
    });
    const headers = new Headers(fallback?.headers);
    expect(headers.get("idempotency-key")).toBe(new Headers(primary?.headers).get("idempotency-key"));
    expect(headers.get("X-Test-Credential")).toBe(fallbackSecret);
    expect(headers.get("authorization")).toBeNull();
    expect(wait).toHaveBeenCalledTimes(attempts - 1);
    expect(dispatch.remainingBudget("backup")?.routineRemaining).toBe(199);
    expect(log).toHaveBeenCalledWith(`Webhook accepted by fallback bot backup after primary bot primary failed (${reason})`);
    expect(JSON.stringify(log.mock.calls)).not.toContain(primarySecret);
    expect(JSON.stringify(log.mock.calls)).not.toContain(fallbackSecret);
  });

  it("preserves the original error when fallback fails and never follows a second hop or retries it", async () => {
    const { dispatch, send, log, wait } = setup();
    send.mockResolvedValueOnce(new Response(null, { status: 404 }));
    send.mockResolvedValueOnce(new Response(fallbackSecret, { status: 503 }));

    await expect(dispatch.dispatch(request)).rejects.toThrow("Routine webhook returned HTTP 404");

    expect(send.mock.calls.map(([url]) => url)).toEqual([primaryUrl, fallbackUrl]);
    expect(wait).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("Webhook fallback failed: primary bot primary (HTTP 404), fallback bot backup (Routine webhook returned HTTP 503)");
    expect(JSON.stringify(log.mock.calls)).not.toContain(fallbackSecret);
  });

  it("uses the current bot's fallback after rebinding a stored conversation", async () => {
    const conversations = new SqliteRepository(new DatabaseSync(":memory:"));
    const { dispatch, send } = setup(conversations);
    try {
      const previous = { ...request.conversation, botId: "third" };
      conversations.save(previous);
      conversations.recordExchange(previous, { ...request.message, id: "older-message", createdAt: -1 }, 10);
      const inbound = new HandleInboundMessageUseCase(
        new FakeChatPlatform(), dispatch, conversations, { now: () => 10 },
        { allowlist: { guilds: { [target.guildId]: { channelIds: [target.channelId] } }, dmUserIds: [] }, historyLimit: 0 },
        new MultiBotRoutingUseCase({ channels: {}, roles: {}, defaultBotId: "primary" }, ["primary", "backup", "third"]),
        () => "rebound-session",
      );
      send.mockResolvedValueOnce(new Response(null, { status: 404 }));

      expect(await inbound.execute(request.message)).toBe("dispatched");
      expect(send.mock.calls.map(([url]) => url)).toEqual([primaryUrl, fallbackUrl]);
      expect(send.mock.calls[0][1]?.body).toBe(send.mock.calls[1][1]?.body);
      expect(JSON.parse(String(send.mock.calls[1][1]?.body)).conversation).toMatchObject({
        botId: "primary", key: previous.key, conversationId: "rebound-session",
        target: { ...target, replyToMessageId: request.message.id },
      });
      expect(JSON.parse(String(send.mock.calls[1][1]?.body))).not.toHaveProperty("recap");
      expect(await conversations.find(previous.key)).toMatchObject({ botId: "primary", target });
    } finally {
      conversations.close();
    }
  });

  it("does not bypass the fallback routine's budget", async () => {
    const { dispatch, send, limiter } = setup();
    for (let attempt = 0; attempt < 200; attempt++) limiter.tryRetry("backup", 0);
    send.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(dispatch.dispatch(request)).rejects.toThrow("Routine webhook returned HTTP 401");
    expect(send.mock.calls.map(([url]) => url)).toEqual([primaryUrl]);
  });

  it.each(["primary", "missing"])("rejects '%s' as a fallback for primary", (fallbackBotId) => {
    expect(() => parseBotsConfig({
      ...example, bots: { primary: { ...example.bots.primary, fallbackBotId } },
    })).toThrow("fallbackBotId must reference a different configured bot");
  });
});
