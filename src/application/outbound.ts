import { isAllowed, type Allowlist, type ChatLocation } from "../domain/index.js";
import type { ChatPlatformPort, ConversationRepositoryPort } from "./ports.js";

export interface OutboundTarget {
  channelId: string;
  conversationKey?: string;
}

export class OutboundAccessDeniedError extends Error {
  constructor() {
    super("Discord destination is not allowed");
  }
}

export class AuthorizeOutboundTarget {
  constructor(
    private readonly chat: ChatPlatformPort,
    private readonly conversations: ConversationRepositoryPort,
    private readonly allowlist: Allowlist,
  ) {}

  async execute({ channelId, conversationKey }: OutboundTarget): Promise<ChatLocation> {
    const location = await this.chat.resolveLocation(channelId);
    if (!location || location.channelId !== channelId) throw new OutboundAccessDeniedError();

    const conversation = conversationKey === undefined ? undefined : await this.conversations.find(conversationKey);
    if (conversationKey !== undefined && (
      !conversation ||
      conversation.target.channelId !== location.channelId ||
      conversation.target.kind !== location.kind ||
      (location.kind === "guild" && (
        conversation.target.kind !== "guild" ||
        conversation.target.guildId !== location.guildId ||
        conversation.target.parentChannelId !== location.parentChannelId
      )) ||
      (location.kind === "dm" && conversation.userId !== location.userId)
    )) throw new OutboundAccessDeniedError();

    const guildPolicy = location.kind === "guild" && Object.hasOwn(this.allowlist.guilds, location.guildId)
      ? this.allowlist.guilds[location.guildId]
      : undefined;
    const roleIds = location.kind === "guild" && conversation && guildPolicy?.roleIds?.length
      ? await this.chat.getMemberRoleIds(location.guildId, conversation.userId)
      : [];

    if (!isAllowed(this.allowlist, location, roleIds)) throw new OutboundAccessDeniedError();
    return location;
  }
}

export class SendReplyUseCase {
  constructor(private readonly chat: ChatPlatformPort, private readonly authorize: AuthorizeOutboundTarget) {}

  async execute(input: OutboundTarget & { content: string; messageId?: string }): Promise<void> {
    if (!input.content.trim() || (!input.messageId && input.conversationKey === undefined)) {
      throw new Error("A reply requires content and a message or conversation reference");
    }
    const location = await this.authorize.execute(input);
    await this.chat.sendMessage(location, input.content, input.messageId);
  }
}

export class SendProactiveMessageUseCase {
  constructor(private readonly chat: ChatPlatformPort, private readonly authorize: AuthorizeOutboundTarget) {}

  async execute(input: OutboundTarget & { content: string }): Promise<void> {
    if (!input.content.trim()) throw new Error("Message content is required");
    const location = await this.authorize.execute(input);
    await this.chat.sendMessage(location, input.content);
  }
}

export class FetchHistoryUseCase {
  constructor(private readonly chat: ChatPlatformPort, private readonly authorize: AuthorizeOutboundTarget) {}

  async execute(input: OutboundTarget & { limit: number }) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      throw new RangeError("History limit must be an integer from 1 to 100");
    }
    const location = await this.authorize.execute(input);
    return this.chat.fetchHistory(location, input.limit);
  }
}

export class TriggerTypingUseCase {
  constructor(private readonly chat: ChatPlatformPort, private readonly authorize: AuthorizeOutboundTarget) {}

  async execute(input: OutboundTarget): Promise<void> {
    const location = await this.authorize.execute(input);
    await this.chat.triggerTyping(location);
  }
}

export class AddReactionUseCase {
  constructor(private readonly chat: ChatPlatformPort, private readonly authorize: AuthorizeOutboundTarget) {}

  async execute(input: OutboundTarget & { messageId: string; emoji: string }): Promise<void> {
    const location = await this.authorize.execute(input);
    await this.chat.addReaction(location, input.messageId, input.emoji);
  }
}
