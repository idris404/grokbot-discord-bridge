import { loadBridgeConfig, type RoutineWebhookConfig } from "../../adapters/config/bridge-config.js";
import { ConfigurationError } from "../../adapters/config/configuration-error.js";
import { parseMcpEnv, parseMcpListenEnv } from "../../adapters/config/mcp-config.js";
import {
  createDiscordSetupApi, isTextChannel, messageContentHint, missingChannelPermissions,
} from "../../adapters/discord/setup-api.js";
import { RoutineWebhookGateway } from "../../adapters/webhook/routine-webhook-gateway.js";
import { publicBaseUrl } from "./settings.js";

type Environment = Readonly<Record<string, string | undefined>>;
type BotsConfig = Awaited<ReturnType<typeof loadBridgeConfig>>["config"];
type Verdict = "PASS" | "WARN" | "FAIL";
type Report = (verdict: Verdict, label: string, hint?: string) => void;

async function responseStatus(fetcher: typeof fetch, url: string, method: "GET" | "HEAD") {
  try {
    const response = await fetcher(url, { method, redirect: "manual", signal: AbortSignal.timeout(5_000) });
    await response.body?.cancel();
    return response.status;
  } catch {
    return undefined;
  }
}

async function checkStatus(
  fetcher: typeof fetch, report: Report, label: string, url: string, expected: number, hint: string,
) {
  const status = await responseStatus(fetcher, url, "GET");
  if (status === expected) report("PASS", `${label} returned ${status}`);
  else report("FAIL", `${label} returned ${status ?? "no response"}`, hint);
}

async function checkDiscord(token: string | undefined, config: BotsConfig | undefined, fetcher: typeof fetch, report: Report) {
  if (!token || /\s/.test(token) || token.startsWith("replace-with-")) {
    report("FAIL", "Discord bot token is missing or invalid", "Set DISCORD_BOT_TOKEN in .env.");
    return;
  }
  const discord = createDiscordSetupApi(token, fetcher);
  let identity: Awaited<ReturnType<typeof discord.identity>>;
  try {
    identity = await discord.identity();
  } catch {
    report("FAIL", "Discord could not verify the bot token and application", "Check DISCORD_BOT_TOKEN and connectivity to Discord.");
    return;
  }
  report("PASS", "Discord bot token and application verified");
  if (identity.hasMessageContent) report("PASS", "Message Content Intent is enabled");
  else report("FAIL", "Message Content Intent is disabled", messageContentHint);

  if (!config) return;
  const guilds = Object.entries(config.allowlist.guilds);
  if (!config.allowlist.dmUserIds.length && !guilds.some(([, policy]) => policy.channelIds?.length !== 0)) {
    report("WARN", "The Discord allowlist contains no destinations", "Allowlist a guild and channel or a DM user.");
  }
  const threadMode = Object.values(config.bots).some((bot) => bot.replyMode === "thread");
  for (const [guildId, policy] of guilds) {
    let member: Awaited<ReturnType<typeof discord.member>>;
    try {
      member = await discord.member(guildId, identity.botId);
      report("PASS", `Bot is a member of guild ${guildId}`);
    } catch {
      report("FAIL", `Could not verify bot membership in guild ${guildId}`, "Check the guild ID and invite the bot to that server.");
      continue;
    }

    if (policy.channelIds?.length === 0) continue;
    try {
      const [roles, channels] = await Promise.all([discord.roles(guildId), discord.channels(guildId)]);
      const roleIds = new Set(roles.map(({ id }) => id));
      if (!roleIds.has(guildId) || member.roles.some((id) => !roleIds.has(id))) {
        report("FAIL", `Could not resolve the bot's roles in guild ${guildId}`, "Check the server roles and rerun doctor.");
        continue;
      }
      const channelIds = policy.channelIds === undefined || policy.channelIds === "*"
        ? channels.filter(isTextChannel).map(({ id }) => id)
        : policy.channelIds;
      for (const channelId of channelIds) {
        const channel = channels.find(({ id }) => id === channelId);
        if (!channel || !isTextChannel(channel) || !channel.permission_overwrites) {
          report("FAIL", `Could not inspect text channel ${channelId} in guild ${guildId}`, "Check its ID, type, and visibility to the bot.");
          continue;
        }
        const missing = missingChannelPermissions(guildId, identity.botId, member, roles, channel.permission_overwrites);
        if (!missing.length) {
          report("PASS", `Channel ${channelId} permissions are set`);
          continue;
        }
        const threadPermissions = new Set(["CreatePublicThreads", "SendMessagesInThreads"]);
        const required = missing.filter((name) => threadMode || !threadPermissions.has(name));
        report(
          required.length ? "FAIL" : "WARN",
          `Channel ${channelId} is missing ${missing.join(", ")}`,
          "Update the bot's role or channel permission overrides.",
        );
      }
    } catch {
      report("FAIL", `Could not inspect channel permissions in guild ${guildId}`, "Check Discord connectivity and the bot's access to the guild.");
    }
  }
}

async function checkWebhook(
  botId: string, webhook: RoutineWebhookConfig, env: Environment, fetcher: typeof fetch, report: Report,
) {
  try {
    new RoutineWebhookGateway({ [botId]: { webhook } }, env, { now: Date.now });
  } catch {
    report("FAIL", `Webhook credential for ${botId} is missing or invalid`, "Set the configured secret variable in .env.");
  }

  const status = await responseStatus(fetcher, webhook.url, "HEAD");
  if (status !== undefined && status >= 200 && status < 300) {
    report("PASS", `Webhook for ${botId} responded to HEAD with ${status}`);
  } else if (status !== undefined && ((status >= 300 && status < 400) || [400, 401, 403, 405, 501].includes(status))) {
    report("WARN", `Webhook for ${botId} responded to HEAD with ${status}`, "Confirm the webhook URL. This probe cannot verify routine delivery.");
  } else {
    report("FAIL", `Webhook for ${botId} returned ${status ?? "no response"} to HEAD`, "Check the routine URL, service availability, and network access.");
  }
}

export async function runDoctor(
  env: Environment, fetcher: typeof fetch, print: (line: string) => void, publicUrl?: string, directory = ".",
) {
  let failed = false;
  const report: Report = (verdict, label, hint) => {
    if (verdict === "FAIL") failed = true;
    print(`[${verdict}] ${label}${hint ? ` — ${hint}` : ""}`);
  };

  let config: BotsConfig | undefined;
  try {
    ({ config } = await loadBridgeConfig(env, directory));
    report("PASS", "Bridge configuration loaded");
  } catch (error) {
    report("FAIL", "Bridge configuration", error instanceof ConfigurationError ? error.message : "Check .env and the bots configuration file.");
  }

  try {
    parseMcpEnv(env);
    report("PASS", "MCP environment validated");
  } catch (error) {
    report("FAIL", "MCP environment", error instanceof ConfigurationError ? error.message : "Check the MCP settings in .env.");
  }

  await checkDiscord(env.DISCORD_BOT_TOKEN?.trim(), config, fetcher, report);

  try {
    const mcp = parseMcpListenEnv(env);
    const host = mcp.MCP_HOST === "::1" ? "[::1]" : "127.0.0.1";
    await checkStatus(fetcher, report, "Local /healthz", `http://${host}:${mcp.MCP_PORT}/healthz`, 200, "Start the bridge and verify MCP_PORT.");
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    report("WARN", "Local /healthz skipped", "Fix MCP_HOST and MCP_PORT to check the local listener.");
  }

  const publicInput = publicUrl ?? env.PUBLIC_BASE_URL?.trim();
  if (publicInput !== undefined && publicInput !== "") {
    try {
      const base = publicBaseUrl(publicInput);
      await checkStatus(fetcher, report, "Public /healthz", `${base}/healthz`, 200, "Check the tunnel URL and verify it forwards to the bridge.");
      await checkStatus(fetcher, report, "Public /mcp without authorization", `${base}/mcp`, 401, "Verify that the tunnel forwards /mcp and that the bridge rejects requests without a token.");
    } catch (error) {
      if (!(error instanceof ConfigurationError)) throw error;
      report("FAIL", "Public base URL", error.message);
    }
  } else {
    report("WARN", "Public checks skipped", "Set PUBLIC_BASE_URL or pass --public-url to check a tunnel.");
  }

  for (const [botId, bot] of Object.entries(config?.bots ?? {})) {
    await checkWebhook(botId, bot.webhook, env, fetcher, report);
  }
  return failed ? 1 : 0;
}
