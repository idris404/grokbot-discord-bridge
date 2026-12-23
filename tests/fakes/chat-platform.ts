import type { ChatPlatformPort } from "../../src/application/index.js";
import type { ChatLocation, ChatMessage, InboundMessage } from "../../src/domain/index.js";

export class FakeChatPlatform implements ChatPlatformPort {
  readonly calls: { action: string; channelId: string; value?: unknown }[] = [];
  history: readonly ChatMessage[] = [];

  async fetchHistory(location: ChatLocation, limit: number): Promise<readonly ChatMessage[]> {
    this.calls.push({ action: "history", channelId: location.channelId, value: limit });
    return this.history.slice(-limit);
  }

  async getOrCreateThread(message: InboundMessage): Promise<ChatLocation> {
    const { location } = message;
    this.calls.push({ action: "thread", channelId: location.channelId });
    if (location.kind === "dm" || location.parentChannelId) return location;
    return { ...location, channelId: "thread", parentChannelId: location.channelId };
  }

  async triggerTyping(location: ChatLocation): Promise<void> {
    this.calls.push({ action: "typing", channelId: location.channelId });
  }

  async sendMessage(location: ChatLocation, content: string, replyToMessageId?: string): Promise<void> {
    this.calls.push({ action: "send", channelId: location.channelId, value: { content, replyToMessageId } });
  }
}
