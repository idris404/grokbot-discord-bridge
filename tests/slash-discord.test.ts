import { MessageFlags, PermissionFlagsBits, type ChatInputCommandInteraction } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { createInviteUrl } from "../src/adapters/discord/invite-url.js";
import { buildSlashCommands } from "../src/adapters/discord/slash-commands.js";
import { handleSlashInteraction, type SlashCommandHandlers } from "../src/adapters/discord/slash-handler.js";

const location = { kind: "guild", guildId: "g", channelId: "channel" } as const;

describe("Discord slash commands", () => {
  it("declares the exact command and option names and required values", () => {
    const commands = buildSlashCommands().map((command) => command.toJSON());
    expect(commands.map(({ name }) => name)).toEqual(["ask", "remind", "new", "status"]);
    expect(commands[0].options?.map(({ name, required }) => [name, Boolean(required)])).toEqual([["prompt", true], ["bot", false]]);
    expect(commands[1].options?.map(({ name, required }) => [name, Boolean(required)])).toEqual([
      ["when", true], ["message", true], ["bot", false],
    ]);
    expect(commands[2].options).toEqual([]);
    expect(commands[3].options).toEqual([]);
  });

  it.each([
    ["ask", "Prompt sent to Grok Bot."],
    ["remind", "Reminder request sent to Grok Bot for <t:10:F>."],
    ["new", "Started a new Grok conversation."],
    ["status", "Hourly runs remaining: 199/200 for this routine, 299/300 globally"],
  ])("dispatches /%s through an ephemeral guild interaction", async (commandName, feedback) => {
    const ask = vi.fn<SlashCommandHandlers["ask"]["execute"]>().mockResolvedValue("dispatched");
    const remind = vi.fn<SlashCommandHandlers["remind"]["execute"]>().mockResolvedValue({ state: "dispatched", dueAt: 10_000 });
    const rotate = vi.fn<SlashCommandHandlers["rotate"]["execute"]>().mockResolvedValue("rotated");
    const status = vi.fn<SlashCommandHandlers["status"]["execute"]>().mockResolvedValue({
      state: "ready", botId: "bot", conversationId: "id",
      budget: { routineRemaining: 199, routineLimit: 200, globalRemaining: 299, globalLimit: 300 },
    });
    const deferReply = vi.fn(async () => {});
    const editReply = vi.fn(async () => {});
    const values: Record<string, string> = { prompt: "prompt text", message: "reminder", when: "in 10m", bot: "chosen" };
    const interaction = {
      commandName, id: "interaction", createdTimestamp: 0, inGuild: () => true,
      user: { id: "u", globalName: "Global" }, member: { nick: "Nick", roles: ["role"] }, deferReply, editReply,
      options: { getString: (name: string) => values[name] },
    } as unknown as ChatInputCommandInteraction;
    await handleSlashInteraction(interaction, async () => location, {
      ask: { execute: ask }, remind: { execute: remind }, rotate: { execute: rotate }, status: { execute: status },
    });
    expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(editReply).toHaveBeenCalledWith(expect.stringContaining(feedback));
    const input = { location, authorName: "Nick", userId: "u", roleIds: ["role"], interactionId: "interaction", createdAt: 0 };
    if (commandName === "ask") expect(ask).toHaveBeenCalledWith(input, "prompt text", "chosen");
    if (commandName === "remind") expect(remind).toHaveBeenCalledWith(input, "in 10m", "reminder", "chosen");
    if (commandName === "new") expect(rotate).toHaveBeenCalledWith(input);
    if (commandName === "status") expect(status).toHaveBeenCalledWith(input);
  });
});

describe("Discord invite URL", () => {
  it("uses the application ID, both install scopes and only the bridge permissions", () => {
    const id = "100000000000000001";
    const url = new URL(createInviteUrl(id));
    expect(url.origin + url.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe(id);
    expect(url.searchParams.get("scope")?.split(" ")).toEqual(["bot", "applications.commands"]);
    expect(BigInt(url.searchParams.get("permissions") ?? 0)).toEqual(
      PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory | PermissionFlagsBits.SendMessages
        | PermissionFlagsBits.SendMessagesInThreads | PermissionFlagsBits.CreatePublicThreads
        | PermissionFlagsBits.AddReactions | PermissionFlagsBits.AttachFiles,
    );
  });

  it.each([undefined, "fake", "https://example.invalid"])("rejects an invalid application ID (%s)", (id) => {
    expect(() => createInviteUrl(id)).toThrow("application ID");
  });
});
