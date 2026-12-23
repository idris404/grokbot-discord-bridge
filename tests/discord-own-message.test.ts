import { ChannelType, Client, type DMChannel } from "discord.js";
import { expect, it, vi } from "vitest";
import { DiscordGateway } from "../src/adapters/discord/discord-gateway.js";
import { MessageOwnershipError } from "../src/application/index.js";

it.each(["edit", "delete"])("checks the connected account and exact message before %s", async (operation) => {
  const discord = new DiscordGateway();
  const location = { kind: "dm", channelId: "dm", userId: "user" } as const;
  const edit = vi.fn();
  const remove = vi.fn();
  const own = {
    id: "message", channelId: "dm", author: { id: "self", bot: true },
    webhookId: null, system: false, edit, delete: remove,
  };
  const lookup = vi.fn();
  const channel = {
    id: "dm", type: ChannelType.DM, recipientId: "user", messages: { fetch: lookup },
    isTextBased: () => true, isSendable: () => true,
  } as unknown as DMChannel;
  vi.spyOn(Client.prototype, "isReady").mockReturnValue(true);
  const login = vi.spyOn(Client.prototype, "login").mockImplementation(async function (this: Client) {
    Object.defineProperty(this, "application", { value: { commands: { create: async () => {} } } });
    vi.spyOn(this.channels, "fetch").mockResolvedValue(channel);
    return "synthetic";
  });
  const act = () => operation === "edit"
    ? discord.editOwnMessage(location, own.id, "@everyone correction")
    : discord.deleteOwnMessage(location, own.id);
  try {
    await discord.connect("synthetic", async () => {}, vi.fn(), {
      ask: { execute: async () => "ignored" }, remind: { execute: async () => ({ state: "ignored" }) },
      rotate: { execute: async () => "denied" }, status: { execute: async () => ({ state: "denied" }) },
    });
    const client = login.mock.contexts[0] as Client;
    lookup.mockResolvedValueOnce(own);
    await expect(act()).rejects.toBeInstanceOf(MessageOwnershipError);
    Object.defineProperty(client, "user", { value: { id: "self" }, configurable: true });
    for (const change of [
      { author: { id: "user", bot: false } }, { author: { id: "another", bot: true } },
      { webhookId: "webhook" }, { system: true }, { channelId: "other" }, { id: "other" },
    ]) {
      lookup.mockResolvedValueOnce({ ...own, ...change });
      await expect(act()).rejects.toBeInstanceOf(MessageOwnershipError);
    }
    lookup.mockRejectedValueOnce(new Error("Deleted"));
    await expect(act()).rejects.toBeInstanceOf(MessageOwnershipError);
    expect(edit).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    lookup.mockResolvedValueOnce(own);
    await act();
    expect(lookup).toHaveBeenLastCalledWith({ message: own.id, force: true, cache: false });
    if (operation === "edit") {
      expect(edit).toHaveBeenCalledExactlyOnceWith({
        content: "@everyone correction", allowedMentions: { parse: [], repliedUser: false },
      });
      expect(remove).not.toHaveBeenCalled();
    } else {
      expect(remove).toHaveBeenCalledTimes(1);
      expect(edit).not.toHaveBeenCalled();
    }
    Object.defineProperty(client, "user", { value: null });
  } finally {
    discord.close();
    vi.restoreAllMocks();
  }
});
