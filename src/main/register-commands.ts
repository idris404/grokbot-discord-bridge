import { REST, Routes } from "discord.js";
import { discordIdSchema, parseBridgeEnv } from "../adapters/config/bridge-config.js";
import { buildSlashCommands } from "../adapters/discord/slash-commands.js";

try {
  const { DISCORD_BOT_TOKEN } = parseBridgeEnv(process.env);
  const applicationId = discordIdSchema.parse(process.argv[2] ?? process.env.DISCORD_APPLICATION_ID);
  const rest = new REST({ version: "10" }).setToken(DISCORD_BOT_TOKEN);
  const commands = buildSlashCommands();
  for (const command of commands) await rest.post(Routes.applicationCommands(applicationId), { body: command.toJSON() });
  console.log(`Registered ${commands.length} Discord commands.`);
} catch {
  console.error("Command registration failed. Check DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN, and Discord access.");
  process.exitCode = 1;
}
