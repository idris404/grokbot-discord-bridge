import {
  resolveBotRoute, type BotRouting, type InboundMessage, type RateLimitDecision, type SlidingWindowRateLimit,
} from "../domain/index.js";
import type { AgentDispatchRequest, AgentGatewayPort, ClockPort, ConversationExchangeRepositoryPort, RoutineBudgetPort } from "./ports.js";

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
    private readonly webhook: AgentGatewayPort,
    private readonly clock: ClockPort,
    private readonly limiter: SlidingWindowRateLimit,
    private readonly routineIdsByBot: ReadonlyMap<string, string>,
    private readonly recap?: { repository: ConversationExchangeRepositoryPort; limit: number },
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

      const recap = this.recap && this.recap.limit > 0
        ? this.recap.repository.recordExchange(conversation, request.message, this.recap.limit)
        : undefined;
      await this.webhook.dispatch({
        ...request,
        ...(recap?.length ? { recap } : {}),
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
}
