import { ChannelManager, ChannelType, MessageFlagsBitField, type TextChannel } from "discord.js";
import { afterEach, expect, it, vi } from "vitest";
import { DiscordGateway } from "../src/adapters/discord/discord-gateway.js";
import { readAttachment } from "../src/adapters/discord/read-attachment.js";
import { maxInboundAttachmentBytes as limit } from "../src/domain/index.js";

const channelId = "100000000000000001";
const messageId = "100000000000000002";
const id = "100000000000000003";
const location = { kind: "guild", guildId: "guild", channelId } as const;
const url = `https://cdn.discordapp.com/attachments/${channelId}/${id}/note.txt?ex=fresh`;
const file = { id, filename: "note.txt", sizeBytes: 2, url, contentType: "text/plain" };
const download = vi.fn<typeof fetch>();
function mockDownload() {
  vi.stubGlobal("fetch", download);
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  download.mockReset();
});

it("refreshes the precise channel message and omits signed URLs from history markers", async () => {
  const gateway = new DiscordGateway();
  const message = {
    id: messageId, channelId, content: "Hi", author: { id: "author", username: "Alex" }, createdTimestamp: 0,
    attachments: [{ id, name: "../note.txt", size: 2, url, contentType: "text/plain" }],
  };
  const lookup = vi.fn().mockResolvedValueOnce([message]).mockResolvedValueOnce(message)
    .mockResolvedValueOnce({ ...message, channelId: "wrong" }).mockResolvedValueOnce({ ...message, id: "wrong" })
    .mockRejectedValueOnce(new Error("Deleted"));
  vi.spyOn(ChannelManager.prototype, "fetch").mockResolvedValue({
    id: channelId, type: ChannelType.GuildText, isThread: () => false,
    isTextBased: () => true, isSendable: () => true, messages: { fetch: lookup },
  } as unknown as TextChannel);
  mockDownload();
  download.mockResolvedValueOnce(new Response("hi"));
  try {
    expect((await gateway.fetchHistory(location, 1))[0].attachments).toEqual([
      { id, filename: "note.txt", contentType: "text/plain" },
    ]);
    expect(await gateway.fetchAttachment(location, messageId, id)).toEqual({ type: "text", text: "hi" });
    expect(lookup).toHaveBeenCalledWith({ message: messageId, force: true, cache: false });
    expect(download).toHaveBeenCalledWith(url, { signal: expect.any(AbortSignal), redirect: "error" });
    for (let i = 0; i < 3; i++) await expect(gateway.fetchAttachment(location, messageId, id)).rejects.toThrow();
    expect(download).toHaveBeenCalledTimes(1);
  } finally {
    gateway.close();
  }
});

it("refuses other hosts, other channels, absent IDs and oversized metadata before network access", async () => {
  mockDownload();
  for (const candidate of [
    { ...file, url: url.replace("cdn.discordapp.com", "cdn.discordapp.com.invalid") },
    { ...file, url: url.replace(channelId, messageId) }, { ...file, sizeBytes: limit + 1 },
  ]) await expect(readAttachment(channelId, [candidate], id)).rejects.toThrow();
  await expect(readAttachment(channelId, [file], messageId)).rejects.toThrow();
  expect(download).not.toHaveBeenCalled();
});

it("rejects redirects, excessive advertised and streamed sizes, and truncated bodies", async () => {
  mockDownload();
  download.mockResolvedValueOnce(Response.redirect("https://example.invalid"))
    .mockResolvedValueOnce(new Response("hi", { headers: { "content-length": String(limit + 1) } }))
    .mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(limit));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }))).mockResolvedValueOnce(new Response("x"));
  for (const sizeBytes of [2, 2, limit, 2]) {
    await expect(readAttachment(channelId, [{ ...file, sizeBytes }], id)).rejects.toThrow();
  }
  expect(download.mock.calls.every(([, options]) => options?.redirect === "error")).toBe(true);
});

it("reads an image and a full 8 MiB text file and rejects unsupported, mislabeled and binary files", async () => {
  mockDownload();
  const bytes = Buffer.from("89504e470d0a1a0a", "hex");
  const png = { ...file, contentType: "image/png", sizeBytes: bytes.length };
  download.mockResolvedValueOnce(new Response(bytes)).mockResolvedValueOnce(new Response("a".repeat(limit)))
    .mockResolvedValueOnce(new Response("notapng!")).mockResolvedValueOnce(new Response(new Uint8Array([0xff, 0])));
  expect(await readAttachment(channelId, [png], id)).toEqual({ type: "image", mimeType: "image/png", bytes });
  const result = await readAttachment(channelId, [{ ...file, sizeBytes: limit }], id);
  expect(result.type === "text" && result.text.length).toBe(limit);
  for (const candidate of [png, file, { ...file, contentType: "application/pdf" }]) {
    expect(await readAttachment(channelId, [candidate], id)).toEqual({ type: "text", text: "Unsupported attachment type." });
  }
  expect(download).toHaveBeenCalledTimes(4);
});

it("marks voice notes from Discord bit 13 and leaves ordinary audio unmarked in history", async () => {
  const gateway = new DiscordGateway();
  const messages = [0, 1 << 13, (1 << 13) | 4].map((flags, index) => ({
    id: String(index), channelId, content: "", author: { id: "author", username: "Alex" }, createdTimestamp: index,
    flags: new MessageFlagsBitField(flags),
    attachments: [{ id, name: "note.ogg", size: 2, url, contentType: "audio/ogg", duration: index === 1 ? null : 3.25 }],
  }));
  vi.spyOn(ChannelManager.prototype, "fetch").mockResolvedValue({
    id: channelId, type: ChannelType.GuildText, isThread: () => false,
    isTextBased: () => true, isSendable: () => true, messages: { fetch: async () => messages },
  } as unknown as TextChannel);
  try {
    const marker = { id, filename: "note.ogg", contentType: "audio/ogg" };
    const history = await gateway.fetchHistory(location, 3);
    expect(history.map((entry) => entry.attachments?.[0])).toEqual([
      marker, { ...marker, isVoiceMessage: true }, { ...marker, isVoiceMessage: true, durationSecs: 3.25 },
    ]);
  } finally {
    gateway.close();
  }
});
