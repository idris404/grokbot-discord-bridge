import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { ConversationRepositoryPort } from "../../application/index.js";
import type { Conversation, Reminder } from "../../domain/index.js";
import { migrate } from "./migrations.js";
import { immediateTransaction } from "./transaction.js";

interface ConversationColumns extends Record<string, SQLOutputValue> {
  key: string;
  conversationId: string;
  botId: string;
  userId: string;
  channelId: string;
  historySince: number | null;
  bindingMode: "routed" | "explicit";
}

type ConversationRow = ConversationColumns & (
  | { kind: "dm"; guildId: null; parentChannelId: null }
  | { kind: "guild"; guildId: string; parentChannelId: string | null }
);

const columns = `
  conversation_key AS key, conversation_id AS conversationId, bot_id AS botId, user_id AS userId,
  channel_id AS channelId, kind, guild_id AS guildId, parent_channel_id AS parentChannelId,
  history_since AS historySince, binding_mode AS bindingMode
`;

function toConversation(row: ConversationRow | undefined): Conversation | undefined {
  if (!row) return undefined;
  const { key, conversationId, botId, userId, channelId, kind, guildId, parentChannelId, historySince, bindingMode } = row;
  const target = kind === "dm"
    ? { kind, channelId, userId }
    : { kind, channelId, guildId, ...(parentChannelId === null ? {} : { parentChannelId }) };
  return {
    key, conversationId, botId, userId, target,
    ...(historySince === null ? {} : { historySince }),
    ...(bindingMode === "explicit" ? { bindingMode } : {}),
  };
}

export class SqliteRepository implements ConversationRepositoryPort {
  private readonly pending = new Map<string, Promise<Conversation>>();

  static open(path: string): SqliteRepository {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "a", 0o600));
    }
    return new SqliteRepository(new DatabaseSync(path));
  }

  constructor(private readonly database: DatabaseSync) {
    try {
      migrate(database);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }

  private read(key: string): Conversation | undefined {
    return toConversation(this.database.prepare(
      `SELECT ${columns} FROM conversations WHERE conversation_key = ?`,
    ).get(key) as ConversationRow | undefined);
  }

  private readByTarget(channelId: string, userId: string, botId: string): Conversation | undefined {
    return toConversation(this.database.prepare(
      `SELECT ${columns} FROM conversations WHERE channel_id = ? AND user_id = ? AND bot_id = ?`,
    ).get(channelId, userId, botId) as ConversationRow | undefined);
  }

  async find(key: string): Promise<Conversation | undefined> {
    return this.read(key);
  }

  async listByTarget(channelId: string, userId: string): Promise<Conversation[]> {
    const rows = this.database.prepare(`
      SELECT ${columns} FROM conversations WHERE channel_id = ? AND user_id = ?
    `).all(channelId, userId) as ConversationRow[];
    return rows.map((row) => toConversation(row)!);
  }

  async bind(key: string, botId: string, explicit: boolean, newId: () => string): Promise<Conversation> {
    return immediateTransaction(this.database, () => {
      const current = this.read(key);
      if (!current) throw new Error("Cannot bind a missing conversation");
      const selected = this.readByTarget(current.target.channelId, current.userId, botId) ?? current;
      if (explicit || current.bindingMode === "explicit") {
        this.database.prepare(`
          UPDATE conversations SET binding_mode = 'routed'
          WHERE channel_id = ? AND user_id = ? AND binding_mode = 'explicit' AND conversation_key != ?
        `).run(selected.target.channelId, selected.userId, selected.key);
      }
      const updated: Conversation = {
        ...selected, botId,
        bindingMode: explicit ? "explicit" : undefined,
        conversationId: selected.botId === botId ? selected.conversationId : newId(),
      };
      this.save(updated);
      return this.read(updated.key)!;
    });
  }

  async findByTarget(channelId: string, userId: string, botId: string): Promise<Conversation | undefined> {
    return this.readByTarget(channelId, userId, botId);
  }

  async rotate(key: string, conversationId: string, at: number): Promise<boolean> {
    return this.database.prepare(`
      UPDATE conversations SET conversation_id = ?, history_since = ? WHERE conversation_key = ?
    `).run(conversationId, at, key).changes === 1;
  }

  async getOrCreate(key: string, create: () => Promise<Conversation>): Promise<Conversation> {
    const existing = this.read(key) ?? this.pending.get(key);
    if (existing) return existing;

    const pending = Promise.resolve().then(create).then((conversation) => {
      if (conversation.key !== key) throw new Error("Conversation was created with an unexpected key");
      return immediateTransaction(this.database, () => {
        const stored = this.read(key) ?? this.readByTarget(conversation.target.channelId, conversation.userId, conversation.botId);
        if (stored) return stored;
        this.save(conversation);
        return conversation;
      });
    }).finally(() => this.pending.delete(key));

    this.pending.set(key, pending);
    return pending;
  }

  save(conversation: Conversation): void {
    const { key, conversationId, botId, userId, target, historySince, bindingMode } = conversation;
    if (target.kind === "dm" && target.userId !== userId) throw new Error("DM conversation recipient does not match its user");
    this.database.prepare(`
      INSERT INTO conversations (conversation_key, conversation_id, bot_id, user_id, channel_id, kind,
                                 guild_id, parent_channel_id, history_since, binding_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (conversation_key) DO UPDATE SET
        conversation_id = excluded.conversation_id, bot_id = excluded.bot_id, user_id = excluded.user_id,
        channel_id = excluded.channel_id, kind = excluded.kind, guild_id = excluded.guild_id,
        parent_channel_id = excluded.parent_channel_id, history_since = excluded.history_since,
        binding_mode = excluded.binding_mode
    `).run(key, conversationId, botId, userId, target.channelId, target.kind,
      target.kind === "guild" ? target.guildId : null,
      target.kind === "guild" ? target.parentChannelId ?? null : null, historySince ?? null, bindingMode ?? "routed");
  }

  delete(key: string): boolean {
    return this.database.prepare("DELETE FROM conversations WHERE conversation_key = ?").run(key).changes === 1;
  }

  saveReminder(reminder: Reminder): void {
    this.database.prepare(`
      INSERT INTO reminders (id, routine_id, user_id, conversation_key, due_at, content)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        routine_id = excluded.routine_id, user_id = excluded.user_id, conversation_key = excluded.conversation_key,
        due_at = excluded.due_at, content = excluded.content
    `).run(reminder.id, reminder.routineId, reminder.userId, reminder.conversationKey, reminder.dueAt, reminder.content);
  }

  listReminders(conversationKey: string): Reminder[] {
    const rows = this.database.prepare(`
      SELECT id, routine_id AS routineId, user_id AS userId, conversation_key AS conversationKey, due_at AS dueAt, content
      FROM reminders WHERE conversation_key = ? ORDER BY due_at, id
    `).all(conversationKey) as (Reminder & Record<string, SQLOutputValue>)[];
    return rows.map((row) => ({ ...row }));
  }

  deleteReminder(id: string): boolean {
    return this.database.prepare("DELETE FROM reminders WHERE id = ?").run(id).changes === 1;
  }
}
