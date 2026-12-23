import {
  isAllowed,
  routingChannelId,
  conversationKeyFor,
  selectInboundAttachments,
  type Allowlist,
  type ChatMessage,
  type Conversation,
  type InboundMessage,
  type Reminder,
} from "../domain/index.js";
import type { ChallengeDmPairingUseCase } from "./dm-pairing.js";
import { MultiBotRoutingUseCase, RoutineRateLimitError } from "./route-routine.js";
import {
  RoutineDeliveryError,
  type AgentDispatchRequest,
  type AgentGatewayPort,
  type ChatPlatformPort,
  type ClockPort,
  type ConversationRepositoryPort,
} from "./ports.js";

export type InboundCommandResult = "ignored" | "dispatched" | "rate-limited";
export type InboundMessageResult = InboundCommandResult | "pairing-sent" | "pairing-rate-limited";

interface BufferedEntry {
  arrival: number;
  message: InboundMessage;
  inline: boolean;
}

interface PendingBurst {
  conversation: Conversation;
  entries: BufferedEntry[];
  timer: ReturnType<typeof setTimeout>;
  promise: Promise<InboundCommandResult>;
  resolve: (result: InboundCommandResult) => void;
  reject: (error: unknown) => void;
}

export class HandleInboundMessageUseCase {
  private readonly pendingBursts = new Map<string, PendingBurst>();
  private readonly preparing = new Set<Promise<void>>();
  private readonly flushingBursts = new Set<Promise<void>>();
  private nextArrival = 0;
  private closed = false;

  constructor(
    private readonly chat: ChatPlatformPort,
    private readonly gateway: AgentGatewayPort,
    private readonly conversations: ConversationRepositoryPort,
    private readonly clock: ClockPort,
    private readonly settings: {
      allowlist: Allowlist;
      historyLimit: number;
      conversation?: {
        replyToBotTrigger?: boolean;
        replyWindowMinutes?: number;
        replyChannelIds?: readonly string[];
        burstWindowMs?: number;
      };
      bots?: Readonly<Record<string, { replyMode: "inline" | "thread" }>>;
    },
    private readonly routing: MultiBotRoutingUseCase,
    private readonly newConversationId: () => string,
    private readonly dmPairing?: Pick<ChallengeDmPairingUseCase, "execute">,
    private readonly logError?: (message: string) => void,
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

  async flush(): Promise<void> {
    await Promise.all([...this.preparing]);
    for (const [key, batch] of [...this.pendingBursts]) {
      this.triggerFlush(key, batch);
    }
    await Promise.all([...this.flushingBursts]);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }

  private async dispatch(
    message: InboundMessage,
    source: "message" | "command",
    explicitBotId?: string,
    makeReminder?: (botId: string) => Omit<Reminder, "conversationKey"> | undefined,
  ): Promise<InboundCommandResult> {
    let finishPreparing!: () => void;
    const preparing = new Promise<void>((resolve) => { finishPreparing = resolve; });
    this.preparing.add(preparing);
    const donePreparing = () => {
      this.preparing.delete(preparing);
      finishPreparing();
    };

    try {
      const arrival = ++this.nextArrival;
      const policy = this.settings.conversation;
      const burstWindowMs = source === "message" ? (policy?.burstWindowMs ?? 0) : 0;
      const burstEnabled = burstWindowMs > 0;
      const bufferBurst = burstEnabled && !this.closed;
      const { location, roleIds } = message;
      if (message.fromBot) return "ignored";
      if (location.kind === "dm" && location.userId !== message.authorId) return "ignored";
      if (!isAllowed(this.settings.allowlist, location, roleIds, this.conversations)) return "ignored";

      const needsReply = source === "message" && location.kind === "guild" && !message.mentionsBot;
      if (needsReply && (!policy?.replyToBotTrigger || !message.referenceId ||
        (policy.replyChannelIds && !policy.replyChannelIds.includes(routingChannelId(location))))) return "ignored";

      const reference = message.referenceId ? await this.chat.fetchReference(location, message.referenceId) : undefined;
      if (needsReply) {
        if (!reference?.fromSelf || !policy) return "ignored";
        const age = this.clock.now() - reference.createdAt;
        const replyWindowMinutes = policy.replyWindowMinutes ?? 30;
        if (!(age >= 0 && age < replyWindowMinutes * 60_000)) return "ignored";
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
        if (!bufferBurst && !reminderDraft && this.settings.historyLimit > 0) {
          history = await this.fetchHistory(location, [message], source);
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

      const outboundMessage = message.attachments
        ? { ...message, attachments: selectInboundAttachments(message.attachments) }
        : message;

      if (bufferBurst) {
        const queued = this.enqueueBurst(conversation, { arrival, message: outboundMessage, inline }, burstWindowMs);
        donePreparing();
        return queued;
      }

      if (conversation.historySince !== undefined) {
        const historySince = conversation.historySince;
        history = history.filter((entry) => entry.createdAt > historySince);
      }

      if (source === "command" && !reminderDraft) void this.chat.triggerTyping(conversation.target).catch(() => {});

      const reminder = reminderDraft ? { ...reminderDraft, conversationKey: conversation.key } : undefined;
      if (reminder) this.conversations.saveReminder(reminder);

      donePreparing();
      return this.sendDispatch({
        conversation,
        message: outboundMessage,
        history,
        receivedAt,
        source,
        ...(burstEnabled ? { skipUserCooldown: true } : {}),
        ...(inline ? { replyToMessageId: outboundMessage.id } : {}),
        ...(reminder ? { reminder } : {}),
      }, burstEnabled);
    } finally {
      donePreparing();
    }
  }

  private async fetchHistory(
    location: InboundMessage["location"],
    messages: readonly InboundMessage[],
    source: "message" | "command",
  ): Promise<readonly ChatMessage[]> {
    const requested = this.settings.historyLimit + (source === "message" ? messages.length : 0);
    const recent = await this.chat.fetchHistory(location, requested);
    const ids = new Set(messages.map(({ id }) => id));
    const latestCreatedAt = messages[messages.length - 1].createdAt;
    return recent
      .filter((entry) => !ids.has(entry.id) && entry.createdAt <= latestCreatedAt)
      .slice(-this.settings.historyLimit);
  }

  private enqueueBurst(
    conversation: Conversation,
    entry: BufferedEntry,
    burstWindowMs: number,
  ): Promise<InboundCommandResult> {
    const existing = this.pendingBursts.get(conversation.key);
    if (existing) {
      const sameSession =
        existing.conversation.conversationId === conversation.conversationId &&
        existing.conversation.botId === conversation.botId &&
        existing.conversation.target.channelId === conversation.target.channelId;
      if (sameSession) {
        existing.conversation = conversation;
        existing.entries.push(entry);
        return existing.promise;
      }
      this.triggerFlush(conversation.key, existing);
    }

    let resolve!: (result: InboundCommandResult) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<InboundCommandResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const batch: PendingBurst = {
      conversation,
      entries: [entry],
      timer: setTimeout(() => this.triggerFlush(conversation.key, batch), burstWindowMs),
      promise,
      resolve,
      reject,
    };
    this.pendingBursts.set(conversation.key, batch);
    return promise;
  }

  private triggerFlush(key: string, batch: PendingBurst): Promise<void> {
    if (this.pendingBursts.get(key) !== batch) return Promise.resolve();
    this.pendingBursts.delete(key);
    clearTimeout(batch.timer);
    const running = this.flushBatch(batch).finally(() => this.flushingBursts.delete(running));
    this.flushingBursts.add(running);
    return running;
  }

  private async flushBatch(batch: PendingBurst): Promise<void> {
    const ordered = [...batch.entries].sort((a, b) =>
      (a.message.createdAt - b.message.createdAt) || (a.arrival - b.arrival),
    );
    const last = ordered[ordered.length - 1];
    const { conversation } = batch;
    const { message, inline } = last;
    const messages = ordered.map((entry) => entry.message);
    let history: readonly ChatMessage[] = [];
    try {
      if (message.location.kind === "guild" && this.settings.historyLimit > 0) {
        history = await this.fetchHistory(message.location, messages, "message");
        if (conversation.historySince !== undefined) {
          const historySince = conversation.historySince;
          history = history.filter((entry) => entry.createdAt > historySince);
        }
      }
    } catch (error) {
      this.logUndeliveredBurst(conversation.key, messages, error);
      batch.reject(error);
      return;
    }
    try {
      const result = await this.sendDispatch({
        conversation,
        message,
        ...(messages.length > 1 ? { messages } : {}),
        history,
        receivedAt: this.clock.now(),
        source: "message",
        skipUserCooldown: true,
        ...(inline ? { replyToMessageId: message.id } : {}),
      }, true);
      batch.resolve(result);
    } catch (error) {
      batch.reject(error);
    }
  }

  private async sendDispatch(request: AgentDispatchRequest, logUndelivered = false): Promise<InboundCommandResult> {
    const messages = request.messages?.length ? request.messages : [request.message];
    try {
      await this.gateway.dispatch(request);
    } catch (error) {
      if (logUndelivered) this.logUndeliveredBurst(request.conversation.key, messages, error);
      if (error instanceof RoutineRateLimitError) return "rate-limited";
      throw error;
    }
    return "dispatched";
  }

  private logUndeliveredBurst(conversationKey: string, messages: readonly InboundMessage[], error: unknown): void {
    const reason = error instanceof RoutineRateLimitError
      ? error.decision
      : error instanceof RoutineDeliveryError
        ? (typeof error.reason === "number" ? `HTTP ${error.reason}` : error.reason)
        : "dispatch-error";
    const ids = messages.map(({ id }) => id).join(",");
    this.logError?.(`Burst dispatch undelivered (${reason}): conversation=${conversationKey} messageIds=[${ids}]`);
  }
}
