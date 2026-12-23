import { isAllowed, type Allowlist, type ChatLocation } from "../domain/index.js";
import type { ClockPort, ConversationRepositoryPort } from "./ports.js";
import { locateRoutedConversation, type MultiBotRoutingUseCase } from "./route-routine.js";

export interface RotateConversationInput {
  location: ChatLocation;
  userId: string;
  roleIds: readonly string[];
}

export type RotationResult = "rotated" | "no-conversation" | "denied";

export class RotateConversationUseCase {
  constructor(
    private readonly conversations: ConversationRepositoryPort,
    private readonly routing: MultiBotRoutingUseCase,
    private readonly allowlist: Allowlist,
    private readonly clock: ClockPort,
    private readonly newConversationId: () => string,
  ) {}

  async execute(input: RotateConversationInput): Promise<RotationResult> {
    const { location, userId, roleIds } = input;
    if (location.kind === "dm" && location.userId !== userId) return "denied";
    if (!isAllowed(this.allowlist, location, roleIds, this.conversations)) return "denied";

    const { conversation } = await locateRoutedConversation(this.conversations, this.routing, input);
    if (!conversation || !isAllowed(this.allowlist, conversation.target, roleIds, this.conversations)) return "no-conversation";

    const rotated = await this.conversations.rotate(conversation.key, this.newConversationId(), this.clock.now());
    return rotated ? "rotated" : "no-conversation";
  }
}
