import { REST, Routes } from "discord.js";
import { discordIdSchema, parseBridgeEnv } from "../adapters/config/bridge-config.js";
import { ConfigurationError } from "../adapters/config/configuration-error.js";
import { extractEnvFileArgs, loadEnvOverlay, resolveEnvFileSpecs } from "../adapters/config/env-file.js";
import { buildSlashCommands } from "../adapters/discord/slash-commands.js";

try {
  const { envFiles, rest: args } = extractEnvFileArgs(process.argv.slice(2));
  if (args.length > 1) {
    throw new ConfigurationError("Usage: register-commands [--env-file PATH] [appId]");
  }
  const { specs, explicit } = resolveEnvFileSpecs({ cliEnvFiles: envFiles, execArgv: process.execArgv });
  const { env } = loadEnvOverlay(process.env, explicit ? { envFiles: specs } : {});
  const { DISCORD_BOT_TOKEN } = parseBridgeEnv(env);
  const applicationId = discordIdSchema.parse(args[0] ?? env.DISCORD_APPLICATION_ID);
  const rest = new REST({ version: "10" }).setToken(DISCORD_BOT_TOKEN);
  const commands = buildSlashCommands();
  for (const command of commands) await rest.post(Routes.applicationCommands(applicationId), { body: command.toJSON() });
  console.log(`Registered ${commands.length} Discord commands.`);
} catch (error) {
  console.error(error instanceof ConfigurationError
    ? error.message
    : "Command registration failed. Check DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN, and Discord access.");
  process.exitCode = 1;
}
