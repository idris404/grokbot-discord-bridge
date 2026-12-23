import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  OutboundAccessDeniedError, type AddReactionUseCase, type FetchHistoryUseCase,
  type SendProactiveMessageUseCase, type SendReplyUseCase, type TriggerTypingUseCase,
} from "../../application/index.js";
import { discordIdSchema } from "../config/bridge-config.js";

export interface DiscordToolUseCases {
  reply: SendReplyUseCase;
  send: SendProactiveMessageUseCase;
  history: FetchHistoryUseCase;
  typing: TriggerTypingUseCase;
  react: AddReactionUseCase;
}

const target = {
  channelId: discordIdSchema,
  conversationKey: z.string().min(1).max(256).optional(),
};
const content = z.string().max(20_000).refine((value) => value.trim().length > 0);

async function call(action: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const result = await action();
    return { content: [{ type: "text", text: result === undefined ? "OK" : JSON.stringify(result) }] };
  } catch (error) {
    const text = error instanceof OutboundAccessDeniedError ? error.message : "Discord operation failed";
    return { isError: true, content: [{ type: "text", text }] };
  }
}

export function createDiscordToolServer(useCases: DiscordToolUseCases): McpServer {
  const server = new McpServer({ name: "grokbot-discord-bridge", version: "0.1.0" });
  server.registerTool("discord_reply", {
    description: "Reply to a Discord message or a known conversation",
    inputSchema: { ...target, content, messageId: discordIdSchema.optional() },
  }, (input) => call(() => useCases.reply.execute(input)));

  server.registerTool("discord_send", {
    description: "Send a proactive message to an allowed Discord channel",
    inputSchema: { ...target, content },
  }, (input) => call(() => useCases.send.execute(input)));

  server.registerTool("discord_typing", {
    description: "Show a typing indicator in an allowed Discord channel",
    inputSchema: target,
  }, (input) => call(() => useCases.typing.execute(input)));

  server.registerTool("discord_history", {
    description: "Fetch recent messages from an allowed Discord channel",
    inputSchema: { ...target, limit: z.number().int().min(1).max(100).default(10) },
  }, (input) => call(() => useCases.history.execute(input)));

  server.registerTool("discord_react", {
    description: "Add an emoji reaction to a message in an allowed Discord channel",
    inputSchema: { ...target, messageId: discordIdSchema, emoji: z.string().trim().min(1).max(128) },
  }, (input) => call(() => useCases.react.execute(input)));
  return server;
}
