import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { hashPairingCode } from "../src/adapters/pairing-code-hash.js";
import { SqliteRepository } from "../src/adapters/sqlite/sqlite-repository.js";
import {
  ApproveDmPairingUseCase,
  AskUseCase,
  AuthorizeOutboundTarget,
  ChallengeDmPairingUseCase,
  dmPairingApprovalLockedMessage,
  DmPairingError,
  HandleInboundMessageUseCase,
  MultiBotRoutingUseCase,
  OutboundAccessDeniedError,
  RemindUseCase,
  RotateConversationUseCase,
  SendFileUseCase,
  SendProactiveMessageUseCase,
  SendReplyUseCase,
  StatusUseCase,
  type AgentDispatchRequest,
} from "../src/application/index.js";
import {
  DmPairingApprovalRateLimit,
  DmPairingRateLimit,
  dmPairingAlphabet,
  dmPairingApprovalLockoutMs,
  dmPairingApprovalMaxFailures,
  dmPairingApprovalWindowMs,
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

  it("locks out approval attempts after maxFailures within the rolling window and expires old failures", () => {
    expect(() => new DmPairingApprovalRateLimit({ maxFailures: 0 })).toThrow(RangeError);
    expect(() => new DmPairingApprovalRateLimit({ windowMs: 0 })).toThrow(RangeError);
    expect(() => new DmPairingApprovalRateLimit({ lockoutMs: -1 })).toThrow(RangeError);

    const limiter = new DmPairingApprovalRateLimit();
    for (let index = 0; index < dmPairingApprovalMaxFailures - 1; index++) {
      expect(limiter.isLocked(1_000 + index)).toBe(false);
      expect(limiter.recordFailure(1_000 + index)).toBe("recorded");
    }
    expect(limiter.isLocked(2_000)).toBe(false);

    const afterWindow = 2_000 + dmPairingApprovalWindowMs;
    expect(limiter.recordFailure(afterWindow)).toBe("recorded");
    expect(limiter.isLocked(afterWindow)).toBe(false);

    for (let index = 1; index < dmPairingApprovalMaxFailures - 1; index++) {
      expect(limiter.recordFailure(afterWindow + index)).toBe("recorded");
    }
    const lockedAt = afterWindow + 100;
    expect(limiter.recordFailure(lockedAt)).toBe("locked");
    expect(limiter.isLocked(lockedAt)).toBe(true);
    expect(limiter.isLocked(lockedAt + dmPairingApprovalLockoutMs - 1)).toBe(true);
    expect(limiter.isLocked(lockedAt + dmPairingApprovalLockoutMs)).toBe(false);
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
      { allowlist },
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
    const sendFile = new SendFileUseCase(chat, authorize);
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
      chat, repository, dispatched, dmPairing, inbound, approve, reply, send, sendFile, ask, remind, rotate, status,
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
      expect(first.repository.findPendingDmPairing(unknownUserId)?.codeHash).toBe(hashPairingCode("COLL22"));
      expect(first.repository.findPendingDmPairing(anotherUserId)?.codeHash).toBe(hashPairingCode("UNIQ33"));
    } finally {
      first.repository.close();
    }

    const restartedWithinCooldown = createHarness(dbPath, ["NEW444"]);
    try {
      restartedWithinCooldown.setNow(10_000 + dmPairingUserCooldownMs - 1);
      expect(await restartedWithinCooldown.inbound.execute(dmMessage(unknownUserId, dmChannelId, "m3"))).toBe("pairing-rate-limited");
      expect(restartedWithinCooldown.repository.findPendingDmPairing(unknownUserId)?.codeHash).toBe(hashPairingCode("COLL22"));

      restartedWithinCooldown.setNow(10_000 + dmPairingTtlMs);
      await expect(restartedWithinCooldown.approve.execute("COLL22")).rejects.toThrow("DM pairing code has expired");

      expect(await restartedWithinCooldown.inbound.execute(dmMessage(unknownUserId, dmChannelId, "m4"))).toBe("pairing-sent");
      expect(restartedWithinCooldown.repository.findPendingDmPairing(unknownUserId)?.codeHash).toBe(hashPairingCode("NEW444"));
    } finally {
      restartedWithinCooldown.repository.close();
    }
  });

  it("stores only SHA-256 code hashes in SQLite and never leaks codes in error messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grokbot-pairing-hash-"));
    directories.push(dir);
    const dbPath = join(dir, "bridge.sqlite");

    const harness = createHarness(dbPath, ["SECR23"]);
    try {
      expect(await harness.inbound.execute(dmMessage(unknownUserId, dmChannelId, "h1"))).toBe("pairing-sent");
      const pending = harness.repository.findPendingDmPairing(unknownUserId);
      expect(pending).toEqual({
        codeHash: hashPairingCode("SECR23"),
        userId: unknownUserId,
        createdAt: 10_000,
        expiresAt: 10_000 + dmPairingTtlMs,
      });
      expect(pending && "code" in pending).toBe(false);

      for (const badCandidate of ["WRNG99", "bad!secret"]) {
        await expect(harness.approve.execute(badCandidate)).rejects.toSatisfy((error: unknown) =>
          error instanceof DmPairingError &&
          !error.message.includes(badCandidate) &&
          !error.message.includes("WRNG99") &&
          !error.message.includes("SECR23"));
      }

      harness.advance(dmPairingTtlMs);
      await expect(harness.approve.execute("SECR23")).rejects.toSatisfy((error: unknown) =>
        error instanceof DmPairingError &&
        error.message === "DM pairing code has expired" &&
        !error.message.includes("SECR23"));
    } finally {
      harness.repository.close();
    }

    const rawDb = new DatabaseSync(dbPath);
    try {
      const columns = (rawDb.prepare("PRAGMA table_info(dm_pairing_codes)").all() as { name: string }[])
        .map(({ name }) => name);
      expect(columns).toEqual(["code_hash", "user_id", "created_at", "expires_at"]);
      expect(() => rawDb.prepare(
        "INSERT INTO dm_pairing_codes (code_hash, user_id, created_at, expires_at) VALUES (?, ?, 1, 2)",
      ).run("SECR23", unknownUserId)).toThrow(/CHECK constraint failed/);
    } finally {
      rawDb.close();
    }
  });

  it("blocks unpaired DMs, DM slash commands, and outbound DM tools from reaching the routine webhook or Discord", async () => {
    const harness = createHarness(":memory:", ["PEND22"]);
    try {
      expect(await harness.dmPairing.execute({
        kind: "dm", channelId: staticDmChannelId, userId: staticUserId,
      })).toBe("already-allowed");
      expect(harness.repository.findPendingDmPairing(staticUserId)).toBeUndefined();

      const slashCtx = {
        interactionId: "unpaired-slash",
        userId: unknownUserId,
        roleIds: [],
        createdAt: 10_000,
        location: { kind: "dm", channelId: dmChannelId, userId: unknownUserId } as const,
      };
      const sampleFile = { filename: "secret.txt", bytes: new Uint8Array([1, 2, 3]) };

      for (const phase of ["before-challenge", "while-code-pending"] as const) {
        if (phase === "while-code-pending") {
          expect(await harness.inbound.execute(dmMessage(unknownUserId, dmChannelId, "challenge-msg"))).toBe("pairing-sent");
          expect(harness.repository.findPendingDmPairing(unknownUserId)).toBeDefined();
        }
        expect(await harness.ask.execute(slashCtx, "Slash prompt")).toBe("ignored");
        expect(await harness.ask.execute(slashCtx, "Explicit bot prompt", "primary")).toBe("ignored");
        expect(await harness.remind.execute(slashCtx, "in 5m", "Check timer")).toEqual({ state: "ignored" });
        expect(await harness.rotate.execute(slashCtx)).toBe("denied");
        expect(await harness.status.execute(slashCtx)).toEqual({ state: "denied" });
        expect(harness.dispatched).toHaveLength(0);

        await expect(harness.send.execute({ userId: unknownUserId, content: "blocked" }))
          .rejects.toBeInstanceOf(OutboundAccessDeniedError);
        await expect(harness.send.execute({ channelId: dmChannelId, content: "blocked" }))
          .rejects.toBeInstanceOf(OutboundAccessDeniedError);
        await expect(harness.sendFile.execute({ userId: unknownUserId, file: sampleFile }))
          .rejects.toBeInstanceOf(OutboundAccessDeniedError);
        await expect(harness.sendFile.execute({ channelId: dmChannelId, file: sampleFile }))
          .rejects.toBeInstanceOf(OutboundAccessDeniedError);
        await expect(harness.reply.execute({ channelId: dmChannelId, messageId: "m1", content: "blocked" }))
          .rejects.toBeInstanceOf(OutboundAccessDeniedError);
      }

      harness.repository.save({
        key: "revoked-dm-conv",
        conversationId: "conv-revoked",
        botId: "primary",
        userId: unknownUserId,
        target: { kind: "dm", channelId: dmChannelId, userId: unknownUserId },
      });
      await expect(harness.reply.execute({
        channelId: dmChannelId,
        conversationKey: "revoked-dm-conv",
        content: "blocked even with existing conversation",
      })).rejects.toBeInstanceOf(OutboundAccessDeniedError);

      expect(harness.chat.calls.filter(({ action }) => action === "send" || action === "file")).toHaveLength(1);
    } finally {
      harness.repository.close();
    }
  });

  it("locks out brute-force approval attempts even when a valid code follows, and approving one's own code does not reset failures", async () => {
    const harness = createHarness(":memory:", ["TARG22", "SELF33", "AFTR44"]);
    try {
      harness.chat.locations.set("dm-other", { kind: "dm", channelId: "dm-other", userId: anotherUserId });
      expect(await harness.inbound.execute(dmMessage(unknownUserId, dmChannelId, "m1"))).toBe("pairing-sent");
      expect(await harness.inbound.execute(dmMessage(anotherUserId, "dm-other", "m2"))).toBe("pairing-sent");

      for (let index = 0; index < dmPairingApprovalMaxFailures - 1; index++) {
        await expect(harness.approve.execute(`BAD00${index + 2}`)).rejects.toThrow("Invalid DM pairing code");
      }
      expect(await harness.approve.execute("SELF33")).toEqual({ userId: anotherUserId, approvedAt: 10_000 });

      await expect(harness.approve.execute("BAD999")).rejects.toThrow("Invalid DM pairing code");

      await expect(harness.approve.execute("TARG22")).rejects.toSatisfy((error: unknown) =>
        error instanceof DmPairingError &&
        error.message === dmPairingApprovalLockedMessage &&
        !error.message.includes("TARG22"));
      expect(harness.repository.isDmUserAllowed(unknownUserId)).toBe(false);

      harness.advance(dmPairingApprovalLockoutMs);
      await expect(harness.approve.execute("TARG22")).rejects.toThrow("DM pairing code has expired");

      expect(await harness.inbound.execute(dmMessage(unknownUserId, dmChannelId, "m3"))).toBe("pairing-sent");
      expect(await harness.approve.execute("AFTR44")).toEqual({
        userId: unknownUserId,
        approvedAt: 10_000 + dmPairingApprovalLockoutMs,
      });
      expect(harness.repository.isDmUserAllowed(unknownUserId)).toBe(true);
    } finally {
      harness.repository.close();
    }
  });
});
