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
    database.exec("DROP TABLE conversation_exchanges; DROP TABLE reminders; ALTER TABLE conversations DROP COLUMN binding_mode; PRAGMA user_version = 1;");
    migrate(database);
    expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
    expect(await original.find(conversation.key)).toEqual(conversation);
    original.saveReminder(reminder);
    migrate(database);
    expect(original.listReminders(conversation.key)).toEqual([reminder]);
  });

  it("initializes a fresh database through version 4 with routed bindings and recap storage", async () => {
    const database = new DatabaseSync(":memory:");
    const repository = setup(database);
    expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 'conversation_exchanges'").get()?.name)
      .toBe("conversation_exchanges");
    repository.save(conversation);
    expect(database.prepare("SELECT binding_mode FROM conversations").get()?.binding_mode).toBe("routed");
    expect(await repository.find(conversation.key)).toEqual(conversation);
    expect(repository.recordExchange(conversation, { id: "m1", authorId: "user", content: "first", createdAt: 1 }, 10)).toEqual([]);
  });

  it("upgrades routing schema v3 to v4 without changing explicit bindings", async () => {
    const database = new DatabaseSync(":memory:");
    const repository = setup(database);
    const explicit = { ...conversation, bindingMode: "explicit" } as const;
    repository.save(explicit);
    database.exec("DROP TABLE conversation_exchanges; PRAGMA user_version = 3;");

    migrate(database);
    expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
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

  it("upgrades a version 2 file through v3 and v4 and preserves conversations, reminders and recap across reopens", async () => {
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
      legacy.exec("DROP TABLE conversation_exchanges; ALTER TABLE conversations DROP COLUMN binding_mode; PRAGMA user_version = 2;");
      legacy.close();

      const second = SqliteRepository.open(path);
      try {
        expect(await second.find(conversation.key)).toEqual(conversation);
        expect(second.listReminders(conversation.key)).toEqual([reminder]);
        expect(second.recordExchange(conversation, { id: "m1", authorId: "user", content: "first", createdAt: 1 }, 10)).toEqual([]);
        second.markExchangeReplied("thread", "m1", 2);
      } finally {
        second.close();
      }
      const upgraded = new DatabaseSync(path);
      try {
        expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
        expect(upgraded.prepare("SELECT binding_mode FROM conversations").get()?.binding_mode).toBe("routed");
        expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE name = 'conversation_exchanges'").get()?.name)
          .toBe("conversation_exchanges");
      } finally {
        upgraded.close();
      }
      const third = SqliteRepository.open(path);
      try {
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
});
