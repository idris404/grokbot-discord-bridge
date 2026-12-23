import {
  conversationKeyFor, resolveBotSelection, type BotRouting, type Conversation, type ConversationExchange,
  type InboundMessage, type RateLimitDecision, type SlidingWindowRateLimit,
} from "../domain/index.js";
import {
  RoutineDeliveryError, type AgentDispatchRequest, type AgentGatewayPort, type ClockPort,
  type ConversationExchangeRepositoryPort, type ConversationRepositoryPort, type RoutineBudgetPort, type RoutineWebhookPort,
} from "./ports.js";
import type { ConversationFeedback } from "./conversation-feedback.js";

export class MultiBotRoutingUseCase {
  private readonly botIds: ReadonlySet<string>;

  constructor(private readonly routing: BotRouting, botIds: Iterable<string>) {
    this.botIds = new Set(botIds);
  }

  execute(message: Pick<InboundMessage, "location" | "roleIds">, explicitBotId?: string): string | undefined {
    return this.select(message, [], explicitBotId)?.botId;
  }

  select(message: Pick<InboundMessage, "location" | "roleIds">, conversations: readonly Conversation[], explicitBotId?: string) {
    const bound = conversations.find(({ bindingMode, botId }) => bindingMode === "explicit" && this.botIds.has(botId));
    const requested = explicitBotId ?? bound?.botId;
    const selection = requested === undefined
      ? resolveBotSelection(this.routing, message)
      : { botId: requested, explicit: true };
    return selection && this.botIds.has(selection.botId) ? selection : undefined;
  }
}

export async function locateRoutedConversation(
  conversations: ConversationRepositoryPort,
  routing: MultiBotRoutingUseCase,
  input: Pick<InboundMessage, "location" | "roleIds"> & { userId: string },
) {
  const { location, userId } = input;
  const candidates = await conversations.listByTarget(location.channelId, userId);
  const route = routing.select(input, candidates);
  if (!route) return {};
  const { botId } = route;
  const existing = candidates.find((candidate) => candidate.botId === botId)
    ?? await conversations.find(conversationKeyFor(location, userId, botId));
  return { botId, conversation: existing?.botId === botId ? existing : undefined };
}

export class RoutineRateLimitError extends Error {
  constructor(readonly decision: Exclude<RateLimitDecision, "accepted">) {
    super(`Routine dispatch blocked by ${decision}`);
  }
}

export class DispatchRoutineUseCase implements AgentGatewayPort, RoutineBudgetPort {
  private readonly pendingByChannel = new Map<string, Promise<void>>();

  constructor(
    private readonly webhook: RoutineWebhookPort,
    private readonly clock: ClockPort,
    private readonly limiter: SlidingWindowRateLimit,
    private readonly routineIdsByBot: ReadonlyMap<string, string>,
    private readonly fallback?: { bots: ReadonlyMap<string, string>; log(message: string): void },
    private readonly recap?: { repository: ConversationExchangeRepositoryPort; limit: number },
    private readonly feedback?: ConversationFeedback,
  ) {}

  routineIdFor(botId: string): string | undefined {
    return this.routineIdsByBot.get(botId);
  }

  remainingBudget(botId: string) {
    const routineId = this.routineIdFor(botId);
    return routineId === undefined ? undefined : this.limiter.remaining(routineId, this.clock.now());
  }

  async dispatch(request: AgentDispatchRequest): Promise<void> {
    const { conversation } = request;
    const channelId = conversation.target.channelId;
    const routineId = this.routineIdFor(conversation.botId);
    if (!routineId) throw new Error("No routine configured for this bot");

    const pending = this.pendingByChannel.get(channelId) ?? Promise.resolve();
    const dispatch = pending.then(async () => {
      const decision = request.skipUserCooldown
        ? this.limiter.tryRunWithoutUserCooldown(routineId, this.clock.now())
        : this.limiter.tryRun(routineId, conversation.userId, this.clock.now());
      if (decision !== "accepted") throw new RoutineRateLimitError(decision);

      const recap = this.recordRecap(conversation, request);
      const cancel = this.feedback?.start(request);
      try {
        await this.deliver({
          ...request,
          ...(recap?.length ? { recap } : {}),
          beforeRetry: () => {
            const retryDecision = this.limiter.tryRetry(routineId, this.clock.now());
            if (retryDecision !== "accepted") throw new RoutineRateLimitError(retryDecision);
          },
        });
      } catch (error) {
        cancel?.();
        throw error;
      }
    });
    const queueTail = dispatch.catch(() => {});
    this.pendingByChannel.set(channelId, queueTail);
    try {
      await dispatch;
    } finally {
      if (this.pendingByChannel.get(channelId) === queueTail) this.pendingByChannel.delete(channelId);
    }
  }

  private recordRecap(conversation: Conversation, request: AgentDispatchRequest) {
    if (!this.recap || this.recap.limit <= 0) return undefined;
    const batch = request.messages?.length ? request.messages : [request.message];
    let recap: readonly ConversationExchange[] | undefined;
    for (const entry of batch) {
      const prior = this.recap.repository.recordExchange(conversation, entry, this.recap.limit);
      if (recap === undefined) recap = prior;
    }
    return recap;
  }

  private async deliver(request: AgentDispatchRequest): Promise<void> {
    const primaryBotId = request.conversation.botId;
    const fallbackBotId = this.fallback?.bots.get(primaryBotId);
    if (!fallbackBotId) return this.webhook.dispatch(request);

    try {
      await this.webhook.dispatch(request);
      this.fallback?.log(`Webhook accepted by primary bot ${primaryBotId}`);
    } catch (error) {
      if (!(error instanceof RoutineDeliveryError)) throw error;
      const reason = typeof error.reason === "number" ? `HTTP ${error.reason}` : error.reason;
      const route = `primary bot ${primaryBotId} (${reason}), fallback bot ${fallbackBotId}`;
      const routineId = this.routineIdFor(fallbackBotId);
      if (!routineId) throw error;

      const decision = this.limiter.tryRetry(routineId, this.clock.now());
      if (decision !== "accepted") {
        this.fallback?.log(`Webhook fallback blocked by ${decision}: ${route}`);
        throw error;
      }

      try {
        await this.webhook.dispatch(request, fallbackBotId);
      } catch (fallbackError) {
        const failure = fallbackError instanceof RoutineDeliveryError ? fallbackError.message : "delivery failed";
        this.fallback?.log(`Webhook fallback failed: ${route} (${failure})`);
        throw error;
      }
      this.fallback?.log(`Webhook accepted by fallback bot ${fallbackBotId} after primary bot ${primaryBotId} failed (${reason})`);
    }
  }
}
