import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { loadBotsConfig, parseBridgeEnv } from "../adapters/config/bridge-config.js";
import { parseMcpEnv } from "../adapters/config/mcp-config.js";
import { DiscordGateway } from "../adapters/discord/discord-gateway.js";
import { InMemoryConversationRepository } from "../adapters/in-memory/conversation-repository.js";
import { RoutineWebhookGateway } from "../adapters/webhook/routine-webhook-gateway.js";
import { SlidingWindowRateLimit } from "../domain/index.js";
import { createMcpApp } from "../adapters/mcp/http-server.js";
import {
  AddReactionUseCase, AuthorizeOutboundTarget, DispatchRoutineUseCase, FetchHistoryUseCase,
  HandleInboundMessageUseCase, MultiBotRoutingUseCase,
  SendProactiveMessageUseCase, SendReplyUseCase, TriggerTypingUseCase,
} from "../application/index.js";

export const mainLayer = "main";

export async function startBridge(env: Readonly<Record<string, string | undefined>>) {
  const settings = parseBridgeEnv(env);
  const mcp = parseMcpEnv(env);
  const config = await loadBotsConfig(settings.BOTS_CONFIG_PATH);
  const chat = new DiscordGateway();
  const conversations = new InMemoryConversationRepository();
  const clock = { now: Date.now };
  const botIds = Object.keys(config.bots);
  const routing = new MultiBotRoutingUseCase(config.routing, botIds);
  const gateway = new DispatchRoutineUseCase(
    new RoutineWebhookGateway(config.bots, env, clock),
    clock,
    new SlidingWindowRateLimit(config.userCooldownMs),
    new Map(botIds.map((id) => [id, config.bots[id].routineId ?? id])),
  );
  const handleInbound = new HandleInboundMessageUseCase(chat, gateway, conversations, clock, config, routing, randomUUID);
  const authorize = new AuthorizeOutboundTarget(chat, conversations, config.allowlist);
  const app = createMcpApp({
    bearerToken: mcp.MCP_BEARER_TOKEN,
    allowedIps: mcp.MCP_ALLOWED_IPS,
    allowedOrigins: mcp.MCP_ALLOWED_ORIGINS,
  }, {
    reply: new SendReplyUseCase(chat, authorize),
    send: new SendProactiveMessageUseCase(chat, authorize),
    history: new FetchHistoryUseCase(chat, authorize),
    typing: new TriggerTypingUseCase(chat, authorize),
    react: new AddReactionUseCase(chat, authorize),
  });

  await chat.connect(
    settings.DISCORD_BOT_TOKEN,
    (message) => handleInbound.execute(message),
    () => console.error("Discord Gateway operation failed"),
  );

  try {
    const server = serve({ fetch: app.fetch, hostname: mcp.MCP_HOST, port: mcp.MCP_PORT });
    if (!server.listening) await once(server, "listening");
    return () => {
      server.close(() => chat.close());
    };
  } catch (error) {
    chat.close();
    throw error;
  }
}
