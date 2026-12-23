import type { AttachmentContent, ChatLocation, ChatMessage, ReferencedMessage, Conversation, ConversationExchange, InboundMessage, OutboundFile, Reminder, RoutineBudget } from "../domain/index.js";

export interface ResolvedReference {
  message: ReferencedMessage;
  fromSelf: boolean;
  createdAt: number;
}

export class MessageOwnershipError extends Error {
  constructor() {
    super("Only accessible messages authored by this Discord bot can be edited or deleted");
  }
}

export interface ChatPlatformPort {
  editOwnMessage(location: ChatLocation, messageId: string, content: string): Promise<void>;
  deleteOwnMessage(location: ChatLocation, messageId: string): Promise<void>;
  openDm(userId: string): Promise<ChatLocation | undefined>;
  sendFile(location: ChatLocation, file: OutboundFile, content?: string): Promise<void>;
  resolveLocation(channelId: string): Promise<ChatLocation | undefined>;
  getMemberRoleIds(guildId: string, userId: string): Promise<readonly string[]>;
  addReaction(location: ChatLocation, messageId: string, emoji: string): Promise<void>;
  fetchAttachment(location: ChatLocation, messageId: string, attachmentId: string): Promise<AttachmentContent>;
  fetchReference(location: ChatLocation, id: string): Promise<ResolvedReference | undefined>;
  fetchHistory(location: ChatLocation, limit: number): Promise<readonly ChatMessage[]>;
  getOrCreateThread(message: InboundMessage, source?: "message" | "command"): Promise<ChatLocation>;
  triggerTyping(location: ChatLocation): Promise<void>;
  sendMessage(location: ChatLocation, content: string, replyToMessageId?: string): Promise<void>;
}

export interface AgentDispatchRequest {
  conversation: Conversation;
  message: InboundMessage;
  messages?: readonly InboundMessage[];
  history: readonly ChatMessage[];
  receivedAt: number;
  source?: "message" | "command";
  skipUserCooldown?: boolean;
  recap?: readonly ConversationExchange[];
  replyToMessageId?: string;
  reminder?: Reminder;
  beforeRetry?: () => void;
}

export interface AgentGatewayPort {
  dispatch(request: AgentDispatchRequest): Promise<void>;
}

export interface RoutineWebhookPort {
  dispatch(request: AgentDispatchRequest, fallbackBotId?: string): Promise<void>;
}

export class RoutineDeliveryError extends Error {
  constructor(readonly reason: number | "network" | "timeout") {
    super(typeof reason === "number"
      ? `Routine webhook returned HTTP ${reason}`
      : "Routine webhook request failed or timed out");
  }
}

export interface DmAllowlistPort {
  isDmUserAllowed(userId: string): boolean;
}

export interface PendingDmPairingRecord {
  codeHash: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
}

export interface DmPairingRecord extends PendingDmPairingRecord {
  code: string;
}

export type DmPairingApprovalResult =
  | { status: "approved"; userId: string; approvedAt: number }
  | { status: "invalid" | "expired" };

export interface DmPairingRepositoryPort extends DmAllowlistPort {
  findPendingDmPairing(userId: string): PendingDmPairingRecord | undefined;
  saveDmPairingCode(userId: string, createdAt: number, expiresAt: number, generateCode: () => string): DmPairingRecord;
  approveDmPairing(code: string, now: number): DmPairingApprovalResult;
}

export interface ConversationRepositoryPort {
  find(key: string): Promise<Conversation | undefined>;
  listByTarget(channelId: string, userId: string): Promise<readonly Conversation[]>;
  bind(key: string, botId: string, explicit: boolean, newId: () => string): Promise<Conversation>;
  findByTarget(channelId: string, userId: string, botId: string): Promise<Conversation | undefined>;
  saveReminder(reminder: Reminder): void;
  rotate(key: string, conversationId: string, at: number): Promise<boolean>;
  getOrCreate(key: string, create: () => Promise<Conversation>): Promise<Conversation>;
  isDmUserAllowed?(userId: string): boolean;
}

export interface ConversationExchangeRepositoryPort {
  recordExchange(conversation: Conversation, message: ChatMessage, limit: number): readonly ConversationExchange[];
  markExchangeReplied(channelId: string, messageId: string, at: number, conversationKey?: string): void;
}

export interface ClockPort {
  now(): number;
}

export interface RoutineBudgetPort {
  routineIdFor(botId: string): string | undefined;
  remainingBudget(botId: string): RoutineBudget | undefined;
}
