import { ApplicationIntegrationType, InteractionContextType, SlashCommandBuilder } from "discord.js";

function command(name: string, description: string) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM);
}

export function buildSlashCommands() {
  return [
    command("ask", "Send a prompt to Grok Bot")
      .addStringOption((option) => option.setName("prompt").setDescription("Prompt to send").setRequired(true).setMaxLength(2_000))
      .addStringOption((option) => option.setName("bot").setDescription("Configured bot name").setMaxLength(64)),
    command("remind", "Request a reminder from Grok Bot")
      .addStringOption((option) => option.setName("when").setDescription("For example, in 10 minutes or an ISO timestamp").setRequired(true).setMaxLength(64))
      .addStringOption((option) => option.setName("message").setDescription("Reminder text").setRequired(true).setMaxLength(2_000))
      .addStringOption((option) => option.setName("bot").setDescription("Configured bot name").setMaxLength(64)),
    command("new", "Start a new Grok conversation"),
    command("status", "Show the bridge route, conversation and hourly budget"),
  ];
}
