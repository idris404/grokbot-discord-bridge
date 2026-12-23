import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/adapters/sqlite/migrations.js";
import { SqliteRepository } from "../src/adapters/sqlite/sqlite-repository.js";
import { MultiBotRoutingUseCase, RotateConversationUseCase } from "../src/application/index.js";
import { conversationKeyFor, type Conversation, type Reminder } from "../src/domain/index.js";

const guild = { kind: "guild", guildId: "guild", channelId: "channel" } as const;
const thread = { ...guild, channelId: "thread", parentChannelId: "channel" };
const dm = { kind: "dm", channelId: "dm", userId: "user" } as const;
const conversation: Conversation = {
  key: conversationKeyFor(guild, "user", "bot"),
  conversationId: "original",
  userId: "user",
  botId: "bot",
  target: thread,
};
const reminder: Reminder = {
  id: "reminder", routineId: "routine", userId: "user",
  conversationKey: conversation.key, dueAt: 1_000, content: "synthetic reminder",
};
const connections = new Set<SqliteRepository>();

function setup(database = new DatabaseSync(":memory:")) {
  const repository = new SqliteRepository(database);
  connections.add(repository);
  return repository;
}

afterEach(() => {
  for (const repository of connections) repository.close();
  connections.clear();
});

describe("SQLite conversations", () => {
  it("creates, reads, updates, and deletes guild channel, thread, and DM mappings", async () => {
    const repository = setup();
    const directGuild = { ...conversation, key: "direct", conversationId: "direct-id", target: guild };
    const directDm = { ...conversation, key: "dm", conversationId: "dm-id", target: dm };
    for (const record of [conversation, directGuild, directDm]) {
      repository.save(record);
      expect(await repository.find(record.key)).toEqual(record);
      expect(await repository.findByTarget(record.target.channelId, record.userId, record.botId)).toEqual(record);
    }

    expect(await repository.findByTarget("thread", "other-user", "bot")).toBeUndefined();
    expect(await repository.findByTarget("thread", "user", "other-bot")).toBeUndefined();
    const updated = { ...directDm, conversationId: "updated-id" };
    repository.save(updated);
    expect(await repository.find(updated.key)).toEqual(updated);
    expect(repository.delete(updated.key)).toBe(true);
    expect(repository.delete(updated.key)).toBe(false);
    expect(await repository.find(updated.key)).toBeUndefined();
  });

  it("deduplicates in-flight creates and allows retry after creation failure", async () => {
    const repository = setup();
    const create = vi.fn(async () => conversation);
    await expect(repository.getOrCreate(conversation.key, async () => { throw new Error("temporary"); })).rejects.toThrow("temporary");
    expect(await Promise.all([
      repository.getOrCreate(conversation.key, create),
      repository.getOrCreate(conversation.key, create),
    ])).toEqual([conversation, conversation]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(await repository.getOrCreate(conversation.key, create)).toEqual(conversation);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("retains the original mapping when a second source resolves to the same target", async () => {
    const repository = setup();
    repository.save(conversation);
    const duplicate = { ...conversation, key: "other-source", conversationId: "other-id" };
    expect(await repository.getOrCreate(duplicate.key, async () => duplicate)).toEqual(conversation);
    expect(await repository.find(duplicate.key)).toBeUndefined();
  });

  it("rotates the upstream ID from both the source channel and the destination thread", async () => {
    const repository = setup();
    repository.save(conversation);
    repository.saveReminder(reminder);
    let nextId = 0;
    const rotate = new RotateConversationUseCase(
      repository, new MultiBotRoutingUseCase({ channels: { channel: "bot" }, roles: {} }, ["bot"]),
      { dmUserIds: [], guilds: { guild: { channelIds: ["channel"], roleIds: ["allowed"] } } },
      { now: () => 100 }, () => `new-${++nextId}`,
    );
    expect(await rotate.execute({ location: guild, userId: "user", roleIds: [] })).toBe("denied");
    expect(await rotate.execute({ location: guild, userId: "other", roleIds: ["allowed"] })).toBe("no-conversation");
    expect(await rotate.execute({ location: guild, userId: "user", roleIds: ["allowed"] })).toBe("rotated");
    expect(await repository.find(conversation.key)).toEqual({ ...conversation, conversationId: "new-1", historySince: 100 });
    expect(await rotate.execute({ location: thread, userId: "user", roleIds: ["allowed"] })).toBe("rotated");
    expect(await repository.findByTarget("thread", "user", "bot")).toEqual({
      ...conversation, conversationId: "new-2", historySince: 100,
    });
    expect(repository.listReminders(conversation.key)).toEqual([reminder]);
  });

  it("rotates an allowlisted DM only for its recipient", async () => {
    const repository = setup();
    repository.save({ ...conversation, target: dm });
    const rotate = new RotateConversationUseCase(
      repository, new MultiBotRoutingUseCase({ channels: {}, roles: {}, defaultBotId: "bot" }, ["bot"]),
      { dmUserIds: ["user"], guilds: {} }, { now: () => 123 }, () => "new-dm",
    );
    expect(await rotate.execute({ location: dm, userId: "other", roleIds: [] })).toBe("denied");
    expect(await rotate.execute({ location: dm, userId: "user", roleIds: [] })).toBe("rotated");
    expect(await repository.findByTarget("dm", "user", "bot")).toMatchObject({ conversationId: "new-dm", historySince: 123 });
  });
});

describe("SQLite reminders and migrations", () => {
  it("stores, updates, orders, and deletes metadata with a conversation foreign key", () => {
    const repository = setup();
    expect(() => repository.saveReminder(reminder)).toThrow(/FOREIGN KEY/);
    repository.save(conversation);
    repository.saveReminder(reminder);
    const earlier = { ...reminder, id: "earlier", dueAt: 500 };
    repository.saveReminder(earlier);
    expect(repository.listReminders(conversation.key)).toEqual([earlier, reminder]);
    const updated = { ...reminder, dueAt: 300, content: "updated" };
    repository.saveReminder(updated);
    expect(repository.listReminders(conversation.key)).toEqual([updated, earlier]);
    expect(repository.deleteReminder(earlier.id)).toBe(true);
    expect(repository.deleteReminder(earlier.id)).toBe(false);
    repository.delete(conversation.key);
    expect(repository.listReminders(conversation.key)).toEqual([]);
  });

  it("upgrades the conversation-only schema without dropping mappings and can rerun migrations", async () => {
    const database = new DatabaseSync(":memory:");
    const original = setup(database);
    original.save(conversation);
    database.exec("DROP TABLE dm_pairing_codes; DROP TABLE dm_allowlist; DROP TABLE conversation_exchanges; DROP TABLE reminders; ALTER TABLE conversations DROP COLUMN binding_mode; PRAGMA user_version = 1;");
    migrate(database);
    expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
    expect(await original.find(conversation.key)).toEqual(conversation);
    original.saveReminder(reminder);
    migrate(database);
    expect(original.listReminders(conversation.key)).toEqual([reminder]);
  });

  it("initializes a fresh database through version 6 with routed bindings, recap storage, and DM pairing tables", async () => {
    const database = new DatabaseSync(":memory:");
    const repository = setup(database);
    expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 'conversation_exchanges'").get()?.name)
      .toBe("conversation_exchanges");
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 'dm_pairing_codes'").get()?.name)
      .toBe("dm_pairing_codes");
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 'dm_allowlist'").get()?.name)
      .toBe("dm_allowlist");
    repository.save(conversation);
    expect(database.prepare("SELECT binding_mode FROM conversations").get()?.binding_mode).toBe("routed");
    expect(await repository.find(conversation.key)).toEqual(conversation);
    expect(repository.recordExchange(conversation, { id: "m1", authorId: "user", content: "first", createdAt: 1 }, 10)).toEqual([]);
  });

  it("upgrades routing schema v3 through v6 without changing explicit bindings", async () => {
    const database = new DatabaseSync(":memory:");
    const repository = setup(database);
    const explicit = { ...conversation, bindingMode: "explicit" } as const;
    repository.save(explicit);
    database.exec("DROP TABLE dm_pairing_codes; DROP TABLE dm_allowlist; DROP TABLE conversation_exchanges; PRAGMA user_version = 3;");

    migrate(database);
    expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
    expect(await repository.find(conversation.key)).toEqual(explicit);
    expect(repository.recordExchange(explicit, { id: "m1", authorId: "user", content: "first", createdAt: 1 }, 10)).toEqual([]);
  });

  it("rolls back a failed migration without leaving a partial schema or bumped version", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec("CREATE TABLE reminders (id TEXT PRIMARY KEY)");
      expect(() => migrate(database)).toThrow(/already exists/);
      expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(0);
      expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 'conversations'").get()).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it("rejects databases created with a newer schema", () => {
    const database = new DatabaseSync(":memory:");
    database.exec("PRAGMA user_version = 999");
    expect(() => new SqliteRepository(database)).toThrow("Unsupported bridge database schema version");
    expect(database.isOpen).toBe(false);
  });

  it("upgrades a version 2 file through v3, v4, v5, and v6 and preserves conversations, reminders and recap across reopens", async () => {
    const directory = mkdtempSync(join(tmpdir(), "grokbot-sqlite-"));
    const path = join(directory, "data", "bridge.sqlite");
    try {
      const first = SqliteRepository.open(path);
      try {
        first.save(conversation);
        first.saveReminder(reminder);
      } finally {
        first.close();
      }
      const legacy = new DatabaseSync(path);
      legacy.exec("DROP TABLE dm_pairing_codes; DROP TABLE dm_allowlist; DROP TABLE conversation_exchanges; ALTER TABLE conversations DROP COLUMN binding_mode; PRAGMA user_version = 2;");
      legacy.close();

      const second = SqliteRepository.open(path);
      try {
        expect(await second.find(conversation.key)).toEqual(conversation);
        expect(second.listReminders(conversation.key)).toEqual([reminder]);
        expect(second.recordExchange(conversation, { id: "m1", authorId: "user", content: "first", createdAt: 1 }, 10)).toEqual([]);
        second.markExchangeReplied("thread", "m1", 2);
        const pairing = second.saveDmPairingCode("100000000000000088", 10, 610, () => "PAIR22");
        expect(second.approveDmPairing(pairing.code, 20)).toEqual({
          status: "approved", userId: "100000000000000088", approvedAt: 20,
        });
      } finally {
        second.close();
      }
      const upgraded = new DatabaseSync(path);
      try {
        expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
        expect(upgraded.prepare("SELECT binding_mode FROM conversations").get()?.binding_mode).toBe("routed");
        expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE name = 'conversation_exchanges'").get()?.name)
          .toBe("conversation_exchanges");
        expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE name = 'dm_pairing_codes'").get()?.name)
          .toBe("dm_pairing_codes");
        expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE name = 'dm_allowlist'").get()?.name)
          .toBe("dm_allowlist");
      } finally {
        upgraded.close();
      }
      const third = SqliteRepository.open(path);
      try {
        expect(third.isDmUserAllowed("100000000000000088")).toBe(true);
        expect(third.recordExchange(conversation, { id: "m2", authorId: "user", content: "second", createdAt: 3 }, 10)).toEqual([
          { messageId: "m1", content: "first", createdAt: 1, replied: true, repliedAt: 2 },
        ]);
      } finally {
        third.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([2, 3, 4] as const)("upgrades a genuine schema v%i file to v6 cleanly without losing data", async (fromVersion) => {
    const directory = mkdtempSync(join(tmpdir(), `grokbot-sqlite-v${fromVersion}-`));
    const path = join(directory, "bridge.sqlite");
    try {
      const legacy = new DatabaseSync(path);
      try {
        legacy.exec(`
          CREATE TABLE conversations (
            conversation_key TEXT PRIMARY KEY NOT NULL,
            conversation_id TEXT NOT NULL UNIQUE,
            bot_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('guild', 'dm')),
            guild_id TEXT,
            parent_channel_id TEXT,
            history_since INTEGER,
            UNIQUE (channel_id, user_id, bot_id),
            CHECK (
              (kind = 'dm' AND guild_id IS NULL AND parent_channel_id IS NULL) OR
              (kind = 'guild' AND guild_id IS NOT NULL)
            )
          ) STRICT;
          CREATE TABLE reminders (
            id TEXT PRIMARY KEY NOT NULL,
            routine_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            conversation_key TEXT NOT NULL REFERENCES conversations(conversation_key) ON DELETE CASCADE,
            due_at INTEGER NOT NULL,
            content TEXT NOT NULL
          ) STRICT;
          CREATE INDEX reminders_by_conversation_due ON reminders (conversation_key, due_at, id);
        `);
        if (fromVersion >= 3) {
          legacy.exec(`
            ALTER TABLE conversations ADD COLUMN binding_mode TEXT NOT NULL DEFAULT 'routed'
              CHECK (binding_mode IN ('routed', 'explicit'));
          `);
          legacy.prepare(`
            INSERT INTO conversations (conversation_key, conversation_id, bot_id, user_id, channel_id, kind, guild_id, parent_channel_id, binding_mode)
            VALUES (?, ?, ?, ?, ?, 'guild', ?, ?, 'explicit')
          `).run(conversation.key, conversation.conversationId, conversation.botId, conversation.userId, "thread", "guild", "channel");
        } else {
          legacy.prepare(`
            INSERT INTO conversations (conversation_key, conversation_id, bot_id, user_id, channel_id, kind, guild_id, parent_channel_id)
            VALUES (?, ?, ?, ?, ?, 'guild', ?, ?)
          `).run(conversation.key, conversation.conversationId, conversation.botId, conversation.userId, "thread", "guild", "channel");
        }
        legacy.prepare(`
          INSERT INTO reminders (id, routine_id, user_id, conversation_key, due_at, content)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(reminder.id, reminder.routineId, reminder.userId, reminder.conversationKey, reminder.dueAt, reminder.content);
        if (fromVersion >= 4) {
          legacy.exec(`
            CREATE TABLE conversation_exchanges (
              conversation_key TEXT NOT NULL REFERENCES conversations(conversation_key) ON DELETE CASCADE,
              message_id TEXT NOT NULL,
              content TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              replied_at INTEGER,
              PRIMARY KEY (conversation_key, message_id)
            ) STRICT;
            CREATE INDEX exchanges_by_conversation_time ON conversation_exchanges (conversation_key, created_at, message_id);
          `);
          legacy.prepare(`
            INSERT INTO conversation_exchanges (conversation_key, message_id, content, created_at, replied_at)
            VALUES (?, 'm1', 'stored exchange', 100, 150)
          `).run(conversation.key);
        }
        legacy.exec(`PRAGMA user_version = ${fromVersion};`);
      } finally {
        legacy.close();
      }

      const upgraded = SqliteRepository.open(path);
      try {
        expect(await upgraded.find(conversation.key)).toEqual({
          ...conversation,
          ...(fromVersion >= 3 ? { bindingMode: "explicit" as const } : {}),
        });
        expect(upgraded.listReminders(conversation.key)).toEqual([reminder]);
        if (fromVersion >= 4) {
          expect(upgraded.recordExchange(conversation, { id: "m2", authorId: "user", content: "next", createdAt: 200 }, 10)).toEqual([
            { messageId: "m1", content: "stored exchange", createdAt: 100, replied: true, repliedAt: 150 },
          ]);
        }
        const issued = upgraded.saveDmPairingCode("100000000000000077", 1_000, 601_000, () => "UPGR55");
        const pending = upgraded.findPendingDmPairing("100000000000000077");
        expect(pending).toEqual({
          codeHash: issued.codeHash,
          userId: issued.userId,
          createdAt: issued.createdAt,
          expiresAt: issued.expiresAt,
        });
        expect(pending && "code" in pending).toBe(false);
        expect(upgraded.approveDmPairing("upgr55", 2_000)).toEqual({
          status: "approved", userId: "100000000000000077", approvedAt: 2_000,
        });
        expect(upgraded.isDmUserAllowed("100000000000000077")).toBe(true);
        expect(upgraded.findPendingDmPairing("100000000000000077")).toBeUndefined();
      } finally {
        upgraded.close();
      }

      const checkDb = new DatabaseSync(path);
      try {
        expect(checkDb.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
        migrate(checkDb);
        expect(checkDb.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
        expect(checkDb.prepare("SELECT user_id FROM dm_allowlist WHERE user_id = ?").get("100000000000000077")?.user_id)
          .toBe("100000000000000077");
      } finally {
        checkDb.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
