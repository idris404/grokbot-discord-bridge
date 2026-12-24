import { resolve } from "node:path";
import { loadBridgeConfig, type RoutineWebhookConfig } from "../../adapters/config/bridge-config.js";
import { ConfigurationError } from "../../adapters/config/configuration-error.js";
import {
  bridgeEnvKeys, inspectEnvOverrides, loadEnvOverlay, type EnvFileSpec,
} from "../../adapters/config/env-file.js";
import { localMcpOrigin, parseMcpEnv, parseMcpListenEnv } from "../../adapters/config/mcp-config.js";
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

const mcpInitializeBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "grokbot-discord-bridge-doctor", version: "0.1.0" },
  },
});

function isSafeBearerEndpoint(rawUrl: string): boolean {
  const parsed = new URL(rawUrl);
  return parsed.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
}

function isValidMcpInitializeResult(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Record<string, unknown>;
  if (record.jsonrpc !== "2.0" || "error" in record) return false;
  const result = record.result;
  if (!result || typeof result !== "object") return false;
  const info = (result as Record<string, unknown>).serverInfo;
  return typeof (result as Record<string, unknown>).protocolVersion === "string" &&
    Boolean(info && typeof info === "object" && typeof (info as Record<string, unknown>).name === "string");
}

async function checkMcpInitialize(
  fetcher: typeof fetch,
  report: Report,
  label: string,
  url: string,
  bearerToken: string | undefined,
  hint: string,
) {
  if (!bearerToken) {
    report("FAIL", `${label} skipped`, "Set a valid MCP_BEARER_TOKEN in .env.");
    return;
  }
  if (!isSafeBearerEndpoint(url)) {
    report("FAIL", `${label} refused over cleartext HTTP`, "Use an HTTPS public URL (or loopback) before sending MCP_BEARER_TOKEN.");
    return;
  }

  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${bearerToken}`,
      },
      body: mcpInitializeBody,
    });
  } catch {
    report("FAIL", `${label} returned no response`, hint);
    return;
  }

  if (response.status !== 200) {
    await response.body?.cancel();
    report("FAIL", `${label} returned ${response.status}`, hint);
    return;
  }

  try {
    const raw = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    const jsonText = contentType.includes("text/event-stream")
      ? raw.split(/\r?\n/).find((line) => line.startsWith("data:"))?.slice(5).trim() ?? ""
      : raw;
    const payload: unknown = JSON.parse(jsonText);
    if (isValidMcpInitializeResult(payload)) {
      report("PASS", `${label} succeeded`);
    } else {
      report("FAIL", `${label} returned an invalid MCP initialize payload`, hint);
    }
  } catch {
    report("FAIL", `${label} returned an invalid MCP initialize payload`, hint);
  }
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
  if (status === undefined) {
    report("FAIL", `Webhook for ${botId} returned no response to HEAD`, "Check the routine URL, service availability, and network access.");
    return;
  }
  report("WARN", `Webhook for ${botId} responded to HEAD with ${status}`, "Reachable, delivery not verifiable.");
}

export interface DoctorOptions {
  envFile?: string;
  envFiles?: readonly EnvFileSpec[];
}

export async function runDoctor(
  inheritedEnv: Environment,
  fetcher: typeof fetch,
  print: (line: string) => void,
  publicUrl?: string,
  directory = ".",
  options: DoctorOptions = {},
) {
  const { env, fileValues, loadedFiles, explicit } = loadEnvOverlay(inheritedEnv, {
    directory,
    envFile: options.envFile,
    envFiles: options.envFiles,
  });
  let failed = false;
  const report: Report = (verdict, label, hint) => {
    if (verdict === "FAIL") failed = true;
    print(`[${verdict}] ${label}${hint ? ` — ${hint}` : ""}`);
  };

  const checkedKeys = new Set<string>();
  const envLabel = loadedFiles.length === 1 && loadedFiles[0] === resolve(directory, ".env") ? ".env" : "the env file";
  const reportEnvOverrides = (keys: Iterable<string>) => {
    if (!loadedFiles.length) return;
    const pending: string[] = [];
    for (const key of keys) {
      if (checkedKeys.has(key)) continue;
      checkedKeys.add(key);
      pending.push(key);
    }
    const { overridden, inheritedOnly } = inspectEnvOverrides(inheritedEnv, fileValues, pending);
    for (const key of overridden) {
      report("WARN", `${key} in the inherited environment is overridden by ${envLabel}`, `Unset ${key} in your shell if unintended.`);
    }
    for (const key of inheritedOnly) {
      report("WARN", `${key} is inherited from the process environment and not set in ${envLabel}`, `Set ${key} in ${envLabel} or unset it in your shell.`);
    }
  };

  reportEnvOverrides(bridgeEnvKeys);

  let config: BotsConfig | undefined;
  try {
    ({ config } = await loadBridgeConfig(env, directory));
    report("PASS", "Bridge configuration loaded");
    const customSecretKeys: string[] = [];
    for (const bot of Object.values(config.bots)) {
      if (bot.webhook.auth.type === "bearer" || bot.webhook.auth.type === "header") {
        customSecretKeys.push(bot.webhook.auth.tokenEnv);
      } else if (bot.webhook.auth.type === "hmac-sha256") {
        customSecretKeys.push(bot.webhook.auth.secretEnv);
      }
    }
    reportEnvOverrides(customSecretKeys);
  } catch (error) {
    report("FAIL", "Bridge configuration", error instanceof ConfigurationError ? error.message : "Check .env and the bots configuration file.");
  }

  let mcpConfig: ReturnType<typeof parseMcpEnv> | undefined;
  try {
    mcpConfig = parseMcpEnv(env);
    report("PASS", "MCP environment validated");
  } catch (error) {
    report("FAIL", "MCP environment", error instanceof ConfigurationError ? error.message : "Check the MCP settings in .env.");
  }

  await checkDiscord(env.DISCORD_BOT_TOKEN?.trim(), config, fetcher, report);

  try {
    const mcp = parseMcpListenEnv(env);
    const origin = localMcpOrigin(mcp);
    await checkStatus(fetcher, report, "Local /healthz", `${origin}/healthz`, 200, "Start the bridge and verify MCP_PORT.");
    await checkMcpInitialize(
      fetcher,
      report,
      "Local /mcp authenticated initialize",
      `${origin}/mcp`,
      mcpConfig?.MCP_BEARER_TOKEN,
      "Verify the running bridge uses the same MCP_BEARER_TOKEN, MCP_ALLOWED_IPS, and MCP_PORT.",
    );
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    report("WARN", "Local HTTP checks skipped", "Check the loopback address and MCP_PORT.");
  }

  const label = "Local MCP stdio initialize + tools/list";
  if (!mcpConfig) {
    report("WARN", `${label} skipped`, "Fix the MCP environment first.");
  } else {
    const { probeStdio } = await import("./doctor-stdio.js");
    const result = explicit
      ? await probeStdio(mcpConfig, directory, undefined, undefined, loadedFiles)
      : await probeStdio(mcpConfig, directory);
    if (result === "pass") report("PASS", `${label} found discord_reply`);
    else report("FAIL", `${label} ${result === "timeout" ? "timed out" : "failed"}`,
      "Check the CLI build, running bridge, loopback listener and MCP_BEARER_TOKEN.");
  }

  const publicInput = publicUrl ?? env.PUBLIC_BASE_URL?.trim();
  if (publicInput !== undefined && publicInput !== "") {
    try {
      const base = publicBaseUrl(publicInput);
      await checkStatus(fetcher, report, "Public /healthz", `${base}/healthz`, 200, "Check the tunnel URL and verify it forwards to the bridge.");
      await checkStatus(fetcher, report, "Public /mcp without authorization", `${base}/mcp`, 401, "Verify that the tunnel forwards /mcp and that the bridge rejects requests without a token.");
      await checkMcpInitialize(
        fetcher,
        report,
        "Public /mcp authenticated initialize",
        `${base}/mcp`,
        mcpConfig?.MCP_BEARER_TOKEN,
        "Verify that the public endpoint forwards POST /mcp and Authorization headers to this bridge.",
      );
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
