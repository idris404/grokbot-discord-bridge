import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import example from "../bots.config.example.json";
import { loadBotsConfig, loadBridgeConfig, parseBotsConfig, parseBridgeEnv } from "../src/adapters/config/bridge-config.js";

describe("bridge configuration", () => {
  const guildId = "100000000000000002";
  const guildConfig = (policy: unknown) => ({
    ...example, allowlist: { ...example.allowlist, guilds: { [guildId]: policy } },
  });

  it.each([{}, { channelIds: "*" }, { channelIds: ["100000000000000003"] }, { channelIds: [] }])(
    "preserves the guild channel policy %j",
    (policy) => {
      expect(parseBotsConfig(guildConfig(policy)).allowlist.guilds[guildId]).toEqual(policy);
    },
  );

  it.each(["all", ["*"], null])("rejects invalid channel IDs %j", (channelIds) => {
    expect(() => parseBotsConfig(guildConfig({ channelIds }))).toThrow("Invalid bots configuration (allowlist)");
  });

  it("loads the placeholder example and validates its routes", async () => {
    const config = await loadBotsConfig("bots.config.example.json");
    expect(config.bots.primary.replyMode).toBe("inline");
    expect(config.routing.defaultBotId).toBe("primary");
  });

  it("defaults the optional recap limit and accepts zero", () => {
    expect(parseBotsConfig({ ...example, recapLimit: undefined }).recapLimit).toBe(10);
    expect(parseBotsConfig({ ...example, recapLimit: 0 }).recapLimit).toBe(0);
  });

  it.each([-1, 100, 1.5, "10"])("rejects an invalid JSON recap limit (%s)", (recapLimit) => {
    expect(() => parseBotsConfig({ ...example, recapLimit })).toThrow("(recapLimit)");
  });

  it("accepts a per-bot thread opt-in and rejects unknown reply modes", () => {
    const configWithMode = (replyMode: string) => ({
      ...example, bots: { ...example.bots, primary: { ...example.bots.primary, replyMode } },
    });
    expect(parseBotsConfig(configWithMode("thread")).bots.primary.replyMode).toBe("thread");
    expect(() => parseBotsConfig(configWithMode("unknown"))).toThrow("Invalid bots configuration (bots)");
  });

  it("requires a token other than the example placeholder and provides a default path", () => {
    expect(() => parseBridgeEnv({})).toThrow("DISCORD_BOT_TOKEN");
    expect(() => parseBridgeEnv({ DISCORD_BOT_TOKEN: "replace-with-discord-bot-token" })).toThrow("DISCORD_BOT_TOKEN");
    expect(parseBridgeEnv({ DISCORD_BOT_TOKEN: "synthetic-token" }).BOTS_CONFIG_PATH).toBe("bots.config.json");
  });

  it("rejects unknown route destinations and invalid Discord IDs", () => {
    expect(() => parseBotsConfig({ ...example, routing: { ...example.routing, defaultBotId: "unknown" } }))
      .toThrow("Invalid bots configuration (routing)");
    expect(() => parseBotsConfig({ ...example, allowlist: { dmUserIds: ["user"], guilds: {} } }))
      .toThrow("Invalid bots configuration (allowlist)");
  });

  it("rejects embedded webhook credentials and conflicting payload fields", () => {
    const primary = example.bots.primary;
    expect(() => parseBotsConfig({
      ...example,
      bots: { ...example.bots, primary: { webhook: { ...primary.webhook, url: "https://user:pass@example.invalid" } } },
    })).toThrow("Invalid bots configuration (bots)");
    expect(() => parseBotsConfig({
      ...example,
      bots: { ...example.bots, primary: { webhook: { ...primary.webhook, payload: { message: "x", context: "x", conversation: "y" } } } },
    })).toThrow("Invalid bots configuration (bots)");
  });
});

describe("environment-only single-bot configuration", () => {
  const env = {
    DISCORD_BOT_TOKEN: "synthetic-discord-token",
    ROUTINE_WEBHOOK_URL: "https://example.invalid/routine",
    ROUTINE_WEBHOOK_SECRET: "synthetic-webhook-secret",
  };
  const guild = "100000000000000002";
  const channel = "100000000000000003";
  const user = "100000000000000004";
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "grokbot-config-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("builds a primary route with inline replies and fail-closed allowlists", async () => {
    const { config } = await loadBridgeConfig(env, directory);
    expect(config.allowlist).toEqual({ guilds: {}, dmUserIds: [] });
    expect(config.routing).toEqual({ channels: {}, roles: {}, defaultBotId: "primary" });
    expect(Object.keys(config.bots)).toEqual(["primary"]);
    expect(config.bots.primary).toMatchObject({
      replyMode: "inline",
      webhook: {
        url: env.ROUTINE_WEBHOOK_URL,
        auth: { type: "bearer", tokenEnv: "ROUTINE_WEBHOOK_SECRET" },
        payload: { message: "message", context: "history", conversation: "conversation", messageFormat: "object" },
      },
    });
  });

  it("defaults guild history to 30 while preserving explicit JSON settings", async () => {
    expect((await loadBridgeConfig(env, directory)).config.historyLimit).toBe(30);
    expect(parseBotsConfig({ ...example, historyLimit: undefined }).historyLimit).toBe(30);
    expect(parseBotsConfig({ ...example, historyLimit: 10 }).historyLimit).toBe(10);
  });

  it("defaults the env-only recap limit and allows disabling it", async () => {
    expect((await loadBridgeConfig(env, directory)).config.recapLimit).toBe(10);
    expect((await loadBridgeConfig({ ...env, RECAP_LIMIT: "0" }, directory)).config.recapLimit).toBe(0);
  });

  it("accepts a singular channel wildcard while keeping plural precedence", async () => {
    const settings = { ...env, DISCORD_GUILD_ID: guild, DISCORD_CHANNEL_ID: "*" };
    expect((await loadBridgeConfig(settings, directory)).config.allowlist.guilds[guild]).toEqual({ channelIds: "*" });
    expect((await loadBridgeConfig({ ...settings, DISCORD_CHANNEL_IDS: channel }, directory)).config.allowlist.guilds[guild])
      .toEqual({ channelIds: [channel] });
    await expect(loadBridgeConfig({ ...settings, DISCORD_CHANNEL_IDS: "*" }, directory)).rejects.toThrow("DISCORD_CHANNEL_IDS");
  });

  it("supports singular allowlists and thread replies", async () => {
    const { config } = await loadBridgeConfig({
      ...env, DISCORD_GUILD_ID: guild, DISCORD_CHANNEL_ID: channel, DISCORD_DM_USER_ID: user,
      DISCORD_REPLY_MODE: "thread",
    }, directory);
    expect(config.allowlist).toEqual({ guilds: { [guild]: { channelIds: [channel] } }, dmUserIds: [user] });
    expect(config.bots.primary.replyMode).toBe("thread");
  });

  it("denies all guild channels when environment-only channel IDs are omitted", async () => {
    const { config } = await loadBridgeConfig({ ...env, DISCORD_GUILD_ID: guild }, directory);
    expect(config.allowlist.guilds[guild]).toEqual({ channelIds: [] });
  });

  it("uses trimmed plural lists in preference to singular values", async () => {
    const extra = "100000000000000005";
    const { config } = await loadBridgeConfig({
      ...env,
      DISCORD_GUILD_IDS: `${guild}, ${extra}`, DISCORD_GUILD_ID: "unused",
      DISCORD_CHANNEL_IDS: `${channel}, ${extra}`, DISCORD_CHANNEL_ID: "unused",
      DISCORD_DM_USER_IDS: `${user}, ${extra}`, DISCORD_DM_USER_ID: "unused",
    }, directory);
    expect(config.allowlist).toEqual({
      guilds: { [guild]: { channelIds: [channel, extra] }, [extra]: { channelIds: [channel, extra] } },
      dmUserIds: [user, extra],
    });
  });

  it("supports the Grok webhook aliases and prefers canonical values", async () => {
    const aliases = { GROK_WEBHOOK_URL: "https://example.invalid/alias", GROK_WEBHOOK_TOKEN: "synthetic-alias" };
    const fallback = await loadBridgeConfig({ DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN, ...aliases }, directory);
    expect(fallback.config.bots.primary.webhook).toMatchObject({
      url: aliases.GROK_WEBHOOK_URL, auth: { type: "bearer", tokenEnv: "GROK_WEBHOOK_TOKEN" },
    });
    const canonical = await loadBridgeConfig({ ...env, ...aliases }, directory);
    expect(canonical.config.bots.primary.webhook).toMatchObject({
      url: env.ROUTINE_WEBHOOK_URL, auth: { type: "bearer", tokenEnv: "ROUTINE_WEBHOOK_SECRET" },
    });
  });

  it.each([undefined, "custom.json"])("prefers an existing multi-bot JSON file (%s)", async (path) => {
    const multiBot = { ...example, bots: { ...example.bots, secondary: example.bots.primary } };
    await writeFile(join(directory, path ?? "bots.config.json"), JSON.stringify(multiBot));
    const { config } = await loadBridgeConfig({
      DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN, BOTS_CONFIG_PATH: path, DISCORD_REPLY_MODE: "invalid", RECAP_LIMIT: "invalid",
    }, directory);
    expect(config).toEqual(parseBotsConfig(multiBot));
  });

  it.each(["missing.json", "bots.config.json"])("rejects explicitly selected missing config %s", async (path) => {
    await expect(loadBridgeConfig({ ...env, BOTS_CONFIG_PATH: path }, directory))
      .rejects.toThrow("Bots configuration file not found. Check BOTS_CONFIG_PATH.");
  });

  it("rejects malformed existing JSON even if fallback settings are valid", async () => {
    await writeFile(join(directory, "bots.config.json"), "{");
    await expect(loadBridgeConfig(env, directory)).rejects.toThrow("Could not read the bots configuration as JSON");
  });

  it("names the required missing environment variables", async () => {
    await expect(loadBridgeConfig({}, directory)).rejects.toThrow("DISCORD_BOT_TOKEN");
    await expect(loadBridgeConfig({ DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN }, directory))
      .rejects.toThrow("(ROUTINE_WEBHOOK_URL, ROUTINE_WEBHOOK_SECRET)");
  });

  it.each([
    ["ROUTINE_WEBHOOK_URL", "http://example.invalid"],
    ["ROUTINE_WEBHOOK_SECRET", " "],
    ["ROUTINE_WEBHOOK_SECRET", "replace-with-webhook-token"],
    ["DISCORD_CHANNEL_IDS", `${channel},`],
    ["DISCORD_REPLY_MODE", "unknown"],
    ["RECAP_LIMIT", "100"],
  ])("rejects invalid %s without printing its value", async (key, value) => {
    await expect(loadBridgeConfig({ ...env, [key]: value }, directory))
      .rejects.toThrow(`(${key})`);
  });
});

it("defaults to 600 ms between reply bubbles and bounds overrides", () => {
  expect(parseBotsConfig(example).conversation.replyDelayMs).toBe(600);
  for (const replyDelayMs of [0, 5000]) {
    expect(parseBotsConfig({ ...example, conversation: { replyDelayMs } }).conversation.replyDelayMs).toBe(replyDelayMs);
  }
  for (const replyDelayMs of [-1, 0.5, 5001]) {
    expect(() => parseBotsConfig({ ...example, conversation: { replyDelayMs } })).toThrow("(conversation)");
  }
});

it("defaults conversation.burstWindowMs to 0 (off) and bounds overrides", () => {
  expect(parseBotsConfig(example).conversation.burstWindowMs).toBe(0);
  expect(parseBotsConfig({ ...example, conversation: undefined }).conversation.burstWindowMs).toBe(0);
  for (const burstWindowMs of [0, 1, 10_000]) {
    expect(parseBotsConfig({ ...example, conversation: { burstWindowMs } }).conversation.burstWindowMs).toBe(burstWindowMs);
  }
  for (const burstWindowMs of [-1, 0.5, 10_001, "1000"]) {
    expect(() => parseBotsConfig({ ...example, conversation: { burstWindowMs } })).toThrow("(conversation)");
  }
});

it("keeps the documented conversation defaults aligned with the parser", async () => {
  const guide = await readFile("docs/CONFIGURATION.md", "utf8");
  const section = guide.split("### Conversation settings")[1];
  const sample = JSON.parse(section.split("```json\n")[1].split("\n```")[0]);
  const defaults = parseBotsConfig({ ...example, conversation: undefined }).conversation;
  expect(sample.conversation).toStrictEqual(defaults);
  expect(parseBotsConfig({ ...example, ...sample }).conversation).toStrictEqual(defaults);
  expect(section).toContain("conversation.replyChannelIds");
});
