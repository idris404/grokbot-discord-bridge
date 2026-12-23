import {
  chunkMessage, defaultReplyDelayMs, discordMessageLimit, maxReplyMessages, isAllowed, isDmUserAllowed, prepareOutboundFile,
  type Allowlist, type ChatLocation, type OutboundFile, type ProactiveTarget,
} from "../domain/index.js";
import type { ChatPlatformPort, ClockPort, ConversationExchangeRepositoryPort, ConversationRepositoryPort } from "./ports.js";
import type { ConversationFeedback } from "./conversation-feedback.js";

export interface OutboundTarget {
  channelId: string;
  conversationKey?: string;
}

type ProactiveOutboundTarget = ProactiveTarget & { conversationKey?: string };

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

  async execute({ channelId, userId, conversationKey }: ProactiveOutboundTarget): Promise<ChatLocation> {
    if ((channelId === undefined) === (userId === undefined)) throw new OutboundAccessDeniedError();
    const conversation = conversationKey === undefined ? undefined : await this.conversations.find(conversationKey);
    if (conversationKey !== undefined && !conversation) throw new OutboundAccessDeniedError();

    let location: ChatLocation | undefined;
    if (userId !== undefined) {
      if (!isDmUserAllowed(this.allowlist, userId, this.conversations) || (conversation && (
        conversation.target.kind !== "dm" || conversation.userId !== userId
      ))) throw new OutboundAccessDeniedError();

      location = await this.chat.openDm(userId);
      if (location?.kind !== "dm" || location.userId !== userId) throw new OutboundAccessDeniedError();
    } else if (channelId !== undefined) {
      location = await this.chat.resolveLocation(channelId);
      if (location?.channelId !== channelId) throw new OutboundAccessDeniedError();
    }
    if (!location) throw new OutboundAccessDeniedError();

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

    if (!isAllowed(this.allowlist, location, roleIds, this.conversations)) throw new OutboundAccessDeniedError();
    return location;
  }
}

export class SendReplyUseCase {
  constructor(
    private readonly chat: ChatPlatformPort,
    private readonly authorize: AuthorizeOutboundTarget,
    private readonly exchanges?: { repository: ConversationExchangeRepositoryPort; clock: ClockPort },
    private readonly feedback?: ConversationFeedback,
    private readonly replyDelayMs = defaultReplyDelayMs,
  ) {}

  async execute(input: OutboundTarget & { content: string | readonly string[]; messageId?: string }): Promise<void> {
    const { content } = input;
    const single = typeof content === "string";
    const messages = single ? [content] : [...content];
    if (!messages.length || messages.length > maxReplyMessages || messages.some((text) => !text.trim()) ||
      (!input.messageId && input.conversationKey === undefined)) {
      throw new Error("A reply requires content and a message or conversation reference");
    }
    if (!single && messages.some((text) => text.length > discordMessageLimit || chunkMessage(text).length !== 1)) {
      throw new RangeError("Each list item must fit in one Discord message");
    }

    for (const [index, text] of messages.entries()) {
      if (index && this.replyDelayMs) await new Promise<void>((resolve) => setTimeout(resolve, this.replyDelayMs));
      // Roles and DM access can change between sends.
      const location = await this.authorize.execute(input);
      await this.chat.sendMessage(location, text, index === 0 ? input.messageId : undefined);
    }
    this.feedback?.delivered(input);
    if (input.messageId && this.exchanges) {
      this.exchanges.repository.markExchangeReplied(
        input.channelId, input.messageId, this.exchanges.clock.now(), input.conversationKey,
      );
    }
  }
}

export class SendProactiveMessageUseCase {
  constructor(private readonly chat: ChatPlatformPort, private readonly authorize: AuthorizeOutboundTarget) {}

  async execute(input: ProactiveOutboundTarget & { content: string }): Promise<void> {
    if (!input.content.trim()) throw new Error("Message content is required");
    const location = await this.authorize.execute(input);
    await this.chat.sendMessage(location, input.content);
  }
}

export class ManageOwnMessageUseCase {
  constructor(private readonly chat: ChatPlatformPort, private readonly authorize: AuthorizeOutboundTarget) {}

  async edit(input: OutboundTarget & { messageId: string; content: string }): Promise<void> {
    if (!input.content.trim() || input.content.length > discordMessageLimit) {
      throw new RangeError("An edit must contain text and fit in one Discord message");
    }
    const location = await this.authorize.execute(input);
    await this.chat.editOwnMessage(location, input.messageId, input.content);
  }

  async delete(input: OutboundTarget & { messageId: string }): Promise<void> {
    const location = await this.authorize.execute(input);
    await this.chat.deleteOwnMessage(location, input.messageId);
  }
}

export class FetchAttachmentUseCase {
  constructor(private readonly chat: ChatPlatformPort, private readonly authorize: AuthorizeOutboundTarget) {}

  async execute(input: OutboundTarget & { messageId: string; attachmentId: string }) {
    const location = await this.authorize.execute(input);
    return this.chat.fetchAttachment(location, input.messageId, input.attachmentId);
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

export class SendFileUseCase {
  constructor(private readonly chat: ChatPlatformPort, private readonly authorize: AuthorizeOutboundTarget) {}

  async execute(input: ProactiveOutboundTarget & { file: OutboundFile; content?: string }): Promise<void> {
    const content = input.content;
    if (content !== undefined && (!content.trim() || content.length > discordMessageLimit)) {
      throw new RangeError("File caption must contain text and fit in one Discord message");
    }
    const file = prepareOutboundFile(input.file);
    const location = await this.authorize.execute(input);
    await this.chat.sendFile(location, file, content);
  }
}
