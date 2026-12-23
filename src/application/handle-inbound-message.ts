import {
  isAllowed,
  conversationKeyFor,
  type Allowlist,
  type ChatMessage,
  type InboundMessage,
} from "../domain/index.js";
import { MultiBotRoutingUseCase, RoutineRateLimitError } from "./route-routine.js";
import type { AgentGatewayPort, ChatPlatformPort, ClockPort, ConversationRepositoryPort } from "./ports.js";

export class HandleInboundMessageUseCase {
  constructor(
    private readonly chat: ChatPlatformPort,
    private readonly gateway: AgentGatewayPort,
    private readonly conversations: ConversationRepositoryPort,
    private readonly clock: ClockPort,
    private readonly settings: { allowlist: Allowlist; historyLimit: number },
    private readonly routing: MultiBotRoutingUseCase,
    private readonly newConversationId: () => string,
  ) {}

  async execute(message: InboundMessage, explicitBotId?: string): Promise<"ignored" | "dispatched" | "rate-limited"> {
    const { location, roleIds } = message;
    if (message.fromBot || (location.kind === "guild" && !message.mentionsBot)) return "ignored";
    if (location.kind === "dm" && location.userId !== message.authorId) return "ignored";
    if (!isAllowed(this.settings.allowlist, location, roleIds)) return "ignored";

    const botId = this.routing.execute(message, explicitBotId);
    if (!botId) return "ignored";

    const receivedAt = this.clock.now();
    const key = conversationKeyFor(location, message.authorId, botId);
    let history: readonly ChatMessage[] = [];
    if (location.kind === "guild") {
      await this.chat.triggerTyping(location);
      if (this.settings.historyLimit > 0) {
        const recent = await this.chat.fetchHistory(location, this.settings.historyLimit + 1);
        history = recent.filter((entry) => entry.id !== message.id && entry.createdAt <= message.createdAt)
          .slice(-this.settings.historyLimit);
      }
    }

    const existing = await this.conversations.findByTarget(location.channelId, message.authorId, botId);
    const conversation = existing ?? await this.conversations.getOrCreate(key, async () => ({
      key,
      conversationId: this.newConversationId(),
      botId,
      userId: message.authorId,
      target: location.kind === "guild" ? await this.chat.getOrCreateThread(message) : location,
    }));
    if (conversation.historySince !== undefined) {
      const historySince = conversation.historySince;
      history = history.filter((entry) => entry.createdAt > historySince);
    }

    try {
      await this.gateway.dispatch({ conversation, message, history, receivedAt });
    } catch (error) {
      if (error instanceof RoutineRateLimitError) return "rate-limited";
      throw error;
    }
    return "dispatched";
  }
}
