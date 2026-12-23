import {
  resolveBotRoute, type BotRouting, type InboundMessage, type RateLimitDecision, type SlidingWindowRateLimit,
} from "../domain/index.js";
import {
  RoutineDeliveryError, type AgentDispatchRequest, type AgentGatewayPort, type ClockPort,
  type RoutineBudgetPort, type RoutineWebhookPort,
} from "./ports.js";

export class MultiBotRoutingUseCase {
  private readonly botIds: ReadonlySet<string>;

  constructor(private readonly routing: BotRouting, botIds: Iterable<string>) {
    this.botIds = new Set(botIds);
  }

  execute(message: Pick<InboundMessage, "location" | "roleIds">, explicitBotId?: string): string | undefined {
    const id = explicitBotId ?? resolveBotRoute(this.routing, message);
    return id !== undefined && this.botIds.has(id) ? id : undefined;
  }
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
      const decision = this.limiter.tryRun(routineId, conversation.userId, this.clock.now());
      if (decision !== "accepted") throw new RoutineRateLimitError(decision);

      await this.deliver({
        ...request,
        beforeRetry: () => {
          const retryDecision = this.limiter.tryRetry(routineId, this.clock.now());
          if (retryDecision !== "accepted") throw new RoutineRateLimitError(retryDecision);
        },
      });
    });
    const queueTail = dispatch.catch(() => {});
    this.pendingByChannel.set(channelId, queueTail);
    try {
      await dispatch;
    } finally {
      if (this.pendingByChannel.get(channelId) === queueTail) this.pendingByChannel.delete(channelId);
    }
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
