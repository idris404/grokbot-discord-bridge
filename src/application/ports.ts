import type { ChatLocation, ChatMessage, Conversation, InboundMessage } from "../domain/index.js";

export interface ChatPlatformPort {
  resolveLocation(channelId: string): Promise<ChatLocation | undefined>;
  getMemberRoleIds(guildId: string, userId: string): Promise<readonly string[]>;
  addReaction(location: ChatLocation, messageId: string, emoji: string): Promise<void>;
  fetchHistory(location: ChatLocation, limit: number): Promise<readonly ChatMessage[]>;
  getOrCreateThread(message: InboundMessage): Promise<ChatLocation>;
  triggerTyping(location: ChatLocation): Promise<void>;
  sendMessage(location: ChatLocation, content: string, replyToMessageId?: string): Promise<void>;
}

export interface AgentDispatchRequest {
  conversation: Conversation;
  message: InboundMessage;
  history: readonly ChatMessage[];
  receivedAt: number;
  beforeRetry?: () => void;
}

export interface AgentGatewayPort {
  dispatch(request: AgentDispatchRequest): Promise<void>;
}

export interface ConversationRepositoryPort {
  find(key: string): Promise<Conversation | undefined>;
  findByTarget(channelId: string, userId: string, botId: string): Promise<Conversation | undefined>;
  rotate(key: string, conversationId: string, at: number): Promise<boolean>;
  getOrCreate(key: string, create: () => Promise<Conversation>): Promise<Conversation>;
}

export interface ClockPort {
  now(): number;
}
