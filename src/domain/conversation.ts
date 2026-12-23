import type { ChatLocation } from "./message.js";

export interface Conversation {
  key: string;
  conversationId: string;
  historySince?: number;
  botId: string;
  bindingMode?: "explicit";
  userId: string;
  target: ChatLocation;
}

export function conversationKeyFor(location: ChatLocation, userId: string, botId: string, mode?: "inline"): string {
  return JSON.stringify([location.channelId, userId, botId, ...(mode ? [mode] : [])]);
}
