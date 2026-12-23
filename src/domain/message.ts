import type { InboundAttachment } from "./attachment.js";

export type ChatLocation =
  | { kind: "dm"; channelId: string; userId: string }
  | { kind: "guild"; channelId: string; guildId: string; parentChannelId?: string };

export type ProactiveTarget =
  | { channelId: string; userId?: never }
  | { userId: string; channelId?: never };

export interface ChatMessage {
  id: string;
  authorId: string;
  authorName?: string;
  attachments?: readonly Pick<InboundAttachment, "id" | "filename" | "contentType" | "isVoiceMessage" | "durationSecs">[];
  content: string;
  createdAt: number;
}

export interface ReferencedMessage {
  id: string;
  authorId: string;
  authorName: string;
  excerpt: string;
  isBot: boolean;
}

export interface ConversationExchange {
  authorId?: string;
  authorName?: string;
  messageId: string;
  content: string;
  createdAt: number;
  replied: boolean;
  repliedAt?: number;
}

export interface InboundMessage extends ChatMessage {
  location: ChatLocation;
  roleIds: readonly string[];
  mentionsBot: boolean;
  referenceId?: string;
  referencedMessage?: ReferencedMessage;
  fromBot: boolean;
  attachments?: readonly InboundAttachment[];
}

export function routingChannelId(location: ChatLocation): string {
  return location.kind === "guild" ? location.parentChannelId ?? location.channelId : location.channelId;
}
