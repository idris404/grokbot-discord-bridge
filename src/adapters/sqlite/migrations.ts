import type { DatabaseSync } from "node:sqlite";
import { immediateTransaction } from "./transaction.js";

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
  `
    ALTER TABLE conversations ADD COLUMN binding_mode TEXT NOT NULL DEFAULT 'routed'
      CHECK (binding_mode IN ('routed', 'explicit'));
  `,
  `
    CREATE TABLE conversation_exchanges (
      conversation_key TEXT NOT NULL REFERENCES conversations(conversation_key) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      replied_at INTEGER,
      PRIMARY KEY (conversation_key, message_id)
    ) STRICT;

    CREATE INDEX exchanges_by_conversation_time ON conversation_exchanges (conversation_key, created_at, message_id);
  `,
  `
    CREATE TABLE IF NOT EXISTS dm_pairing_codes (
      code_hash TEXT PRIMARY KEY NOT NULL CHECK (
        length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'
      ),
      user_id TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS dm_pairing_codes_by_expiry ON dm_pairing_codes (expires_at);

    CREATE TABLE IF NOT EXISTS dm_allowlist (
      user_id TEXT PRIMARY KEY NOT NULL,
      approved_at INTEGER NOT NULL
    ) STRICT;
  `,
  `ALTER TABLE conversation_exchanges ADD COLUMN author_name TEXT;`,
];

export function migrate(database: DatabaseSync): void {
  database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  immediateTransaction(database, () => {
    const version = Number(database.prepare("PRAGMA user_version").get()?.user_version);
    if (!Number.isInteger(version) || version < 0 || version > migrations.length) throw new Error("Unsupported bridge database schema version");
    for (let index = version; index < migrations.length; index++) {
      database.exec(migrations[index]);
      database.exec(`PRAGMA user_version = ${index + 1}`);
    }
  });
}
