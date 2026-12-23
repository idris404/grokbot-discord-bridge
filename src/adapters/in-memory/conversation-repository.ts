import type { ConversationRepositoryPort } from "../../application/index.js";
import type { Conversation } from "../../domain/index.js";

export class InMemoryConversationRepository implements ConversationRepositoryPort {
  private readonly conversations = new Map<string, Promise<Conversation>>();

  async find(key: string): Promise<Conversation | undefined> {
    return this.conversations.get(key);
  }

  getOrCreate(key: string, create: () => Promise<Conversation>): Promise<Conversation> {
    const existing = this.conversations.get(key);
    if (existing) return existing;

    const pending = Promise.resolve().then(create).catch((error: unknown) => {
      this.conversations.delete(key);
      throw error;
    });
    this.conversations.set(key, pending);
    return pending;
  }
}
