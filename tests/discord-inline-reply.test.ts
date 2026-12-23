import { ChannelManager, ChannelType, type TextChannel } from "discord.js";
import { expect, it, vi } from "vitest";
import { DiscordGateway } from "../src/adapters/discord/discord-gateway.js";

it("sends a Discord message reference with the first chunk of an inline reply", async () => {
  const discord = new DiscordGateway();
  const send = vi.fn<(options: unknown) => Promise<void>>().mockResolvedValue();
  const channelId = "100000000000000001";
  const messageId = "100000000000000002";
  const guildId = "100000000000000003";
  const fetch = vi.spyOn(ChannelManager.prototype, "fetch").mockResolvedValue({
    id: channelId, guildId, type: ChannelType.GuildText, isThread: () => false,
    isTextBased: () => true, isSendable: () => true, send,
  } as unknown as TextChannel);

  try {
    await discord.sendMessage({ kind: "guild", channelId, guildId }, "x".repeat(2001), messageId);
    expect(fetch).toHaveBeenCalledWith(channelId);
    expect(send.mock.calls).toEqual([
      [{ content: "x".repeat(2000), reply: { messageReference: messageId, failIfNotExists: true } }],
      [{ content: "x", reply: undefined }],
    ]);
  } finally {
    fetch.mockRestore();
    discord.close();
  }
});
