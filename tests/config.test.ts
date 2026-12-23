import { describe, expect, it } from "vitest";
import example from "../bots.config.example.json";
import { loadBotsConfig, parseBotsConfig, parseBridgeEnv } from "../src/adapters/config/bridge-config.js";

describe("bridge configuration", () => {
  it("loads the placeholder example and validates its routes", async () => {
    const config = await loadBotsConfig("bots.config.example.json");
    expect(config.bots.primary.replyMode).toBe("inline");
    expect(config.routing.defaultBotId).toBe("primary");
    expect(Object.keys(config.bots)).toEqual(["primary", "secondary"]);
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
