import { ConfigurationError } from "../adapters/config/configuration-error.js";
import { resolveInviteUrl } from "../adapters/discord/invite-url.js";

try {
  console.log(await resolveInviteUrl(process.argv[2], process.env, fetch));
} catch (error) {
  console.error(error instanceof ConfigurationError
    ? error.message
    : "Provide a valid Discord application ID as the first argument or DISCORD_APPLICATION_ID.");
  process.exitCode = 1;
}
