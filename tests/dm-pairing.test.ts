import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteRepository } from "../src/adapters/sqlite/sqlite-repository.js";
import {
  ApproveDmPairingUseCase,
  AskUseCase,
  AuthorizeOutboundTarget,
  ChallengeDmPairingUseCase,
  DmPairingError,
  HandleInboundMessageUseCase,
  MultiBotRoutingUseCase,
  RemindUseCase,
  RotateConversationUseCase,
  SendProactiveMessageUseCase,
  SendReplyUseCase,
  StatusUseCase,
  type AgentDispatchRequest,
} from "../src/application/index.js";
import {
  DmPairingRateLimit,
  dmPairingAlphabet,
  dmPairingTtlMs,
  dmPairingUserCooldownMs,
  formatDmPairingPrompt,
  normalizePairingCode,
  pairingCodeFromBytes,
  SlidingWindowRateLimit,
  type InboundMessage,
} from "../src/domain/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

const staticUserId = "100000000000000001";
const unknownUserId = "100000000000000002";
const anotherUserId = "100000000000000003";
const dmChannelId = "100000000000000010";
const staticDmChannelId = "100000000000000011";

const directories: string[] = [];
afterEach(() => {
  while (directories.length) {
    const dir = directories.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function dmMessage(userId: string, channelId: string, id = "m1", createdAt = 1_000): InboundMessage {
  return {
    id,
    authorId: userId,
    location: { kind: "dm", channelId, userId },
    roleIds: [],
    content: "Hello Grok Bot",
    createdAt,
    mentionsBot: false,
    fromBot: false,
  };
}

describe("DM pairing domain policies", () => {
  it("generates 6-character unambiguous codes and normalizes valid input", () => {
    const code = pairingCodeFromBytes(new Uint8Array([0, 1, 2, 31, 32, 63]));
    expect(code).toHaveLength(6);
    expect([...code].every((ch) => dmPairingAlphabet.includes(ch))).toBe(true);
    expect(code).toBe(`${dmPairingAlphabet[0]}${dmPairingAlphabet[1]}${dmPairingAlphabet[2]}${dmPairingAlphabet[31]}${dmPairingAlphabet[0]}${dmPairingAlphabet[31]}`);
    expect(() => pairingCodeFromBytes(new Uint8Array(5))).toThrow(RangeError);

    expect(normalizePairingCode("  ab23cd ")).toBe("AB23CD");
    expect(normalizePairingCode("SHORT")).toBeUndefined();
    expect(normalizePairingCode("TOO7LONG")).toBeUndefined();
    expect(normalizePairingCode("BAD!12")).toBeUndefined();
    expect(formatDmPairingPrompt("ab23cd")).toContain("`AB23CD`");
  });

  it("enforces per-user cooldown, per-user hourly cap, and global hourly cap", () => {
    const limiter = new DmPairingRateLimit({ userCooldownMs: 60_000, hourlyUserLimit: 2, hourlyGlobalLimit: 3 });
    expect(limiter.tryIssue("u1", 0)).toBe("accepted");
    expect(limiter.tryIssue("u1", 59_999)).toBe("user-cooldown");
    expect(limiter.tryIssue("u1", 60_000)).toBe("accepted");
    expect(limiter.tryIssue("u1", 120_000)).toBe("user-limit");

    expect(limiter.tryIssue("u2", 120_000)).toBe("accepted");
    expect(limiter.tryIssue("u3", 120_000)).toBe("global-limit");

    expect(limiter.tryIssue("u1", 3_600_001)).toBe("accepted");
  });
});

describe("DM pairing end-to-end with SQLite persistence", () => {
  let conversationSeq = 0;

  function createHarness(sqlitePath = ":memory:", codes = ["CODE22", "CODE33", "CODE44"]) {
    let now = 10_000;
    const clock = { now: () => now };
    const chat = new FakeChatPlatform();
    chat.locations.set(dmChannelId, { kind: "dm", channelId: dmChannelId, userId: unknownUserId });
    chat.dmChannels.set(unknownUserId, { kind: "dm", channelId: dmChannelId, userId: unknownUserId });
    chat.locations.set(staticDmChannelId, { kind: "dm", channelId: staticDmChannelId, userId: staticUserId });
    chat.dmChannels.set(staticUserId, { kind: "dm", channelId: staticDmChannelId, userId: staticUserId });

    const repository = SqliteRepository.open(sqlitePath);
    const dispatched: AgentDispatchRequest[] = [];
    const allowlist = { dmUserIds: [staticUserId], guilds: {} };
    const routing = new MultiBotRoutingUseCase({ channels: {}, roles: {}, defaultBotId: "primary" }, ["primary"]);
    let codeIndex = 0;
    const dmPairing = new ChallengeDmPairingUseCase(
      chat,
      repository,
      clock,
      new DmPairingRateLimit(),
      () => codes[codeIndex++ % codes.length],
    );
    const newId = () => `conv-${++conversationSeq}`;
    const inbound = new HandleInboundMessageUseCase(
      chat,
      { dispatch: async (req) => { dispatched.push(req); } },
      repository,
      clock,
      { allowlist, historyLimit: 10 },
      routing,
      newId,
      dmPairing,
    );
    const approve = new ApproveDmPairingUseCase(repository, clock);
    const authorize = new AuthorizeOutboundTarget(chat, repository, allowlist);
    const reply = new SendReplyUseCase(chat, authorize);
    const send = new SendProactiveMessageUseCase(chat, authorize);
    const limiter = new SlidingWindowRateLimit(0);
    const budget = {
      routineIdFor: () => "primary",
      remainingBudget: () => limiter.remaining("primary", clock.now()),
    };
    const ask = new AskUseCase(inbound);
    const remind = new RemindUseCase(inbound, budget, allowlist, clock, repository);
    const rotate = new RotateConversationUseCase(repository, routing, allowlist, clock, newId);
    const status = new StatusUseCase(repository, routing, budget, allowlist);

    return {
      chat, repository, dispatched, inbound, approve, reply, send, ask, remind, rotate, status,
      advance: (ms: number) => { now += ms; },
      setNow: (value: number) => { now = value; },
    };
  }

  it("issues a rate-limited 6-char pairing code to unknown DM users, approves via MCP use case, and persists across SQLite reopens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grokbot-pairing-"));
    directories.push(dir);
    const dbPath = join(dir, "bridge.sqlite");

    const first = createHarness(dbPath, ["PAIR23", "PAIR24"]);
    try {
      expect(await first.inbound.execute(dmMessage(staticUserId, staticDmChannelId, "s1"))).toBe("dispatched");
      expect(first.dispatched).toHaveLength(1);
      expect(first.chat.calls).toEqual([]);

      expect(await first.inbound.execute(dmMessage(unknownUserId, dmChannelId, "u1"))).toBe("pairing-sent");
      expect(first.dispatched).toHaveLength(1);
      expect(first.chat.calls).toEqual([
        {
          action: "send",
          channelId: dmChannelId,
          value: { content: expect.stringContaining("`PAIR23`"), replyToMessageId: undefined },
        },
      ]);

      first.advance(5_000);
      expect(await first.inbound.execute(dmMessage(unknownUserId, dmChannelId, "u2"))).toBe("pairing-rate-limited");
      expect(first.chat.calls).toHaveLength(1);

      expect(await first.approve.execute("pair23")).toEqual({ userId: unknownUserId, approvedAt: 15_000 });
      await expect(first.approve.execute("PAIR23")).rejects.toThrow(DmPairingError);
    } finally {
      first.repository.close();
    }

    const reopened = createHarness(dbPath, ["NEXT99"]);
    try {
      expect(reopened.repository.isDmUserAllowed(unknownUserId)).toBe(true);
      expect(reopened.repository.listApprovedDmUsers()).toEqual([{ userId: unknownUserId, approvedAt: 15_000 }]);

      expect(await reopened.inbound.execute(dmMessage(unknownUserId, dmChannelId, "u3"))).toBe("dispatched");
      expect(reopened.dispatched).toHaveLength(1);

      const conversationKey = reopened.dispatched[0].conversation.key;
      await reopened.reply.execute({ channelId: dmChannelId, conversationKey, content: "Paired reply" });
      await reopened.send.execute({ userId: unknownUserId, content: "Proactive DM" });

      const slashCtx = {
        interactionId: "slash-1",
        userId: unknownUserId,
        roleIds: [],
        createdAt: 20_000,
        location: { kind: "dm", channelId: dmChannelId, userId: unknownUserId } as const,
      };
      expect(await reopened.ask.execute(slashCtx, "Slash question")).toBe("dispatched");
      expect(await reopened.remind.execute({ ...slashCtx, interactionId: "slash-2" }, "in 5m", "Check timer")).toEqual({
        state: "dispatched",
        dueAt: 10_000 + 300_000,
      });
      expect(await reopened.status.execute(slashCtx)).toMatchObject({ state: "ready", botId: "primary" });
      expect(await reopened.rotate.execute(slashCtx)).toBe("rotated");
    } finally {
      reopened.repository.close();
    }
  });

  it("expires codes after 10 minutes, retries code collisions, and blocks rapid re-prompts across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grokbot-pairing-expiry-"));
    directories.push(dir);
    const dbPath = join(dir, "bridge.sqlite");

    const first = createHarness(dbPath, ["COLL22", "COLL22", "UNIQ33"]);
    try {
      first.chat.locations.set("dm-other", { kind: "dm", channelId: "dm-other", userId: anotherUserId });
      expect(await first.inbound.execute(dmMessage(unknownUserId, dmChannelId, "m1"))).toBe("pairing-sent");
      expect(await first.inbound.execute(dmMessage(anotherUserId, "dm-other", "m2"))).toBe("pairing-sent");
      expect(first.repository.findPendingDmPairing(unknownUserId)?.code).toBe("COLL22");
      expect(first.repository.findPendingDmPairing(anotherUserId)?.code).toBe("UNIQ33");
    } finally {
      first.repository.close();
    }

    const restartedWithinCooldown = createHarness(dbPath, ["NEW444"]);
    try {
      restartedWithinCooldown.setNow(10_000 + dmPairingUserCooldownMs - 1);
      expect(await restartedWithinCooldown.inbound.execute(dmMessage(unknownUserId, dmChannelId, "m3"))).toBe("pairing-rate-limited");
      expect(restartedWithinCooldown.repository.findPendingDmPairing(unknownUserId)?.code).toBe("COLL22");

      restartedWithinCooldown.setNow(10_000 + dmPairingTtlMs);
      await expect(restartedWithinCooldown.approve.execute("COLL22")).rejects.toThrow("DM pairing code has expired");

      expect(await restartedWithinCooldown.inbound.execute(dmMessage(unknownUserId, dmChannelId, "m4"))).toBe("pairing-sent");
      expect(restartedWithinCooldown.repository.findPendingDmPairing(unknownUserId)?.code).toBe("NEW444");
    } finally {
      restartedWithinCooldown.repository.close();
    }
  });
});
