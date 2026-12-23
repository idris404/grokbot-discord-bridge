import type { ChatPlatformPort, ResolvedReference } from "../../src/application/index.js";
import type { AttachmentContent, ChatLocation, ChatMessage, InboundMessage, OutboundFile } from "../../src/domain/index.js";

export class FakeChatPlatform implements ChatPlatformPort {
  readonly calls: { action: string; channelId: string; value?: unknown }[] = [];
  readonly locations = new Map<string, ChatLocation>();
  readonly memberRoles = new Map<string, readonly string[]>();

  readonly dmChannels = new Map<string, ChatLocation>();

  async openDm(userId: string): Promise<ChatLocation | undefined> {
    this.calls.push({ action: "open-dm", channelId: userId });
    return this.dmChannels.get(userId);
  }

  async sendFile(location: ChatLocation, file: OutboundFile, content?: string): Promise<void> {
    this.calls.push({ action: "file", channelId: location.channelId, value: { file, content } });
  }

  async resolveLocation(channelId: string): Promise<ChatLocation | undefined> {
    this.calls.push({ action: "resolve", channelId });
    return this.locations.get(channelId);
  }

  async getMemberRoleIds(guildId: string, userId: string): Promise<readonly string[]> {
    return this.memberRoles.get(JSON.stringify([guildId, userId])) ?? [];
  }

  async addReaction(location: ChatLocation, messageId: string, emoji: string): Promise<void> {
    this.calls.push({ action: "react", channelId: location.channelId, value: { messageId, emoji } });
  }

  readonly references = new Map<string, ResolvedReference>();

  attachment: AttachmentContent = { type: "text", text: "example" };

  async editOwnMessage(location: ChatLocation, messageId: string, content: string): Promise<void> {
    this.calls.push({ action: "edit", channelId: location.channelId, value: { messageId, content } });
  }

  async deleteOwnMessage(location: ChatLocation, messageId: string): Promise<void> {
    this.calls.push({ action: "delete", channelId: location.channelId, value: { messageId } });
  }

  async fetchAttachment(location: ChatLocation, messageId: string, attachmentId: string) {
    this.calls.push({ action: "fetch-attachment", channelId: location.channelId, value: { messageId, attachmentId } });
    return this.attachment;
  }

  async fetchReference(location: ChatLocation, id: string) {
    this.calls.push({ action: "reference", channelId: location.channelId, value: id });
    return this.references.get(id);
  }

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
