import {
  isAllowed,
  routingChannelId,
  conversationKeyFor,
  selectInboundAttachments,
  type Allowlist,
  type ChatMessage,
  type InboundMessage,
  type Reminder,
} from "../domain/index.js";
import type { ChallengeDmPairingUseCase } from "./dm-pairing.js";
import { MultiBotRoutingUseCase, RoutineRateLimitError } from "./route-routine.js";
import type { AgentGatewayPort, ChatPlatformPort, ClockPort, ConversationRepositoryPort } from "./ports.js";

export type InboundCommandResult = "ignored" | "dispatched" | "rate-limited";
export type InboundMessageResult = InboundCommandResult | "pairing-sent" | "pairing-rate-limited";

export class HandleInboundMessageUseCase {
  constructor(
    private readonly chat: ChatPlatformPort,
    private readonly gateway: AgentGatewayPort,
    private readonly conversations: ConversationRepositoryPort,
    private readonly clock: ClockPort,
    private readonly settings: {
      allowlist: Allowlist;
      historyLimit: number;
      conversation?: {
        replyToBotTrigger: boolean;
        replyWindowMinutes: number;
        replyChannelIds?: readonly string[];
      };
      bots?: Readonly<Record<string, { replyMode: "inline" | "thread" }>>;
    },
    private readonly routing: MultiBotRoutingUseCase,
    private readonly newConversationId: () => string,
    private readonly dmPairing?: Pick<ChallengeDmPairingUseCase, "execute">,
  ) {}

  async execute(message: InboundMessage, explicitBotId?: string): Promise<InboundMessageResult> {
    if (!message.fromBot && message.location.kind === "dm" && message.location.userId === message.authorId) {
      if (!isAllowed(this.settings.allowlist, message.location, message.roleIds, this.conversations)) {
        if (!this.dmPairing) return "ignored";
        const outcome = await this.dmPairing.execute(message.location);
        if (outcome !== "already-allowed") return outcome;
      }
    }
    return this.dispatch(message, "message", explicitBotId);
  }

  executeCommand(
    message: InboundMessage,
    explicitBotId?: string,
    reminder?: (botId: string) => Omit<Reminder, "conversationKey"> | undefined,
  ): Promise<InboundCommandResult> {
    return this.dispatch(message, "command", explicitBotId, reminder);
  }

  private async dispatch(
    message: InboundMessage,
    source: "message" | "command",
    explicitBotId?: string,
    makeReminder?: (botId: string) => Omit<Reminder, "conversationKey"> | undefined,
  ): Promise<InboundCommandResult> {
    const { location, roleIds } = message;
    if (message.fromBot) return "ignored";
    if (location.kind === "dm" && location.userId !== message.authorId) return "ignored";
    if (!isAllowed(this.settings.allowlist, location, roleIds, this.conversations)) return "ignored";

    const needsReply = source === "message" && location.kind === "guild" && !message.mentionsBot;
    const policy = this.settings.conversation;
    if (needsReply && (!policy?.replyToBotTrigger || !message.referenceId ||
      (policy.replyChannelIds && !policy.replyChannelIds.includes(routingChannelId(location))))) return "ignored";

    const reference = message.referenceId ? await this.chat.fetchReference(location, message.referenceId) : undefined;
    if (needsReply) {
      if (!reference?.fromSelf || !policy) return "ignored";
      const age = this.clock.now() - reference.createdAt;
      if (!(age >= 0 && age < policy.replyWindowMinutes * 60_000)) return "ignored";
    }
    if (reference) message = { ...message, referencedMessage: reference.message };

    const candidates = await this.conversations.listByTarget(location.channelId, message.authorId);
    const selection = this.routing.select(message, candidates, explicitBotId);
    if (!selection) return "ignored";
    const { botId, explicit } = selection;
    const reminderDraft = makeReminder?.(botId);
    if (makeReminder && !reminderDraft) return "ignored";

    const receivedAt = this.clock.now();
    const isGuildChannel = location.kind === "guild" && location.parentChannelId === undefined;
    const inline = isGuildChannel && source === "message" && this.settings.bots?.[botId]?.replyMode !== "thread";
    const startThread = isGuildChannel && !inline;
    // The parent-channel key may already point to a thread created by an earlier release or a slash command.
    const key = conversationKeyFor(location, message.authorId, botId, inline ? "inline" : undefined);
    let history: readonly ChatMessage[] = [];
    if (location.kind === "guild") {
      if (source === "message") void this.chat.triggerTyping(location).catch(() => {});
      if (!reminderDraft && this.settings.historyLimit > 0) {
        const requested = this.settings.historyLimit + (source === "message" ? 1 : 0);
        const recent = await this.chat.fetchHistory(location, requested);
        history = recent.filter((entry) => entry.id !== message.id && entry.createdAt <= message.createdAt)
          .slice(-this.settings.historyLimit);
      }
    }

    const staleBinding = explicit ? undefined : candidates.find((candidate) => candidate.bindingMode === "explicit");
    const existing = startThread ? undefined : staleBinding
      ?? candidates.find((candidate) => candidate.botId === botId)
      ?? (candidates.length === 1 ? candidates[0] : undefined);
    const stored = existing ?? await this.conversations.getOrCreate(key, async () => ({
      key,
      conversationId: this.newConversationId(),
      botId,
      userId: message.authorId,
      target: startThread ? await this.chat.getOrCreateThread(message, source) : location,
    }));
    if (!isAllowed(this.settings.allowlist, stored.target, roleIds, this.conversations)) return "ignored";
    if (startThread && staleBinding) {
      await this.conversations.bind(staleBinding.key, botId, false, this.newConversationId);
    }
    const conversation = stored.botId !== botId || (stored.bindingMode === "explicit") !== explicit
      ? await this.conversations.bind(stored.key, botId, explicit, this.newConversationId)
      : stored;
    if (conversation.historySince !== undefined) {
      const historySince = conversation.historySince;
      history = history.filter((entry) => entry.createdAt > historySince);
    }

    if (source === "command" && !reminderDraft) void this.chat.triggerTyping(conversation.target).catch(() => {});

    const reminder = reminderDraft ? { ...reminderDraft, conversationKey: conversation.key } : undefined;
    if (reminder) this.conversations.saveReminder(reminder);

    const outboundMessage = message.attachments
      ? { ...message, attachments: selectInboundAttachments(message.attachments) }
      : message;
    try {
      await this.gateway.dispatch({
        conversation, message: outboundMessage, history, receivedAt, source,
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
