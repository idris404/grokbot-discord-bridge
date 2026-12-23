import { createInviteUrl } from "../adapters/discord/invite-url.js";

try {
  console.log(createInviteUrl(process.argv[2] ?? process.env.DISCORD_APPLICATION_ID));
} catch {
  console.error("Provide a valid Discord application ID as the first argument or DISCORD_APPLICATION_ID.");
  process.exitCode = 1;
}
