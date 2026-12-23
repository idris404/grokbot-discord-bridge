import type { ConversationRepositoryPort } from "../../application/index.js";
import type { Conversation } from "../../domain/index.js";

export class InMemoryConversationRepository implements ConversationRepositoryPort {
  private readonly conversations = new Map<string, Conversation>();
  private readonly pending = new Map<string, Promise<Conversation>>();

  async find(key: string): Promise<Conversation | undefined> {
    return this.conversations.get(key);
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
