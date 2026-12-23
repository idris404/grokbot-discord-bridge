import { PermissionFlagsBits } from "discord.js";
import { discordIdSchema } from "../config/bridge-config.js";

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
