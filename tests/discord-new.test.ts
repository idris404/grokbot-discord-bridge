import { ChannelType, Client, Events, InteractionContextType, MessageFlags, type ChatInputCommandInteraction } from "discord.js";
import { expect, it, vi } from "vitest";
import { buildSlashCommands } from "../src/adapters/discord/slash-commands.js";
import { DiscordGateway } from "../src/adapters/discord/discord-gateway.js";

it("registers /new and passes Discord identity and roles to the rotation use case", async () => {
  const discord = new DiscordGateway();
  const register = vi.fn<(input: ReturnType<typeof buildSlashCommands>[number]) => Promise<void>>().mockResolvedValue();
  const rotate = vi.fn(async () => "rotated" as const);
  const deferReply = vi.fn(async () => {});
  const editReply = vi.fn(async () => {});

  const ready = vi.spyOn(Client.prototype, "isReady").mockReturnValue(true);
  const login = vi.spyOn(Client.prototype, "login").mockImplementation(async function (this: Client) {
    Object.defineProperty(this, "application", { value: { commands: { create: register } } });
    return "synthetic-token";
  });

  try {
    await discord.connect("synthetic-token", async () => {}, () => {}, {
      ask: { execute: async () => "ignored" },
      remind: { execute: async () => ({ state: "ignored" }) },
      rotate: { execute: rotate },
      status: { execute: async () => ({ state: "denied" }) },
    });
    const commands = register.mock.calls.map(([command]) => command.toJSON());
    expect(commands.map(({ name }) => name)).toEqual(["ask", "remind", "new", "status"]);
    expect(commands[2].contexts).toEqual([InteractionContextType.Guild, InteractionContextType.BotDM]);

    const client = login.mock.contexts[0] as Client;
    client.emit(Events.InteractionCreate, {
      isChatInputCommand: () => true,
      commandName: "new",
      inGuild: () => true,
      deferReply,
      editReply,
      channelId: "channel",
      channel: { id: "channel", guildId: "guild", type: ChannelType.GuildText, isThread: () => false },
      member: { roles: ["member"] },
      user: { id: "user" },
    } as unknown as ChatInputCommandInteraction);

    await vi.waitFor(() => expect(editReply).toHaveBeenCalledWith("Started a new Grok conversation."));
    expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(rotate).toHaveBeenCalledWith(expect.objectContaining({
      location: { kind: "guild", guildId: "guild", channelId: "channel" },
      roleIds: ["member"],
      userId: "user",
    }));
  } finally {
    discord.close();
    ready.mockRestore();
    login.mockRestore();
  }
});
