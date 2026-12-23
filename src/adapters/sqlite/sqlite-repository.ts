import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { ConversationExchangeRepositoryPort, ConversationRepositoryPort } from "../../application/index.js";
import type { ChatMessage, Conversation, ConversationExchange, Reminder } from "../../domain/index.js";
import { migrate } from "./migrations.js";
import { immediateTransaction } from "./transaction.js";

interface ConversationColumns extends Record<string, SQLOutputValue> {
  key: string;
  conversationId: string;
  botId: string;
  userId: string;
  channelId: string;
  historySince: number | null;
}

type ConversationRow = ConversationColumns & (
  | { kind: "dm"; guildId: null; parentChannelId: null }
  | { kind: "guild"; guildId: string; parentChannelId: string | null }
);

const columns = `
  conversation_key AS key, conversation_id AS conversationId, bot_id AS botId, user_id AS userId,
  channel_id AS channelId, kind, guild_id AS guildId, parent_channel_id AS parentChannelId,
  history_since AS historySince
`;

function toConversation(row: ConversationRow | undefined): Conversation | undefined {
  if (!row) return undefined;
  const { key, conversationId, botId, userId, channelId, kind, guildId, parentChannelId, historySince } = row;
  const target = kind === "dm"
    ? { kind, channelId, userId }
    : { kind, channelId, guildId, ...(parentChannelId === null ? {} : { parentChannelId }) };
  return { key, conversationId, botId, userId, target, ...(historySince === null ? {} : { historySince }) };
}

export class SqliteRepository implements ConversationRepositoryPort, ConversationExchangeRepositoryPort {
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

  async findThreadConversation(channelId: string, userId: string): Promise<Conversation | undefined> {
    const matches = this.database.prepare(`
      SELECT ${columns} FROM conversations
      WHERE channel_id = ? AND user_id = ? AND kind = 'guild' AND parent_channel_id IS NOT NULL
      LIMIT 2
    `).all(channelId, userId);
    return matches.length === 1 ? toConversation(matches[0] as ConversationRow) : undefined;
  }

  async findByTarget(channelId: string, userId: string, botId: string): Promise<Conversation | undefined> {
    return this.readByTarget(channelId, userId, botId);
  }

  async rotate(key: string, conversationId: string, at: number): Promise<boolean> {
    return immediateTransaction(this.database, () => {
      const rotated = this.database.prepare(`
        UPDATE conversations SET conversation_id = ?, history_since = ? WHERE conversation_key = ?
      `).run(conversationId, at, key).changes === 1;
      this.database.prepare("DELETE FROM conversation_exchanges WHERE conversation_key = ?").run(key);
      return rotated;
    });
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
    const { key, conversationId, botId, userId, target, historySince } = conversation;
    if (target.kind === "dm" && target.userId !== userId) throw new Error("DM conversation recipient does not match its user");
    this.database.prepare(`
      INSERT INTO conversations (conversation_key, conversation_id, bot_id, user_id, channel_id, kind,
                                 guild_id, parent_channel_id, history_since)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (conversation_key) DO UPDATE SET
        conversation_id = excluded.conversation_id, bot_id = excluded.bot_id, user_id = excluded.user_id,
        channel_id = excluded.channel_id, kind = excluded.kind, guild_id = excluded.guild_id,
        parent_channel_id = excluded.parent_channel_id, history_since = excluded.history_since
    `).run(key, conversationId, botId, userId, target.channelId, target.kind,
      target.kind === "guild" ? target.guildId : null,
      target.kind === "guild" ? target.parentChannelId ?? null : null, historySince ?? null);
  }

  delete(key: string): boolean {
    return this.database.prepare("DELETE FROM conversations WHERE conversation_key = ?").run(key).changes === 1;
  }

  recordExchange(conversation: Conversation, message: ChatMessage, limit: number): ConversationExchange[] {
    if (limit === 0) return [];
    return immediateTransaction(this.database, () => {
      const { key, conversationId } = conversation;
      if (this.read(key)?.conversationId !== conversationId) return [];

      const rows = this.database.prepare(`
        SELECT message_id AS messageId, content, created_at AS createdAt, replied_at AS repliedAt
        FROM conversation_exchanges
        WHERE conversation_key = ? AND (created_at, message_id) < (?, ?) AND message_id <> ?
        ORDER BY created_at DESC, message_id DESC LIMIT ?
      `).all(key, message.createdAt, message.id, message.id, limit) as (
        Omit<ConversationExchange, "replied" | "repliedAt"> & { repliedAt: number | null }
      )[];
      this.database.prepare(`
        INSERT INTO conversation_exchanges (conversation_key, message_id, content, created_at)
        VALUES (?, ?, ?, ?) ON CONFLICT (conversation_key, message_id) DO NOTHING
      `).run(key, message.id, message.content, message.createdAt);
      this.database.prepare(`
        DELETE FROM conversation_exchanges WHERE conversation_key = ? AND message_id IN (
          SELECT message_id FROM conversation_exchanges WHERE conversation_key = ?
          ORDER BY created_at DESC, message_id DESC LIMIT -1 OFFSET ?
        )
      `).run(key, key, limit);

      return rows.reverse().map(({ repliedAt, ...row }) => ({
        ...row,
        replied: repliedAt !== null,
        ...(repliedAt === null ? {} : { repliedAt }),
      }));
    });
  }

  markExchangeReplied(channelId: string, messageId: string, at: number, conversationKey?: string): void {
    this.database.prepare(`
      UPDATE conversation_exchanges SET replied_at = ?
      WHERE message_id = ? AND replied_at IS NULL AND conversation_key IN (
        SELECT conversation_key FROM conversations WHERE channel_id = ? AND (? IS NULL OR conversation_key = ?)
      )
    `).run(at, messageId, channelId, conversationKey ?? null, conversationKey ?? null);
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
