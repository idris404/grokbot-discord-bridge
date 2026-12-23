import {
  conversationKeyFor, resolveBotSelection, type BotRouting, type Conversation, type InboundMessage, type RateLimitDecision, type SlidingWindowRateLimit,
} from "../domain/index.js";
import type { AgentDispatchRequest, AgentGatewayPort, ClockPort, ConversationRepositoryPort, RoutineBudgetPort } from "./ports.js";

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
    private readonly webhook: AgentGatewayPort,
    private readonly clock: ClockPort,
    private readonly limiter: SlidingWindowRateLimit,
    private readonly routineIdsByBot: ReadonlyMap<string, string>,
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

      await this.webhook.dispatch({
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
}
