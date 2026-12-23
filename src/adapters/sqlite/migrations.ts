import type Database from "better-sqlite3";

const migrations = [
  `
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
  `,
  `
    CREATE TABLE reminders (
      id TEXT PRIMARY KEY NOT NULL,
      routine_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      conversation_key TEXT NOT NULL REFERENCES conversations(conversation_key) ON DELETE CASCADE,
      due_at INTEGER NOT NULL,
      content TEXT NOT NULL
    ) STRICT;

    CREATE INDEX reminders_by_conversation_due ON reminders (conversation_key, due_at, id);
  `,
];

export function migrate(database: Database.Database): void {
  database.pragma("foreign_keys = ON");
  database.transaction(() => {
    const version = Number(database.pragma("user_version", { simple: true }));
    if (version < 0 || version > migrations.length) throw new Error("Unsupported bridge database schema version");
    for (let index = version; index < migrations.length; index++) {
      database.exec(migrations[index]);
      database.pragma(`user_version = ${index + 1}`);
    }
  }).immediate();
}
