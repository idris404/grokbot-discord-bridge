import { loadBotsConfig, parseBridgeEnv } from "../adapters/config/bridge-config.js";
import { DiscordGateway } from "../adapters/discord/discord-gateway.js";
import { InMemoryConversationRepository } from "../adapters/in-memory/conversation-repository.js";
import { HandleInboundMessageUseCase, type AgentGatewayPort } from "../application/index.js";

export const mainLayer = "main";

export async function startBridge(env: Readonly<Record<string, string | undefined>>) {
  const settings = parseBridgeEnv(env);
  const config = await loadBotsConfig(settings.BOTS_CONFIG_PATH);
  const chat = new DiscordGateway();
  const conversations = new InMemoryConversationRepository();
  const gateway: AgentGatewayPort = { dispatch: async () => {} };
  const handleInbound = new HandleInboundMessageUseCase(chat, gateway, conversations, { now: Date.now }, config);

  await chat.connect(
    settings.DISCORD_BOT_TOKEN,
    (message) => handleInbound.execute(message),
    () => console.error("Discord Gateway operation failed"),
  );
  return () => chat.close();
}
