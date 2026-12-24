import { ConfigurationError } from "../adapters/config/configuration-error.js";
import { extractEnvFileArgs, loadEnvOverlay, resolveEnvFileSpecs } from "../adapters/config/env-file.js";
import { createInviteUrl } from "../adapters/discord/invite-url.js";

try {
  const { envFiles, rest: args } = extractEnvFileArgs(process.argv.slice(2));
  if (args.length > 1) {
    throw new ConfigurationError("Usage: invite-url [--env-file PATH] [appId]");
  }
  const { specs, explicit } = resolveEnvFileSpecs({ cliEnvFiles: envFiles, execArgv: process.execArgv });
  const { env } = loadEnvOverlay(process.env, explicit ? { envFiles: specs } : {});
  console.log(createInviteUrl(args[0] ?? env.DISCORD_APPLICATION_ID));
} catch (error) {
  console.error(error instanceof ConfigurationError
    ? error.message
    : "Provide a valid Discord application ID as the first argument or DISCORD_APPLICATION_ID.");
  process.exitCode = 1;
}
