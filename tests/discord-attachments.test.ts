import { AttachmentBuilder, ChannelType, Client, Collection, Events, MessageType, type ClientEvents, type DMChannel } from "discord.js";
import { expect, it, vi } from "vitest";
import { DiscordGateway } from "../src/adapters/discord/discord-gateway.js";
import type { InboundMessage } from "../src/domain/index.js";

it("extracts safe metadata from partial DM events and sends multipart files to a resolved DM", async () => {
  const discord = new DiscordGateway();
  const token = "synthetic-token";
  const userId = "100000000000000001";
  const channelId = "100000000000000002";
  const fileId = "100000000000000003";
  const url = `https://cdn.discordapp.com/attachments/${channelId}/${fileId}/note.txt?hm=synthetic`;
  const send = vi.fn<(options: unknown) => Promise<void>>().mockResolvedValue();
  const received = vi.fn<(message: InboundMessage) => Promise<void>>().mockResolvedValue();
  const onError = vi.fn();
  const ready = vi.spyOn(Client.prototype, "isReady").mockReturnValue(true);
  const login = vi.spyOn(Client.prototype, "login").mockImplementation(async function (this: Client) {
    Object.defineProperty(this, "application", { value: { commands: { create: async () => {} } } });
    return token;
  });

  try {
    await discord.connect(token, received, onError, {
      ask: { execute: async () => "ignored" }, remind: { execute: async () => ({ state: "ignored" }) },
      rotate: { execute: async () => "denied" }, status: { execute: async () => ({ state: "denied" }) },
    });
    const client = login.mock.contexts[0] as Client;
    client.emit(Events.MessageCreate, {
      id: "100000000000000004", channelId, type: MessageType.Reply, reference: { channelId, messageId: "previous" }, content: "", createdTimestamp: 0,
      channel: { type: ChannelType.DM, isThread: () => false },
      author: { id: userId, username: "user", bot: false }, system: false, webhookId: null,
      attachments: new Collection([
        [fileId, { id: fileId, name: "../note.txt", size: 2, url, contentType: "text/plain" }],
        ["unsafe", { id: "unsafe", name: "unsafe.txt", size: 1, url: "https://example.invalid/file", contentType: null }],
      ]),
    } as unknown as ClientEvents[Events.MessageCreate][0]);
    expect(received).toHaveBeenCalledWith(expect.objectContaining({
      location: { kind: "dm", channelId, userId },
      mentionsBot: false, referenceId: "previous", authorName: "user",
      attachments: [{ id: fileId, filename: "note.txt", url, sizeBytes: 2, contentType: "text/plain" }],
    }));

    const channel = {
      id: channelId, type: ChannelType.DM, recipientId: userId, send,
      isTextBased: () => true, isSendable: () => true,
    } as unknown as DMChannel;
    const createDm = vi.spyOn(client.users, "createDM").mockResolvedValue(channel);
    vi.spyOn(client.channels, "fetch").mockResolvedValue(channel);
    Object.defineProperty(client, "user", { value: { id: "self" }, configurable: true });
    const author = { id: "self", bot: true, username: "Bridge" };
    const previous = { author, webhookId: null, id: "previous", createdTimestamp: 0, content: "Hi" };
    const fetch = vi.fn().mockResolvedValueOnce(previous).mockResolvedValueOnce({ ...previous, webhookId: "webhook" });
    Object.assign(channel, { messages: { fetch } });
    const location = await discord.openDm(userId);
    expect(createDm).toHaveBeenCalledWith(userId);
    if (!location) throw new Error("Missing DM location");
    expect((await discord.fetchReference(location, "previous"))?.fromSelf).toBe(true);
    expect((await discord.fetchReference(location, "previous"))?.fromSelf).toBe(false);
    Object.defineProperty(client, "user", { value: null });
    await discord.sendFile(location, { filename: "note.txt", bytes: new Uint8Array([0, 255]) }, "caption");
    const [options] = send.mock.calls[0] as [{ content: string; files: AttachmentBuilder[] }];
    expect(options.content).toBe("caption");
    expect(options.files[0]).toBeInstanceOf(AttachmentBuilder);
    expect(options.files[0].name).toBe("note.txt");
    expect(options.files[0].attachment).toEqual(Buffer.from([0, 255]));
    expect(onError).not.toHaveBeenCalled();
  } finally {
    discord.close();
    ready.mockRestore();
    login.mockRestore();
  }
});
