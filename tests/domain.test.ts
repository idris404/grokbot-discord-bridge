import { describe, expect, it } from "vitest";
import {
  chunkMessage, isAllowed, redactSecrets, resolveBotRoute, SlidingWindowRateLimit,
  type Allowlist, type InboundMessage,
} from "../src/domain/index.js";

describe("allowlists and routing", () => {
  const target = { kind: "guild", guildId: "guild", channelId: "thread", parentChannelId: "parent" } as const;
  const policy = { dmUserIds: ["u"], guilds: { guild: { channelIds: ["parent"], roleIds: ["r"] } } };

  it("requires the configured guild, parent channel and role", () => {
    expect(isAllowed(policy, target, ["r"])).toBe(true);
    expect(isAllowed(policy, target, [])).toBe(false);
    expect(isAllowed(policy, { ...target, guildId: "other" }, ["r"])).toBe(false);
    expect(isAllowed(policy, { ...target, parentChannelId: "other" }, ["r"])).toBe(false);
  });

  it.each<Allowlist["guilds"][string]>([{ channelIds: "*" }, {}])(
    "allows every channel and thread for guild policy %j",
    (guildPolicy) => {
      const guildWide = { ...policy, guilds: { guild: guildPolicy } };
      const channel = { kind: "guild", guildId: "guild", channelId: "another" } as const;
      expect(isAllowed(guildWide, channel, [])).toBe(true);
      expect(isAllowed(guildWide, target, [])).toBe(true);
      expect(isAllowed(guildWide, { ...target, guildId: "other" }, [])).toBe(false);
    },
  );

  it("applies role restrictions to guild-wide policies", () => {
    const guildWide = { ...policy, guilds: { guild: { roleIds: ["r"] } } };
    expect(isAllowed(guildWide, target, ["r"])).toBe(true);
    expect(isAllowed(guildWide, target, [])).toBe(false);
    expect(isAllowed({ ...policy, guilds: { guild: { channelIds: "*", roleIds: [] } } }, target, ["r"])).toBe(false);
  });

  it("denies channels and threads when the channel list is empty", () => {
    const denied = { ...policy, guilds: { guild: { channelIds: [] } } };
    expect(isAllowed(denied, { kind: "guild", guildId: "guild", channelId: "parent" }, [])).toBe(false);
    expect(isAllowed(denied, target, [])).toBe(false);
  });

  it("authorizes DMs only by recipient", () => {
    expect(isAllowed(policy, { kind: "dm", userId: "u", channelId: "dm" }, [])).toBe(true);
    expect(isAllowed(policy, { kind: "dm", userId: "x", channelId: "dm" }, ["r"])).toBe(false);
  });

  it("chooses a parent-channel route before a role and then the default", () => {
    const message: InboundMessage = {
      id: "m", createdAt: 0, authorId: "u", content: "hello",
      mentionsBot: true, fromBot: false, location: target, roleIds: ["r"],
    };
    const routing = { channels: { parent: "a" }, roles: { r: "b" }, defaultBotId: "c" };
    expect(resolveBotRoute(routing, message)).toBe("a");
    expect(resolveBotRoute({ ...routing, channels: {} }, message)).toBe("b");
    expect(resolveBotRoute(routing, { ...message, location: { kind: "dm", channelId: "dm", userId: "u" } })).toBe("c");
  });
});

describe("Discord message chunker", () => {
  it("splits plain content without dropping text or splitting surrogate pairs", () => {
    const content = "x".repeat(1_999) + "🙂" + "y".repeat(2_000);
    const chunks = chunkMessage(content);
    expect(chunks.join("")).toBe(content);
    expect(chunks[0]).toHaveLength(1_999);
    expect(chunks.every((chunk) => chunk.length <= 2_000)).toBe(true);
    expect(chunkMessage("")).toEqual([]);
  });

  it("closes and reopens fenced code blocks across chunks", () => {
    const code = "x".repeat(5_000);
    const chunks = chunkMessage(`\`\`\`ts\n${code}\n\`\`\``);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((chunk) => chunk.length <= 2_000 && chunk.startsWith("```ts\n") && chunk.endsWith("\n```"))).toBe(true);
    expect(chunks.map((chunk) => chunk.slice(6, -4)).join("")).toBe(code);
  });
});

describe("reminder rate limits", () => {
  it("enforces 200 per routine and 300 globally with exact-hour expiry", () => {
    const policy = new SlidingWindowRateLimit(0);
    for (let i = 0; i < 200; i++) expect(policy.tryRun("routine", "user", 0)).toBe("accepted");
    expect(policy.tryRun("routine", "user", 1)).toBe("routine-limit");
    for (let i = 0; i < 100; i++) expect(policy.tryRun("another", "user", 1)).toBe("accepted");
    expect(policy.tryRun("third", "user", 2)).toBe("global-limit");
    expect(policy.tryRun("routine", "user", 3_600_000)).toBe("accepted");
  });

  it("enforces cooldown across routines and across hour boundaries", () => {
    const policy = new SlidingWindowRateLimit(7_200_000);
    expect(policy.tryRun("first", "user", 0)).toBe("accepted");
    expect(policy.tryRun("second", "user", 3_600_000)).toBe("user-cooldown");
    expect(policy.tryRun("second", "user", 7_200_000)).toBe("accepted");
  });

  it("bypasses per-user cooldown on tryRunWithoutUserCooldown while still enforcing routine and global hourly caps", () => {
    const policy = new SlidingWindowRateLimit(3_000);
    expect(policy.tryRun("first", "user", 0)).toBe("accepted");
    expect(policy.tryRunWithoutUserCooldown("first", 100)).toBe("accepted");
    for (let i = 2; i < 200; i++) expect(policy.tryRunWithoutUserCooldown("first", 100 + i)).toBe("accepted");
    expect(policy.tryRunWithoutUserCooldown("first", 500)).toBe("routine-limit");
    for (let i = 0; i < 100; i++) expect(policy.tryRunWithoutUserCooldown("second", 500 + i)).toBe("accepted");
    expect(policy.tryRunWithoutUserCooldown("third", 700)).toBe("global-limit");
  });
});

it("redacts known secrets, authorization tokens and Discord webhook URL tokens", () => {
  expect(redactSecrets("secret Bearer example /api/v10/webhooks/123/synthetic-token", ["secret"]))
    .toBe("[REDACTED] Bearer [REDACTED] /api/v10/webhooks/123/[REDACTED]");
});
