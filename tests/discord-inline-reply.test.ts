import { ChannelManager, ChannelType, DiscordAPIError, type TextChannel } from "discord.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthorizeOutboundTarget, SendReplyUseCase } from "../src/application/index.js";
import { InMemoryConversationRepository } from "../src/adapters/in-memory/conversation-repository.js";
import { DiscordGateway } from "../src/adapters/discord/discord-gateway.js";

const channelId = "100000000000000001";
const messageId = "100000000000000002";
const guildId = "100000000000000003";
const location = { kind: "guild", channelId, guildId } as const;
const reply = { messageReference: messageId, failIfNotExists: true };
const send = vi.fn<(options: unknown) => Promise<void>>();
let discord: DiscordGateway;

beforeEach(() => {
  discord = new DiscordGateway();
  send.mockReset().mockResolvedValue();
  vi.spyOn(ChannelManager.prototype, "fetch").mockResolvedValue({
    id: channelId, guildId, type: ChannelType.GuildText, isThread: () => false,
    isTextBased: () => true, isSendable: () => true, send,
  } as unknown as TextChannel);
});

afterEach(() => {
  vi.restoreAllMocks();
  discord.close();
});

function discordError(code: number, status: number, field?: string, detailCode?: string) {
  return new DiscordAPIError({
    code,
    message: "Synthetic Discord error",
    errors: field && detailCode ? { [field]: { _errors: [{ code: detailCode, message: "Synthetic field error" }] } } : undefined,
  }, code, status, "POST", `https://discord.example.invalid/channels/${channelId}/messages`, {
    json: undefined, files: undefined,
  });
}

it("sends a Discord message reference with the first chunk of an inline reply", async () => {
  await discord.sendMessage(location, "x".repeat(2001), messageId);
  expect(ChannelManager.prototype.fetch).toHaveBeenCalledWith(channelId);
  expect(send.mock.calls).toEqual([
    [{ content: "x".repeat(2000), reply }],
    [{ content: "x", reply: undefined }],
  ]);
});

it.each([
  ["unknown message (404)", discordError(10008, 404)],
  ["unknown message (400)", discordError(10008, 400)],
  ["unknown message reference", discordError(50035, 400, "message_reference", "MESSAGE_REFERENCE_UNKNOWN_MESSAGE")],
])("retries the first chunk without its reference on %s and sends the remaining chunks once", async (_label, error) => {
  send.mockRejectedValueOnce(error);

  await discord.sendMessage(location, "x".repeat(2001), messageId);

  expect(send.mock.calls).toEqual([
    [{ content: "x".repeat(2000), reply }],
    [{ content: "x".repeat(2000) }],
    [{ content: "x", reply: undefined }],
  ]);
});

it.each([
  ["invalid content", discordError(50035, 400, "content", "BASE_TYPE_BAD_LENGTH")],
  ["unrelated reference validation failure", discordError(50035, 400, "message_reference", "BASE_TYPE_REQUIRED")],
  ["forbidden send", discordError(10008, 403)],
])("propagates %s without retrying", async (_label, error) => {
  send.mockRejectedValueOnce(error);

  await expect(discord.sendMessage(location, "reply", messageId)).rejects.toBe(error);
  expect(send).toHaveBeenCalledExactlyOnceWith({ content: "reply", reply });
});

it("does not retry a later chunk without a reference", async () => {
  const error = discordError(10008, 404);
  send.mockResolvedValueOnce().mockRejectedValueOnce(error);

  await expect(discord.sendMessage(location, "x".repeat(2001), messageId)).rejects.toBe(error);
  expect(send).toHaveBeenCalledTimes(2);
});

it("uses nickname, global name and username in descending priority for history and references", async () => {
  const messages = ["Nick", "Global", "User"].map((_, index) => ({
    id: String(index), attachments: [], member: index === 0 ? { nickname: "Nick" } : null,
    author: { id: "author", username: "User", globalName: index < 2 ? "Global" : null, bot: true },
    content: "🌊".repeat(201), createdTimestamp: index,
  }));
  const fetch = vi.fn().mockResolvedValueOnce(messages).mockResolvedValueOnce(messages[0])
    .mockRejectedValueOnce(new Error("Deleted"));
  vi.mocked(ChannelManager.prototype.fetch).mockResolvedValue({
    id: channelId, guildId, type: ChannelType.GuildText, isThread: () => false,
    isTextBased: () => true, isSendable: () => true, messages: { fetch },
  } as unknown as TextChannel);
  expect((await discord.fetchHistory(location, 3)).map((item) => item.authorName)).toEqual(["Nick", "Global", "User"]);
  expect(await discord.fetchReference(location, "0")).toEqual({
    fromSelf: false, createdAt: 0,
    message: { id: "0", authorId: "author", authorName: "Nick", excerpt: "🌊".repeat(200), isBot: true },
  });
  expect(await discord.fetchReference(location, "deleted")).toBeUndefined();
});

it("falls back once for a deleted origin and leaves subsequent bubbles unreferenced", async () => {
  send.mockRejectedValueOnce(discordError(10008, 404));
  const authorize = new AuthorizeOutboundTarget(discord, new InMemoryConversationRepository(), {
    dmUserIds: [], guilds: { [guildId]: { channelIds: [channelId] } },
  });
  const delivery = new SendReplyUseCase(discord, authorize, undefined, undefined, 0);
  await delivery.execute({ channelId, messageId, content: ["one", "two"] });
  expect(send.mock.calls).toEqual([
    [{ content: "one", reply }], [{ content: "one" }], [{ content: "two", reply: undefined }],
  ]);
});
