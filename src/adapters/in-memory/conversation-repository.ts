import type { ConversationRepositoryPort } from "../../application/index.js";
import type { Conversation, Reminder } from "../../domain/index.js";

export class InMemoryConversationRepository implements ConversationRepositoryPort {
  private readonly conversations = new Map<string, Conversation>();
  readonly reminders = new Map<string, Reminder>();
  private readonly pending = new Map<string, Promise<Conversation>>();

  async find(key: string): Promise<Conversation | undefined> {
    return this.conversations.get(key);
  }

  async listByTarget(channelId: string, userId: string): Promise<Conversation[]> {
    return this.readByTarget(channelId, userId);
  }

  private readByTarget(channelId: string, userId: string): Conversation[] {
    return [...this.conversations.values()].filter((item) => item.target.channelId === channelId && item.userId === userId);
  }

  async bind(key: string, botId: string, explicit: boolean, newId: () => string): Promise<Conversation> {
    const current = this.conversations.get(key);
    if (!current) throw new Error("Cannot bind a missing conversation");
    const candidates = this.readByTarget(current.target.channelId, current.userId);
    const selected = candidates.find((candidate) => candidate.botId === botId) ?? current;
    const updated: Conversation = {
      ...selected, botId,
      conversationId: selected.botId === botId ? selected.conversationId : newId(),
    };
    delete updated.bindingMode;
    if (explicit) updated.bindingMode = "explicit";
    if (explicit || current.bindingMode === "explicit") {
      for (const candidate of candidates) {
        if (candidate.key === selected.key || candidate.bindingMode !== "explicit") continue;
        const routed = { ...candidate };
        delete routed.bindingMode;
        this.conversations.set(routed.key, routed);
      }
    }
    this.conversations.set(updated.key, updated);
    return updated;
  }

  saveReminder(reminder: Reminder): void {
    this.reminders.set(reminder.id, reminder);
  }

  async findByTarget(channelId: string, userId: string, botId: string): Promise<Conversation | undefined> {
    return [...this.conversations.values()].find((conversation) =>
      conversation.target.channelId === channelId && conversation.userId === userId && conversation.botId === botId);
  }

  async rotate(key: string, conversationId: string, at: number): Promise<boolean> {
    const current = this.conversations.get(key);
    if (!current) return false;
    this.conversations.set(key, { ...current, conversationId, historySince: at });
    return true;
  }

  async getOrCreate(key: string, create: () => Promise<Conversation>): Promise<Conversation> {
    const existing = this.conversations.get(key) ?? this.pending.get(key);
    if (existing) return existing;

    const pending = Promise.resolve().then(create).then((conversation) => {
      this.conversations.set(key, conversation);
      return conversation;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, pending);
    return pending;
  }
}
