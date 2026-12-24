import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { loadBridgeConfig } from "../adapters/config/bridge-config.js";
import { parseMcpEnv } from "../adapters/config/mcp-config.js";
import { DiscordGateway } from "../adapters/discord/discord-gateway.js";
import { SqliteRepository } from "../adapters/sqlite/sqlite-repository.js";
import { RoutineWebhookGateway } from "../adapters/webhook/routine-webhook-gateway.js";
import {
  DmPairingApprovalRateLimit, DmPairingRateLimit, SlidingWindowRateLimit, dmPairingCodeLength, pairingCodeFromBytes,
} from "../domain/index.js";
import { createMcpApp } from "../adapters/mcp/http-server.js";
import {
  AddReactionUseCase, ApproveDmPairingUseCase, AskUseCase, AuthorizeOutboundTarget, ChallengeDmPairingUseCase,
  ConversationFeedback, DispatchRoutineUseCase, FetchAttachmentUseCase, FetchHistoryUseCase, ManageOwnMessageUseCase, HandleInboundMessageUseCase, MultiBotRoutingUseCase, RemindUseCase,
  RotateConversationUseCase, StatusUseCase, SendFileUseCase, SendProactiveMessageUseCase, SendReplyUseCase,
  TriggerTypingUseCase,
} from "../application/index.js";

export const mainLayer = "main";

export async function startBridge(env: Readonly<Record<string, string | undefined>>) {
  const { settings, config } = await loadBridgeConfig(env);
  const mcp = parseMcpEnv(env);
  const chat = new DiscordGateway();
  const clock = { now: Date.now };
  const botIds = Object.keys(config.bots);
  const fallbacks = new Map<string, string>();
  for (const [id, bot] of Object.entries(config.bots)) {
    if (bot.fallbackBotId !== undefined) fallbacks.set(id, bot.fallbackBotId);
  }
  const routing = new MultiBotRoutingUseCase(config.routing, botIds);
  const webhook = new RoutineWebhookGateway(config.bots, env, clock);
  const conversations = SqliteRepository.open(settings.SQLITE_PATH);
  const feedback = new ConversationFeedback(chat, config.conversation);
  const gateway = new DispatchRoutineUseCase(
    webhook,
    clock,
    new SlidingWindowRateLimit(config.userCooldownMs),
    new Map(botIds.map((id) => [id, config.bots[id].routineId ?? id])),
    { bots: fallbacks, log: (message) => console.info(message) },
    { repository: conversations, limit: config.recapLimit },
    feedback,
  );
  const rotate = new RotateConversationUseCase(conversations, routing, config.allowlist, clock, randomUUID);
  const dmPairing = new ChallengeDmPairingUseCase(
    chat,
    conversations,
    clock,
    new DmPairingRateLimit(),
    () => pairingCodeFromBytes(randomBytes(dmPairingCodeLength)),
    { allowlist: config.allowlist },
  );
  const handleInbound = new HandleInboundMessageUseCase(
    chat, gateway, conversations, clock, config, routing, randomUUID, dmPairing, (message) => console.error(message),
  );
  const authorize = new AuthorizeOutboundTarget(chat, conversations, config.allowlist);
  const app = createMcpApp({
    bearerToken: mcp.MCP_BEARER_TOKEN,
    allowedIps: mcp.MCP_ALLOWED_IPS,
    allowedOrigins: mcp.MCP_ALLOWED_ORIGINS,
  }, {
    reply: new SendReplyUseCase(
      chat, authorize, config.recapLimit > 0 ? { repository: conversations, clock } : undefined, feedback,
      config.conversation.replyDelayMs,
    ),
    send: new SendProactiveMessageUseCase(chat, authorize),
    sendFile: new SendFileUseCase(chat, authorize),
    ownMessage: new ManageOwnMessageUseCase(chat, authorize),
    fetchAttachment: new FetchAttachmentUseCase(chat, authorize),
    history: new FetchHistoryUseCase(chat, authorize),
    typing: new TriggerTypingUseCase(chat, authorize),
    react: new AddReactionUseCase(chat, authorize),
    approvePairing: new ApproveDmPairingUseCase(conversations, clock, new DmPairingApprovalRateLimit()),
  });

  try {
    await chat.connect(
      settings.DISCORD_BOT_TOKEN,
      (message) => handleInbound.execute(message),
      () => console.error("Discord Gateway operation failed"),
      {
        ask: new AskUseCase(handleInbound),
        remind: new RemindUseCase(handleInbound, gateway, config.allowlist, clock, conversations),
        rotate,
        status: new StatusUseCase(conversations, routing, gateway, config.allowlist),
      },
    );
    const server = serve({ fetch: app.fetch, hostname: mcp.MCP_HOST, port: mcp.MCP_PORT });
    if (!server.listening) await once(server, "listening");
    let stopping: Promise<void> | undefined;
    return () => {
      stopping ??= (async () => {
        feedback.close();
        try {
          await handleInbound.close();
        } finally {
          chat.close();
          server.close(() => conversations.close());
        }
      })();
      return stopping;
    };
  } catch (error) {
    feedback.close();
    chat.close();
    conversations.close();
    throw error;
  }
}
