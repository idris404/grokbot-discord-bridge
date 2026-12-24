import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import example from "../bots.config.example.json";
import { parseBotsConfig, type RoutineWebhookConfig } from "../src/adapters/config/bridge-config.js";
import { ConfigurationError } from "../src/adapters/config/configuration-error.js";
import { RoutineWebhookGateway } from "../src/adapters/webhook/routine-webhook-gateway.js";
import type { AgentDispatchRequest } from "../src/application/index.js";

const webhook = parseBotsConfig(example).bots.primary.webhook;
if (webhook.auth.type !== "bearer") throw new Error("Expected Bearer auth in the bots example");
const { tokenEnv } = webhook.auth;
const credential = "synthetic-webhook-credential";
const request: AgentDispatchRequest = {
  conversation: { key: "key", conversationId: "test-conversation-id", botId: "primary", userId: "user", target: { kind: "dm", channelId: "dm", userId: "user" } },
  message: {
    id: "message", authorId: "user", content: "hello", createdAt: 0, location: { kind: "dm", channelId: "dm", userId: "user" },
    roleIds: [], mentionsBot: false, fromBot: false,
  },
  history: [{ id: "older", authorId: "user", content: "earlier", createdAt: 0 }],
  receivedAt: 1,
};

function setup(overrides: Partial<RoutineWebhookConfig> = {}) {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  const wait = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
  const config = { ...webhook, ...overrides };
  const gateway = new RoutineWebhookGateway(
    { primary: { webhook: config } },
    { [tokenEnv]: credential, KEY: credential },
    { now: () => 0 },
    send,
    wait,
  );
  return { send, wait, gateway };
}

describe("routine webhook adapter", () => {
  it("POSTs to the configured URL with Bearer auth and mapped payload fields", async () => {
    const { gateway, send } = setup({ payload: { message: "text", context: "recent", conversation: "route", messageFormat: "text" } });
    await gateway.dispatch(request);
    const [url, options] = send.mock.calls[0];
    expect(url).toBe(webhook.url);
    expect(options).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal) });
    expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${credential}`);
    expect(JSON.parse(String(options?.body))).toEqual({ text: "hello", recent: request.history, route: request.conversation });
  });

  it("passes the inline message reference in the mapped conversation target", async () => {
    const { gateway, send } = setup({ payload: { message: "text", context: "recent", conversation: "route", messageFormat: "text" } });
    const target = { kind: "guild", channelId: "channel", guildId: "guild" } as const;
    await gateway.dispatch({
      ...request,
      conversation: { ...request.conversation, target },
      message: { ...request.message, location: target },
      replyToMessageId: request.message.id,
    });
    expect(JSON.parse(String(send.mock.calls[0][1]?.body)).route.target).toEqual({
      ...target, replyToMessageId: request.message.id,
    });
  });

  it("includes structured reminder metadata in the configured conversation field", async () => {
    const { gateway, send } = setup({ payload: { message: "text", context: "recent", conversation: "route", messageFormat: "text" } });
    const reminder = {
      id: request.message.id, routineId: "routine", userId: request.conversation.userId,
      conversationKey: request.conversation.key, dueAt: 60_000, content: "Remember the test",
    };
    await gateway.dispatch({ ...request, reminder });
    const options = send.mock.calls[0][1];
    expect(JSON.parse(String(options?.body))).toEqual({
      text: request.message.content, recent: request.history, route: { ...request.conversation, reminder },
    });
  });

  it("maps attachment metadata for text payloads and preserves existing field names", async () => {
    const file = {
      id: "100000000000000002", filename: "sample.txt", sizeBytes: 2,
      url: "https://cdn.discordapp.com/attachments/100000000000000001/100000000000000002/sample.txt",
    };
    const input = { ...request, message: { ...request.message, attachments: [file] } };
    const { gateway, send } = setup({
      payload: { message: "attachments", context: "history", conversation: "route", messageFormat: "text" },
    });
    await gateway.dispatch(input);
    expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({
      attachments: request.message.content, history: request.history, route: request.conversation, _attachments: [file],
    });
    const renamed = setup({
      payload: { message: "message", context: "history", conversation: "route", attachments: "files", messageFormat: "text" },
    });
    await renamed.gateway.dispatch(input);
    expect(JSON.parse(String(renamed.send.mock.calls[0][1]?.body))).toMatchObject({ files: [file] });
  });

  it("supports configurable header auth", async () => {
    const { gateway, send } = setup({ auth: { type: "header", name: "X-Routine-Secret", tokenEnv: "KEY" } });
    await gateway.dispatch(request);
    const headers = new Headers(send.mock.calls[0][1]?.headers);
    expect(headers.get("x-routine-secret")).toBe(credential);
    expect(headers.get("authorization")).toBeNull();
  });

  it("signs the exact serialized body with HMAC-SHA256", async () => {
    const { gateway, send } = setup({ auth: { type: "hmac-sha256", secretEnv: "KEY" } });
    await gateway.dispatch(request);
    const options = send.mock.calls[0][1];
    const expected = createHmac("sha256", credential).update(String(options?.body)).digest("hex");
    expect(new Headers(options?.headers).get("x-grok-signature")).toBe(expected);
  });

  it("retries 5xx and 429 with exponential delay, Retry-After, and a stable idempotency key", async () => {
    const { gateway, send, wait } = setup({ maxRetries: 3 });
    send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    send.mockResolvedValueOnce(new Response(null, { status: 500 }));
    send.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "2" } }));
    const beforeRetry = vi.fn();
    await gateway.dispatch({ ...request, beforeRetry });
    expect(wait.mock.calls).toEqual([[250], [500], [2_000]]);
    expect(beforeRetry).toHaveBeenCalledTimes(3);
    const ids = send.mock.calls.map(([, options]) => new Headers(options?.headers).get("idempotency-key"));
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[a-f0-9]{64}$/);
  });

  it("stops a retry when the limiter denies it", async () => {
    const { gateway, send } = setup();
    send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(gateway.dispatch({ ...request, beforeRetry: () => { throw new Error("limit"); } })).rejects.toThrow("limit");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404])("does not retry HTTP %i or expose the response body", async (status) => {
    const { gateway, send, wait } = setup();
    send.mockResolvedValueOnce(new Response(credential, { status }));
    await expect(gateway.dispatch(request)).rejects.toMatchObject({ message: `Routine webhook returned HTTP ${status}`, reason: status });
    expect(wait).not.toHaveBeenCalled();
  });

  it("stops when the retry budget or maximum delay is exceeded", async () => {
    const { gateway, send, wait } = setup({ maxRetries: 1 });
    send.mockImplementation(async () => new Response(null, { status: 503 }));
    await expect(gateway.dispatch(request)).rejects.toThrow("503");
    expect(send).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledTimes(1);
    send.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "120" } }));
    await expect(gateway.dispatch(request)).rejects.toThrow("429");
    expect(wait).toHaveBeenCalledTimes(1);
  });

  it("aborts timed-out requests and never exposes a raw fetch error or retries failures with unknown delivery", async () => {
    const { gateway, send, wait } = setup({ timeoutMs: 1 });
    send.mockImplementationOnce(async (_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error(`raw detail: ${credential}`)), { once: true });
    }));
    await expect(gateway.dispatch(request)).rejects.toMatchObject({ message: "Routine webhook request failed or timed out", reason: "timeout" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it("rejects missing or header-invalid credentials as ConfigurationError without exposing values", () => {
    expect(() => new RoutineWebhookGateway({ primary: { webhook } }, {}, { now: () => 0 }))
      .toThrow(ConfigurationError);
    expect(() => new RoutineWebhookGateway({ primary: { webhook } }, {}, { now: () => 0 }))
      .toThrow("Missing routine webhook secret");
    const badSecret = "synthetic-bad-secret\r\nX-Injected: 1";
    let caught: unknown;
    try {
      new RoutineWebhookGateway({ primary: { webhook } }, { [tokenEnv]: badSecret }, { now: () => 0 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigurationError);
    expect((caught as Error).message).toBe("Invalid routine webhook credential");
    expect((caught as Error).message).not.toContain("synthetic-bad-secret");
  });
});

it("keeps text mappings scalar and places author and reference metadata beside the route", async () => {
  const { gateway, send } = setup({ payload: { message: "text", context: "recent", conversation: "route", messageFormat: "text" } });
  const referencedMessage = { id: "prev", authorId: "bot", authorName: "Bot", isBot: true, excerpt: "Earlier" };
  const metadata = { id: request.message.id, authorId: "user", authorName: "Alex", referencedMessage };
  const history = [{ ...request.history[0], authorName: "Alex" }];
  await gateway.dispatch({ ...request, message: { ...request.message, ...metadata }, history });
  expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({
    text: "hello", recent: history, route: { ...request.conversation, messageMetadata: metadata },
  });
});

it("includes ordered messages[] for batched runs, preserves message compatibility, hashes all IDs, and avoids field collisions", async () => {
  const file = {
    id: "100000000000000002", filename: "shot.png", sizeBytes: 12, contentType: "image/png",
    url: "https://cdn.discordapp.com/attachments/100000000000000001/100000000000000002/shot.png",
  };
  const first = { ...request.message, id: "m1", authorName: "Alex", content: "first", createdAt: 100, attachments: [file] };
  const second = { ...request.message, id: "m2", authorName: "Alex", content: "second", createdAt: 200 };
  const batched = { ...request, message: second, messages: [first, second] };

  const obj = setup();
  await obj.gateway.dispatch(batched);
  await obj.gateway.dispatch({ ...request, message: second });
  const batchedBody = JSON.parse(String(obj.send.mock.calls[0][1]?.body));
  expect(batchedBody).toMatchObject({
    message: { id: "m2", authorId: "user", authorName: "Alex", content: "second", createdAt: 200 },
    messages: [
      { id: "m1", authorId: "user", authorName: "Alex", content: "first", createdAt: 100, attachments: [file] },
      { id: "m2", authorId: "user", authorName: "Alex", content: "second", createdAt: 200 },
    ],
  });
  expect(batchedBody).not.toHaveProperty("attachments");
  const batchedKey = new Headers(obj.send.mock.calls[0][1]?.headers).get("idempotency-key");
  const singleKey = new Headers(obj.send.mock.calls[1][1]?.headers).get("idempotency-key");
  expect(batchedKey).toMatch(/^[a-f0-9]{64}$/);
  expect(batchedKey).not.toBe(singleKey);

  const colliding = setup({
    payload: { message: "messages", context: "history", conversation: "route", messageFormat: "text" },
  });
  await colliding.gateway.dispatch(batched);
  expect(JSON.parse(String(colliding.send.mock.calls[0][1]?.body))).toEqual({
    messages: "second",
    _messages: [
      { id: "m1", authorId: "user", authorName: "Alex", content: "first", createdAt: 100, attachments: [file] },
      { id: "m2", authorId: "user", authorName: "Alex", content: "second", createdAt: 200 },
    ],
    history: request.history,
    route: { ...request.conversation, messageMetadata: { id: "m2", authorId: "user", authorName: "Alex" } },
  });
});
