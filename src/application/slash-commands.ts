import { conversationKeyFor, isAllowed, type Allowlist, type InboundMessage } from "../domain/index.js";
import type { HandleInboundMessageUseCase } from "./handle-inbound-message.js";
import type { ClockPort, ConversationRepositoryPort, RoutineBudgetPort } from "./ports.js";
import type { RotateConversationInput } from "./rotate-conversation.js";
import type { MultiBotRoutingUseCase } from "./route-routine.js";

export interface SlashCommandContext extends RotateConversationInput {
  interactionId: string;
  createdAt: number;
}

function commandMessage(context: SlashCommandContext, content: string): InboundMessage {
  return {
    id: context.interactionId, createdAt: context.createdAt, authorId: context.userId,
    content, location: context.location, roleIds: context.roleIds, mentionsBot: false, fromBot: false,
  };
}

function allowed(allowlist: Allowlist, { location, userId, roleIds }: RotateConversationInput): boolean {
  return (location.kind !== "dm" || location.userId === userId) && isAllowed(allowlist, location, roleIds);
}

export class AskUseCase {
  constructor(private readonly inbound: HandleInboundMessageUseCase) {}

  async execute(context: SlashCommandContext, prompt: string, botId?: string) {
    if (!prompt.trim()) return "invalid-prompt";
    return this.inbound.executeCommand(commandMessage(context, prompt), botId);
  }
}

function dueAt(when: string, now: number): number | undefined {
  const relative = /^(?:in\s+)?([1-9]\d*)\s*(s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hours?|d|days?)$/i.exec(when.trim());
  if (relative) {
    const units: Readonly<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
    const time = now + Number(relative[1]) * units[relative[2][0].toLowerCase()];
    return Number.isSafeInteger(time) && time <= 8.64e15 ? time : undefined;
  }

  const absolute = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(when.trim());
  if (!absolute) return undefined;
  const [, year, month, day] = absolute;
  const calendar = new Date(`${year}-${month}-${day}T00:00:00Z`);
  if (calendar.getUTCDate() !== Number(day) || calendar.getUTCMonth() + 1 !== Number(month)) return undefined;
  const time = Date.parse(absolute[0]);
  return time > now ? time : undefined;
}

type ReminderResult =
  | { state: "dispatched"; dueAt: number }
  | { state: "ignored" | "invalid-reminder" | "rate-limited" };

export class RemindUseCase {
  constructor(
    private readonly inbound: HandleInboundMessageUseCase,
    private readonly conversations: ConversationRepositoryPort,
    private readonly routing: MultiBotRoutingUseCase,
    private readonly routines: RoutineBudgetPort,
    private readonly allowlist: Allowlist,
    private readonly clock: ClockPort,
  ) {}

  async execute(context: SlashCommandContext, when: string, content: string, explicitBotId?: string): Promise<ReminderResult> {
    if (!allowed(this.allowlist, context)) return { state: "ignored" };
    const due = dueAt(when, this.clock.now());
    if (due === undefined || !content.trim()) return { state: "invalid-reminder" };

    const { location, userId } = context;
    const thread = explicitBotId === undefined && location.kind === "guild" && location.parentChannelId
      ? await this.conversations.findThreadConversation(location.channelId, userId)
      : undefined;
    const botId = this.routing.execute(context, explicitBotId ?? thread?.botId);
    const routineId = botId === undefined ? undefined : this.routines.routineIdFor(botId);
    if (!botId || !routineId) return { state: "ignored" };

    const state = await this.inbound.executeCommand(commandMessage(context, content), botId, {
      id: context.interactionId, routineId, dueAt: due, content, userId,
    });
    return state === "dispatched" ? { state, dueAt: due } : { state };
  }
}

export class StatusUseCase {
  constructor(
    private readonly conversations: ConversationRepositoryPort,
    private readonly routing: MultiBotRoutingUseCase,
    private readonly routines: RoutineBudgetPort,
    private readonly allowlist: Allowlist,
  ) {}

  async execute(context: RotateConversationInput) {
    if (!allowed(this.allowlist, context)) return { state: "denied" } as const;
    const { location, userId, roleIds } = context;
    const thread = location.kind === "guild" && location.parentChannelId
      ? await this.conversations.findThreadConversation(location.channelId, userId)
      : undefined;
    const botId = this.routing.execute(context, thread?.botId);
    const conversation = botId === undefined ? undefined
      : await this.conversations.findByTarget(location.channelId, userId, botId)
        ?? await this.conversations.find(conversationKeyFor(location, userId, botId));

    return {
      state: "ready" as const,
      botId,
      conversationId: conversation && isAllowed(this.allowlist, conversation.target, roleIds)
        ? conversation.conversationId
        : undefined,
      budget: botId === undefined ? undefined : this.routines.remainingBudget(botId),
    };
  }
}
