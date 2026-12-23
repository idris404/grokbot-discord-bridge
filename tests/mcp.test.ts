import { once } from "node:events";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it, vi } from "vitest";
import { parseMcpEnv } from "../src/adapters/config/mcp-config.js";
import { InMemoryConversationRepository } from "../src/adapters/in-memory/conversation-repository.js";
import { createMcpApp } from "../src/adapters/mcp/http-server.js";
import {
  AddReactionUseCase, ApproveDmPairingUseCase, AuthorizeOutboundTarget, dmPairingApprovalLockedMessage,
  MessageOwnershipError, FetchAttachmentUseCase, FetchHistoryUseCase, ManageOwnMessageUseCase, SendFileUseCase, SendProactiveMessageUseCase, SendReplyUseCase, TriggerTypingUseCase,
} from "../src/application/index.js";
import { dmPairingApprovalMaxFailures, maxOutboundFileBytes } from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const token = "synthetic-mcp-test-token-for-local-tests";
const channelId = "100000000000000001";
const messageId = "100000000000000002";
const blockedId = "100000000000000003";
const userId = "100000000000000004";

function setup(allowedIps?: readonly string[]) {
  let now = 1_000;
  const clock = { now: () => now };
  const chat = new FakeChatPlatform();
  chat.locations.set(channelId, { kind: "dm", channelId, userId });
  chat.dmChannels.set(userId, { kind: "dm", channelId, userId });
  chat.locations.set(blockedId, { kind: "dm", channelId: blockedId, userId: "blocked" });
  const conversations = new InMemoryConversationRepository();
  const access = new AuthorizeOutboundTarget(chat, conversations, { dmUserIds: [userId], guilds: {} });
  const app = createMcpApp({ bearerToken: token, allowedIps }, {
    reply: new SendReplyUseCase(chat, access),
    send: new SendProactiveMessageUseCase(chat, access),
    sendFile: new SendFileUseCase(chat, access),
    ownMessage: new ManageOwnMessageUseCase(chat, access),
    fetchAttachment: new FetchAttachmentUseCase(chat, access),
    history: new FetchHistoryUseCase(chat, access),
    typing: new TriggerTypingUseCase(chat, access),
    react: new AddReactionUseCase(chat, access),
    approvePairing: new ApproveDmPairingUseCase(conversations, clock),
  });
  return { app, chat, conversations, setNow: (value: number) => { now = value; } };
}

async function serveLocally(app: ReturnType<typeof setup>["app"], test: (url: URL) => Promise<void>) {
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    if (!server.listening) await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTP address");
    await test(new URL(`http://127.0.0.1:${address.port}/mcp`));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function rpc(auth?: string, headers: HeadersInit = {}): RequestInit {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("accept", "application/json, text/event-stream");
  requestHeaders.set("content-type", "application/json");
  if (auth !== undefined) requestHeaders.set("authorization", auth);
  return {
    method: "POST",
    headers: requestHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  };
}

describe("MCP HTTP access", () => {
  it("serves a minimal public health response", async () => {
    const { app } = setup();
    expect(await (await app.request("/healthz")).json()).toEqual({ ok: true });
  });

  it.each([undefined, "", "Bearer ", "Bearer bad", "wrong-raw-token", `Basic ${token}`, `Bearer ${token}, extra`])(
    "rejects missing or invalid authorization: %s", async (auth) => {
      const { app } = setup();
      const response = await app.request("/mcp", rpc(auth));
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
    },
  );

  it.each([token, `Bearer ${token}`, `bearer ${token}`])("accepts valid authorization: %s", async (authorization) => {
    const { app } = setup();
    expect((await app.request("/mcp", rpc(authorization))).status).toBe(200);
  });

  it("rejects an unlisted Origin", async () => {
    const { app } = setup();
    expect((await app.request("/mcp", rpc(`Bearer ${token}`, { origin: "https://example.invalid" }))).status).toBe(403);
  });

  it("allows a listed peer address over actual loopback HTTP", async () => {
    await serveLocally(setup(["127.0.0.1"]).app, async (url) => {
      expect((await fetch(url, rpc(`Bearer ${token}`))).status).toBe(200);
    });
  });

  it("denies missing or unlisted peer addresses even with a forwarded address header", async () => {
    const { app } = setup(["192.0.2.1"]);
    const request = rpc(`Bearer ${token}`, { "x-forwarded-for": "192.0.2.1" });
    expect((await app.request("/mcp", request)).status).toBe(403);
    await serveLocally(app, async (url) => {
      expect((await fetch(url, request)).status).toBe(403);
    });
  });

  it("rejects malformed or explicitly empty IP configuration", () => {
    expect(() => parseMcpEnv({ MCP_BEARER_TOKEN: token, MCP_ALLOWED_IPS: "" })).toThrow("MCP_ALLOWED_IPS");
    expect(() => parseMcpEnv({ MCP_BEARER_TOKEN: token, MCP_ALLOWED_IPS: "host.invalid" })).toThrow("MCP_ALLOWED_IPS");
  });
});

it("executes all Discord tools over MCP Streamable HTTP against fake ports", async () => {
  const { app, chat } = setup();
  chat.history = [{ id: messageId, authorId: "allowed", content: "history", createdAt: 0 }];
  await serveLocally(app, async (url) => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
      const catalog = await client.listTools();
      expect(catalog.tools.map(({ name }) => name).sort()).toEqual([
        "discord_approve_pairing", "discord_delete_message", "discord_edit_message",
        "discord_fetch_attachment", "discord_history", "discord_react", "discord_reply",
        "discord_send", "discord_send_file", "discord_typing",
      ]);
      for (const [name, args] of [
        ["discord_reply", { messageId, content: "reply" }],
        ["discord_send", { content: "proactive" }],
        ["discord_typing", {}],
        ["discord_history", { limit: 3 }],
        ["discord_react", { messageId, emoji: "👍" }],
      ] as const) {
        const result = await client.callTool({ name, arguments: { channelId, ...args } });
        expect(result.isError).toBeUndefined();
        if (name === "discord_history") {
          expect(result.content).toEqual([{ type: "text", text: JSON.stringify(chat.history) }]);
        }
      }
      const denied = await client.callTool({ name: "discord_send", arguments: { channelId: blockedId, content: "blocked" } });
      expect(denied.isError).toBe(true);
      expect(chat.calls.filter(({ action }) => action !== "resolve").map(({ action }) => action))
        .toEqual(["send", "send", "typing", "history", "react"]);
    } finally {
      await client.close();
    }
  });
});

it("accepts optional replyToMessageId and still supports conversation-only and legacy messageId calls", async () => {
  const { app, chat, conversations } = setup();
  const key = "test-key";
  await conversations.getOrCreate(key, async () => ({
    key, conversationId: "test-id", botId: "test-bot", userId, target: { kind: "dm", channelId, userId },
  }));
  await serveLocally(app, async (url) => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      for (const reference of [{ replyToMessageId: messageId }, {}, { messageId }]) {
        const response = await client.callTool({
          name: "discord_reply", arguments: { channelId, conversationKey: key, content: "hello", ...reference },
        });
        expect(response.isError).toBeUndefined();
      }
      expect(chat.calls.filter(({ action }) => action === "send")).toEqual(
        [messageId, undefined, messageId].map((replyToMessageId) => ({
          action: "send", channelId, value: { content: "hello", replyToMessageId },
        })),
      );
    } finally {
      await client.close();
    }
  });
});

it("sends a proactive DM and uploads files using either MCP target form", async () => {
  const { app, chat } = setup();
  await serveLocally(app, async (url) => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      const sent = await client.callTool({ name: "discord_send", arguments: { userId, content: "a reminder" } });
      expect(sent.isError).toBeUndefined();
      for (const target of [{ userId }, { channelId }]) {
        const uploaded = await client.callTool({ name: "discord_send_file", arguments: {
          ...target, base64: "AP8=", filename: "../sample.bin", caption: "hi",
        } });
        expect(uploaded.isError).toBeUndefined();
      }

      for (const args of [
        { userId, channelId, base64: "AP8=" },
        { userId, base64: "not base64!" },
        { userId: blockedId, base64: "AP8=" },
        { base64: "AP8=" },
      ]) {
        const denied = await client.callTool({
          name: "discord_send_file", arguments: { ...args, filename: "sample.bin" },
        });
        expect(denied.isError).toBe(true);
      }
      const invalid = await client.callTool({ name: "discord_send", arguments: { userId, channelId, content: "blocked" } });
      expect(invalid.isError).toBe(true);

      expect(chat.calls.map(({ action }) => action)).toEqual(["open-dm", "send", "open-dm", "file", "resolve", "file"]);
      expect(chat.calls.at(-1)).toMatchObject({
        action: "file", channelId,
        value: { file: { filename: "sample.bin" }, content: "hi" },
      });
      const work = chat.calls.at(-1)?.value as { file: { bytes: Uint8Array } };
      expect([...work.file.bytes]).toEqual([0, 255]);
    } finally {
      await client.close();
    }
  });
});

it("accepts an 8 MiB file through MCP HTTP and rejects a decoded payload one byte larger", async () => {
  const { app, chat } = setup();
  await serveLocally(app, async (url) => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      for (const size of [maxOutboundFileBytes, maxOutboundFileBytes + 1]) {
        const result = await client.callTool({ name: "discord_send_file", arguments: {
          channelId, filename: "boundary.bin", base64: Buffer.alloc(size).toString("base64"),
        } });
        expect(Boolean(result.isError)).toBe(size > maxOutboundFileBytes);
      }
      const uploads = chat.calls.filter(({ action }) => action === "file");
      expect(uploads).toHaveLength(1);
      const upload = uploads[0].value as { file: { bytes: Uint8Array } };
      expect(upload.file.bytes.byteLength).toBe(maxOutboundFileBytes);
    } finally {
      await client.close();
    }
  });
});

it("approves a valid DM pairing code over MCP and enables DM delivery while rejecting invalid or expired codes", async () => {
  const { app, chat, conversations, setNow } = setup();
  const pairedUserId = "100000000000000009";
  const pairedChannelId = "100000000000000010";
  chat.locations.set(pairedChannelId, { kind: "dm", channelId: pairedChannelId, userId: pairedUserId });
  chat.dmChannels.set(pairedUserId, { kind: "dm", channelId: pairedChannelId, userId: pairedUserId });
  conversations.saveDmPairingCode(pairedUserId, 1_000, 601_000, () => "AB23CD");
  conversations.saveDmPairingCode("100000000000000011", 500, 900, () => "EXPIRE");

  await serveLocally(app, async (url) => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      const before = await client.callTool({
        name: "discord_send", arguments: { userId: pairedUserId, content: "before approval" },
      });
      expect(before.isError).toBe(true);
      const beforeFile = await client.callTool({
        name: "discord_send_file", arguments: { userId: pairedUserId, filename: "note.txt", base64: "AP8=" },
      });
      expect(beforeFile.isError).toBe(true);

      await conversations.getOrCreate("unpaired-dm-key", async () => ({
        key: "unpaired-dm-key",
        conversationId: "unpaired-conv",
        botId: "test-bot",
        userId: pairedUserId,
        target: { kind: "dm", channelId: pairedChannelId, userId: pairedUserId },
      }));
      const beforeReply = await client.callTool({
        name: "discord_reply",
        arguments: { channelId: pairedChannelId, conversationKey: "unpaired-dm-key", content: "blocked reply" },
      });
      expect(beforeReply.isError).toBe(true);

      const unauthenticatedCall = await fetch(url, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "discord_approve_pairing", arguments: { code: "AB23CD" } },
        }),
      });
      expect(unauthenticatedCall.status).toBe(401);
      expect(conversations.isDmUserAllowed(pairedUserId)).toBe(false);

      setNow(2_000);
      const expired = await client.callTool({ name: "discord_approve_pairing", arguments: { code: "EXPIRE" } });
      expect(expired).toMatchObject({ isError: true, content: [{ type: "text", text: "DM pairing code has expired" }] });

      const invalid = await client.callTool({ name: "discord_approve_pairing", arguments: { code: "ZZZZZZ" } });
      expect(invalid).toMatchObject({ isError: true, content: [{ type: "text", text: "Invalid DM pairing code" }] });

      const approved = await client.callTool({ name: "discord_approve_pairing", arguments: { code: "ab23cd" } });
      expect(approved.isError).toBeUndefined();
      expect(approved.content).toEqual([{ type: "text", text: JSON.stringify({ userId: pairedUserId, approvedAt: 2_000 }) }]);

      const reused = await client.callTool({ name: "discord_approve_pairing", arguments: { code: "AB23CD" } });
      expect(reused).toMatchObject({ isError: true, content: [{ type: "text", text: "Invalid DM pairing code" }] });

      const after = await client.callTool({
        name: "discord_send", arguments: { userId: pairedUserId, content: "welcome" },
      });
      expect(after.isError).toBeUndefined();
      const afterFile = await client.callTool({
        name: "discord_send_file", arguments: { userId: pairedUserId, filename: "note.txt", base64: "AP8=" },
      });
      expect(afterFile.isError).toBeUndefined();
      const afterReply = await client.callTool({
        name: "discord_reply",
        arguments: { channelId: pairedChannelId, conversationKey: "unpaired-dm-key", content: "allowed reply" },
      });
      expect(afterReply.isError).toBeUndefined();
      const staticUser = await client.callTool({
        name: "discord_send", arguments: { userId, content: "still allowed" },
      });
      expect(staticUser.isError).toBeUndefined();
    } finally {
      await client.close();
    }
  });
});

it("locks out discord_approve_pairing over MCP after repeated failed guesses even if a valid code follows", async () => {
  const { app, conversations } = setup();
  const targetUserId = "100000000000000019";
  conversations.saveDmPairingCode(targetUserId, 1_000, 601_000, () => "SAFE77");

  await serveLocally(app, async (url) => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      for (let attempt = 0; attempt < dmPairingApprovalMaxFailures; attempt++) {
        const failed = await client.callTool({
          name: "discord_approve_pairing",
          arguments: { code: `WRNG2${attempt + 2}` },
        });
        expect(failed).toMatchObject({ isError: true, content: [{ type: "text", text: "Invalid DM pairing code" }] });
      }
      const blockedValid = await client.callTool({
        name: "discord_approve_pairing",
        arguments: { code: "SAFE77" },
      });
      expect(blockedValid).toMatchObject({
        isError: true,
        content: [{ type: "text", text: dmPairingApprovalLockedMessage }],
      });
      expect(conversations.isDmUserAllowed(targetUserId)).toBe(false);
    } finally {
      await client.close();
    }
  });
});

it("validates entire reply lists over MCP and keeps them scoped to an authorized conversation", async () => {
  const { app, chat, conversations } = setup();
  const key = "dm-key";
  await conversations.getOrCreate(key, async () => ({
    key, conversationId: "session", botId: "bot", userId, target: { kind: "dm", channelId, userId },
  }));
  await serveLocally(app, async (url) => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      const call = (args: Record<string, unknown>) => client.callTool({
        name: "discord_reply", arguments: { channelId, conversationKey: key, content: ["a", "b"], ...args },
      });
      for (const content of [[], ["ok", " "], ["ok", 1], ["ok", "x".repeat(2001)], Array(6).fill("a")]) {
        expect((await call({ content })).isError).toBe(true);
      }
      for (const args of [
        { channelId: blockedId }, { channelId: blockedId, conversationKey: undefined, messageId },
        { conversationKey: "unknown", messageId }, { conversationKey: undefined },
      ]) expect((await call(args)).isError).toBe(true);
      expect(chat.calls.some(({ action }) => action === "send")).toBe(false);
      expect((await call({ replyToMessageId: messageId, messageId: blockedId })).isError).toBeUndefined();
      expect((await call({ content: ["c"] })).isError).toBeUndefined();
      expect(chat.calls.filter(({ action }) => action === "send").map(({ value }) => value)).toEqual([
        { content: "a", replyToMessageId: messageId }, { content: "b" }, { content: "c" },
      ]);
    } finally {
      await client.close();
    }
  });
});

it("returns native MCP attachment content only after authorization and hides fetch failures", async () => {
  const { app, chat, conversations } = setup();
  const attachmentId = "100000000000000005";
  const guildChannel = "100000000000000006";
  chat.locations.set(guildChannel, { kind: "guild", channelId: guildChannel, guildId: "guild" });
  await conversations.getOrCreate("wrong", async () => ({
    key: "wrong", conversationId: "session", botId: "bot", userId: "blocked",
    target: { kind: "dm", channelId: blockedId, userId: "blocked" },
  }));
  const read = vi.spyOn(chat, "fetchAttachment");
  await serveLocally(app, async (url) => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      const call = (extra = {}) => client.callTool({
        name: "discord_fetch_attachment", arguments: { channelId, messageId, attachmentId, ...extra },
      });
      for (const args of [
        { channelId: blockedId }, { channelId: guildChannel }, { conversationKey: "unknown" },
        { conversationKey: "wrong" }, { attachmentId: "https://example.invalid" },
      ]) expect((await call(args)).isError).toBe(true);
      expect(read).not.toHaveBeenCalled();
      expect((await call()).content).toEqual([{ type: "text", text: "example" }]);
      expect(read).toHaveBeenCalledWith(chat.locations.get(channelId), messageId, attachmentId);
      chat.attachment = { type: "image", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) };
      expect((await call()).content).toEqual([{ type: "image", mimeType: "image/png", data: "AQID" }]);
      read.mockRejectedValueOnce(new Error("synthetic signed URL"));
      expect(await call()).toMatchObject({ isError: true, content: [{ type: "text", text: "Discord operation failed" }] });
    } finally {
      await client.close();
    }
  });
});

it("scopes edit and delete calls to authorized destinations and reports ownership refusal", async () => {
  const { app, chat, conversations } = setup();
  await conversations.getOrCreate("other", async () => ({
    key: "other", conversationId: "session", botId: "bot", userId: "blocked",
    target: { kind: "dm", channelId: blockedId, userId: "blocked" },
  }));
  await serveLocally(app, async (url) => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }));
      for (const action of ["edit", "delete"] as const) {
        const invoke = (extra = {}) => client.callTool({
          name: `discord_${action}_message`, arguments: {
            channelId, messageId, ...(action === "edit" ? { content: "corrected" } : {}), ...extra,
          },
        });
        const change = vi.spyOn(chat, action === "edit" ? "editOwnMessage" : "deleteOwnMessage");
        for (const args of [{ channelId: blockedId }, { conversationKey: "missing" }, { conversationKey: "other" }]) {
          expect((await invoke(args)).isError).toBe(true);
        }
        if (action === "edit") {
          for (const content of [" ", "x".repeat(2001), ["list"]]) expect((await invoke({ content })).isError).toBe(true);
        }
        expect(change).not.toHaveBeenCalled();
        change.mockRejectedValueOnce(new MessageOwnershipError());
        expect(await invoke()).toMatchObject({
          isError: true, content: [{ type: "text", text: expect.stringContaining("authored by this Discord bot") }],
        });
        expect((await invoke()).isError).toBeUndefined();
        expect(chat.calls.filter((call) => call.action === action)).toHaveLength(1);
      }
    } finally {
      await client.close();
    }
  });
});
