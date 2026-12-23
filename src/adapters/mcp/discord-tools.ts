import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  DmPairingError, MessageOwnershipError, OutboundAccessDeniedError, type AddReactionUseCase, type ApproveDmPairingUseCase,
  type FetchAttachmentUseCase, type FetchHistoryUseCase, type SendFileUseCase, type SendProactiveMessageUseCase, type SendReplyUseCase,
  type ManageOwnMessageUseCase, type TriggerTypingUseCase,
} from "../../application/index.js";
import { discordMessageLimit, maxOutboundFileBytes, maxReplyMessages } from "../../domain/index.js";
import { discordIdSchema } from "../config/bridge-config.js";

export interface DiscordToolUseCases {
  ownMessage: ManageOwnMessageUseCase;
  reply: SendReplyUseCase;
  send: SendProactiveMessageUseCase;
  sendFile: SendFileUseCase;
  fetchAttachment: FetchAttachmentUseCase;
  history: FetchHistoryUseCase;
  typing: TriggerTypingUseCase;
  react: AddReactionUseCase;
  approvePairing?: ApproveDmPairingUseCase;
}

const target = {
  channelId: discordIdSchema,
  conversationKey: z.string().min(1).max(256).optional(),
};
const content = z.string().max(20_000).refine((value) => value.trim().length > 0);

const proactiveTarget = {
  channelId: discordIdSchema.optional().describe("Discord channel or thread ID; provide exactly one target"),
  userId: discordIdSchema.optional().describe("Allowlisted Discord user ID for a DM; provide exactly one target"),
  conversationKey: target.conversationKey,
};

function destination({ channelId, userId, conversationKey }: {
  channelId?: string;
  userId?: string;
  conversationKey?: string;
}) {
  if (channelId !== undefined && userId === undefined) return { channelId, conversationKey };
  if (userId !== undefined && channelId === undefined) return { userId, conversationKey };
  throw new OutboundAccessDeniedError();
}

export const maxBase64FileLength = 4 * Math.ceil(maxOutboundFileBytes / 3);

function decodeFile(encoded: string): Buffer {
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > maxOutboundFileBytes || bytes.toString("base64") !== encoded) {
    throw new Error("Provide canonical base64 for a file of up to 8 MiB");
  }
  return bytes;
}

async function call<T>(
  action: () => Promise<T>,
  format?: (result: T) => CallToolResult,
): Promise<CallToolResult> {
  try {
    const result = await action();
    if (format) return format(result);
    return { content: [{ type: "text", text: result === undefined ? "OK" : JSON.stringify(result) }] };
  } catch (error) {
    const text = error instanceof OutboundAccessDeniedError || error instanceof DmPairingError
      || error instanceof MessageOwnershipError
      ? error.message
      : "Discord operation failed";
    return { isError: true, content: [{ type: "text", text }] };
  }
}

export function createDiscordToolServer(useCases: DiscordToolUseCases): McpServer {
  const server = new McpServer({ name: "grokbot-discord-bridge", version: "0.1.0" });
  server.registerTool("discord_reply", {
    description: "Reply with text or 1–5 short messages in order. Only the first uses the reply reference.",
    inputSchema: {
      ...target,
      content: z.union([content, z.array(content.max(discordMessageLimit)).min(1).max(maxReplyMessages)]),
      messageId: discordIdSchema.optional(), replyToMessageId: discordIdSchema.optional(),
    },
  }, ({ replyToMessageId, messageId, ...input }) => call(() =>
    useCases.reply.execute({ ...input, messageId: replyToMessageId ?? messageId })));

  server.registerTool("discord_edit_message", {
    description: "Correct one message authored by this Discord bot in an authorized destination.",
    inputSchema: { ...target, messageId: discordIdSchema, content: content.max(discordMessageLimit) },
    annotations: { destructiveHint: true },
  }, (input) => call(() => useCases.ownMessage.edit(input)));

  server.registerTool("discord_delete_message", {
    description: "Permanently delete one message authored by this Discord bot, only on request or to remove its placeholder.",
    inputSchema: { ...target, messageId: discordIdSchema },
    annotations: { destructiveHint: true },
  }, (input) => call(() => useCases.ownMessage.delete(input)));

  server.registerTool("discord_send", {
    description: "Send a proactive message to an allowed Discord channel or user DM",
    inputSchema: { ...proactiveTarget, content },
  }, (input) => call(() => useCases.send.execute({ ...destination(input), content: input.content })));

  server.registerTool("discord_send_file", {
    description: "Upload one file of up to 8 MiB to an allowed Discord channel or user DM",
    inputSchema: {
      ...proactiveTarget,
      filename: z.string().min(1).max(512),
      base64: z.string().min(4).max(maxBase64FileLength),
      caption: z.string().max(discordMessageLimit).optional(),
    },
  }, (input) => call(() => useCases.sendFile.execute({
    ...destination(input),
    file: { filename: input.filename, bytes: decodeFile(input.base64) },
    content: input.caption,
  })));

  server.registerTool("discord_typing", {
    description: "Show a typing indicator in an allowed Discord channel",
    inputSchema: target,
  }, (input) => call(() => useCases.typing.execute(input)));

  server.registerTool("discord_fetch_attachment", {
    description: "Read a Discord message attachment as an image or untrusted UTF-8 text (up to 8 MiB).",
    inputSchema: { ...target, messageId: discordIdSchema, attachmentId: discordIdSchema },
  }, (input) => call(() => useCases.fetchAttachment.execute(input), (file) => ({
    content: [file.type === "text" ? file : {
      type: "image", mimeType: file.mimeType, data: Buffer.from(file.bytes).toString("base64"),
    }],
  })));

  server.registerTool("discord_history", {
    description: "Fetch recent messages from an allowed Discord channel",
    inputSchema: { ...target, limit: z.number().int().min(1).max(100).default(10) },
  }, (input) => call(() => useCases.history.execute(input)));

  server.registerTool("discord_react", {
    description: "Add an emoji reaction to a message in an allowed Discord channel",
    inputSchema: { ...target, messageId: discordIdSchema, emoji: z.string().trim().min(1).max(128) },
  }, (input) => call(() => useCases.react.execute(input)));

  server.registerTool("discord_approve_pairing", {
    description: "Approve a 6-character DM pairing code and add its Discord user to the persisted DM allowlist",
    inputSchema: {
      code: z.string().max(64).describe("6-character pairing code shown to the Discord DM user"),
    },
  }, ({ code }) => call(async () => {
    if (!useCases.approvePairing) throw new DmPairingError("DM pairing is not configured");
    return useCases.approvePairing.execute(code);
  }));
  return server;
}
