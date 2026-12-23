import type { ChatLocation } from "./message.js";

export interface Conversation {
  key: string;
  botId: string;
  userId: string;
  target: ChatLocation;
}
