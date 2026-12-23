import {
  isAllowed,
  conversationKeyFor,
  selectInboundAttachments,
  type Allowlist,
  type ChatMessage,
  type InboundMessage,
  type Reminder,
} from "../domain/index.js";
import { MultiBotRoutingUseCase, RoutineRateLimitError } from "./route-routine.js";
import type { AgentGatewayPort, ChatPlatformPort, ClockPort, ConversationRepositoryPort } from "./ports.js";

export class HandleInboundMessageUseCase {
  constructor(
    private readonly chat: ChatPlatformPort,
    private readonly gateway: AgentGatewayPort,
    private readonly conversations: ConversationRepositoryPort,
    private readonly clock: ClockPort,
    private readonly settings: {
      allowlist: Allowlist;
      historyLimit: number;
      bots?: Readonly<Record<string, { replyMode: "inline" | "thread" }>>;
    },
    private readonly routing: MultiBotRoutingUseCase,
    private readonly newConversationId: () => string,
  ) {}

  execute(message: InboundMessage, explicitBotId?: string) {
    return this.dispatch(message, "message", explicitBotId);
  }

  executeCommand(message: InboundMessage, explicitBotId?: string, reminder?: Omit<Reminder, "conversationKey">) {
    return this.dispatch(message, "command", explicitBotId, reminder);
  }

  private async dispatch(
    message: InboundMessage,
    source: "message" | "command",
    explicitBotId?: string,
    reminderDraft?: Omit<Reminder, "conversationKey">,
  ): Promise<"ignored" | "dispatched" | "rate-limited"> {
    const { location, roleIds } = message;
    if (message.fromBot || (source === "message" && location.kind === "guild" && !message.mentionsBot)) return "ignored";
    if (location.kind === "dm" && location.userId !== message.authorId) return "ignored";
    if (!isAllowed(this.settings.allowlist, location, roleIds)) return "ignored";

    const thread = explicitBotId === undefined && location.kind === "guild" && location.parentChannelId
      ? await this.conversations.findThreadConversation(location.channelId, message.authorId)
      : undefined;
    const botId = this.routing.execute(message, explicitBotId ?? thread?.botId);
    if (!botId) return "ignored";

    const receivedAt = this.clock.now();
    const isGuildChannel = location.kind === "guild" && location.parentChannelId === undefined;
    const inline = isGuildChannel && source === "message" && this.settings.bots?.[botId]?.replyMode !== "thread";
    const startThread = isGuildChannel && !inline;
    // The parent-channel key may already point to a thread created by an earlier release or a slash command.
    const key = conversationKeyFor(location, message.authorId, botId, inline ? "inline" : undefined);
    let history: readonly ChatMessage[] = [];
    if (location.kind === "guild") {
      if (source === "message") await this.chat.triggerTyping(location);
      if (!reminderDraft && this.settings.historyLimit > 0) {
        const requested = this.settings.historyLimit + (source === "message" ? 1 : 0);
        const recent = await this.chat.fetchHistory(location, requested);
        history = recent.filter((entry) => entry.id !== message.id && entry.createdAt <= message.createdAt)
          .slice(-this.settings.historyLimit);
      }
    }

    const existing = startThread
      ? undefined
      : await this.conversations.findByTarget(location.channelId, message.authorId, botId);
    const conversation = existing ?? await this.conversations.getOrCreate(key, async () => ({
      key,
      conversationId: this.newConversationId(),
      botId,
      userId: message.authorId,
      target: startThread ? await this.chat.getOrCreateThread(message, source) : location,
    }));
    if (conversation.historySince !== undefined) {
      const historySince = conversation.historySince;
      history = history.filter((entry) => entry.createdAt > historySince);
    }

    if (!isAllowed(this.settings.allowlist, conversation.target, roleIds)) return "ignored";
    if (source === "command" && !reminderDraft) await this.chat.triggerTyping(conversation.target);

    const reminder = reminderDraft ? { ...reminderDraft, conversationKey: conversation.key } : undefined;
    if (reminder) this.conversations.saveReminder(reminder);

    const outboundMessage = message.attachments
      ? { ...message, attachments: selectInboundAttachments(message.attachments) }
      : message;
    try {
      await this.gateway.dispatch({
        conversation, message: outboundMessage, history, receivedAt,
        ...(inline ? { replyToMessageId: message.id } : {}),
        ...(reminder ? { reminder } : {}),
      });
    } catch (error) {
      if (error instanceof RoutineRateLimitError) return "rate-limited";
      throw error;
    }
    return "dispatched";
  }
}
