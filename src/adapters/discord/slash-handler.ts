import { MessageFlags, type ChatInputCommandInteraction } from "discord.js";
import type {
  AskUseCase, RemindUseCase, RotateConversationUseCase, RotationResult, StatusUseCase,
} from "../../application/index.js";
import type { ChatLocation } from "../../domain/index.js";

export interface SlashCommandHandlers {
  ask: Pick<AskUseCase, "execute">;
  remind: Pick<RemindUseCase, "execute">;
  rotate: Pick<RotateConversationUseCase, "execute">;
  status: Pick<StatusUseCase, "execute">;
}

const askFeedback = {
  dispatched: "Prompt sent to Grok Bot.",
  ignored: "This conversation or bot route is not allowed.",
  "rate-limited": "The routine rate limit or cooldown was reached. Try again later.",
  "invalid-prompt": "Enter a prompt.",
};

const rotationFeedback: Record<RotationResult, string> = {
  rotated: "Started a new Grok conversation.",
  "no-conversation": "No active conversation here. Send the bot a message first.",
  denied: "This conversation is not allowed.",
};

export async function handleSlashInteraction(
  interaction: ChatInputCommandInteraction,
  resolveLocation: () => Promise<ChatLocation | undefined>,
  handlers: SlashCommandHandlers,
): Promise<void> {
  const cmd = interaction.commandName;
  if (cmd !== "ask" && cmd !== "remind" && cmd !== "new" && cmd !== "status") return;

  await interaction.deferReply(interaction.inGuild() ? { flags: MessageFlags.Ephemeral } : {});
  let reply: string;
  try {
    const location = await resolveLocation();
    const member = interaction.member;
    const roleIds = member ? (Array.isArray(member.roles) ? member.roles : [...member.roles.cache.keys()]) : [];
    const nickname = member && ("nickname" in member ? member.nickname : member.nick);
    const context = {
      authorName: nickname ?? interaction.user.globalName ?? interaction.user.username,
      userId: interaction.user.id, roleIds,
      interactionId: interaction.id, createdAt: interaction.createdTimestamp,
    };
    if (!location) {
      reply = "This channel is not supported.";
    } else if (cmd === "new") {
      reply = rotationFeedback[await handlers.rotate.execute({ ...context, location })];
    } else if (cmd === "ask") {
      const result = await handlers.ask.execute(
        { ...context, location },
        interaction.options.getString("prompt", true),
        interaction.options.getString("bot")?.trim(),
      );
      reply = askFeedback[result];
    } else if (cmd === "remind") {
      const result = await handlers.remind.execute(
        { ...context, location },
        interaction.options.getString("when", true),
        interaction.options.getString("message", true),
        interaction.options.getString("bot")?.trim(),
      );
      if (result.state === "dispatched") {
        reply = `Reminder request sent to Grok Bot for <t:${Math.floor(result.dueAt / 1_000)}:F>.`;
      } else if (result.state === "invalid-reminder") {
        reply = "Enter a message and a future time, such as `in 10 minutes` or an ISO timestamp with an offset.";
      } else {
        reply = askFeedback[result.state];
      }
    } else {
      const result = await handlers.status.execute({ ...context, location });
      if (result.state === "denied") {
        reply = "This conversation is not allowed.";
      } else {
        reply = [
          "Bridge: ready",
          `Route: ${result.botId ?? "none"}`,
          `Conversation: ${result.conversationId ?? "none"}`,
          result.budget
            ? `Hourly runs remaining: ${result.budget.routineRemaining}/${result.budget.routineLimit} for this routine, ${result.budget.globalRemaining}/${result.budget.globalLimit} globally`
            : "Hourly budget: no routine configured",
        ].join("\n");
      }
    }
  } catch (error) {
    await interaction.editReply("The bridge could not complete this command.");
    throw error;
  }
  await interaction.editReply(reply);
}
