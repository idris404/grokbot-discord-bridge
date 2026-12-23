import type { ChatLocation, ChatMessage, Conversation, InboundMessage } from "../domain/index.js";

export interface ChatPlatformPort {
  fetchHistory(location: ChatLocation, limit: number): Promise<readonly ChatMessage[]>;
  getOrCreateThread(message: InboundMessage): Promise<ChatLocation>;
  triggerTyping(location: ChatLocation): Promise<void>;
  sendMessage(location: ChatLocation, content: string, replyToMessageId?: string): Promise<void>;
}

export interface AgentGatewayPort {
  dispatch(request: {
    conversation: Conversation;
    message: InboundMessage;
    history: readonly ChatMessage[];
    receivedAt: number;
  }): Promise<void>;
}

export interface ConversationRepositoryPort {
  getOrCreate(key: string, create: () => Promise<Conversation>): Promise<Conversation>;
}

export interface ClockPort {
  now(): number;
}
