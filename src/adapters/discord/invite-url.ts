import { PermissionFlagsBits } from "discord.js";
import { discordIdSchema } from "../config/bridge-config.js";
import { ConfigurationError } from "../config/configuration-error.js";
import { createDiscordSetupApi, isPlaceholderToken } from "./setup-api.js";

const permissions = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory
  | PermissionFlagsBits.SendMessages | PermissionFlagsBits.CreatePublicThreads
  | PermissionFlagsBits.SendMessagesInThreads | PermissionFlagsBits.AddReactions | PermissionFlagsBits.AttachFiles;

export function createInviteUrl(applicationId: string | undefined): string {
  const id = discordIdSchema.safeParse(applicationId?.trim());
  if (!id.success) throw new Error("Provide a Discord application ID as an argument or DISCORD_APPLICATION_ID");
  const url = new URL("https://discord.com/oauth2/authorize");
  url.searchParams.set("client_id", id.data);
  url.searchParams.set("scope", "bot applications.commands");
  url.searchParams.set("permissions", permissions.toString());
  return url.toString();
}

export async function resolveInviteUrl(
  explicitAppId: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  fetcher: typeof fetch,
): Promise<string> {
  if (explicitAppId !== undefined) {
    try {
      return createInviteUrl(explicitAppId);
    } catch {
      throw new ConfigurationError("Provide a valid Discord application ID as an argument or DISCORD_APPLICATION_ID.");
    }
  }
  if (env.DISCORD_APPLICATION_ID !== undefined && env.DISCORD_APPLICATION_ID.trim() !== "") {
    try {
      return createInviteUrl(env.DISCORD_APPLICATION_ID);
    } catch {
      throw new ConfigurationError("Provide a valid Discord application ID as an argument or DISCORD_APPLICATION_ID.");
    }
  }
  const token = env.DISCORD_BOT_TOKEN?.trim();
  if (!token) {
    throw new ConfigurationError("Provide a valid Discord application ID as an argument or DISCORD_APPLICATION_ID, or set DISCORD_BOT_TOKEN.");
  }
  if (isPlaceholderToken(token)) {
    throw new ConfigurationError("DISCORD_BOT_TOKEN is still set to an example placeholder. Replace it with your real Discord bot token, or provide a Discord application ID.");
  }
  if (/\s/.test(token)) {
    throw new ConfigurationError("DISCORD_BOT_TOKEN is invalid. Provide a valid Discord application ID as an argument or fix DISCORD_BOT_TOKEN.");
  }
  try {
    const { applicationId } = await createDiscordSetupApi(token, fetcher).application();
    return createInviteUrl(applicationId);
  } catch {
    throw new ConfigurationError("Could not derive the Discord application ID from DISCORD_BOT_TOKEN. Provide a valid Discord application ID as an argument or set DISCORD_APPLICATION_ID.");
  }
}
