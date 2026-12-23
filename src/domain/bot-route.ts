import { routingChannelId, type InboundMessage } from "./message.js";

export interface BotRouting {
  channels: Readonly<Record<string, string>>;
  roles: Readonly<Record<string, string>>;
  defaultBotId?: string;
}

export function resolveBotRoute(routing: BotRouting, message: Pick<InboundMessage, "location" | "roleIds">): string | undefined {
  const channelId = routingChannelId(message.location);
  if (Object.hasOwn(routing.channels, channelId)) return routing.channels[channelId];

  if (message.location.kind === "guild") {
    for (const [roleId, botId] of Object.entries(routing.roles)) {
      if (message.roleIds.includes(roleId)) return botId;
    }
  }

  return routing.defaultBotId;
}
