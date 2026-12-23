export type ChatLocation =
  | { kind: "dm"; channelId: string; userId: string }
  | { kind: "guild"; channelId: string; guildId: string; parentChannelId?: string };

export interface ChatMessage {
  id: string;
  authorId: string;
  content: string;
  createdAt: number;
}

export interface InboundMessage extends ChatMessage {
  location: ChatLocation;
  roleIds: readonly string[];
  mentionsBot: boolean;
  fromBot: boolean;
}

export function routingChannelId(location: ChatLocation): string {
  return location.kind === "guild" ? location.parentChannelId ?? location.channelId : location.channelId;
}
