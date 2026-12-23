import { routingChannelId, type InboundMessage } from "./message.js";

export interface BotRouting {
  channels: Readonly<Record<string, string>>;
  roles: Readonly<Record<string, string>>;
  defaultBotId?: string;
}

export function resolveBotSelection(routing: BotRouting, message: Pick<InboundMessage, "location" | "roleIds">) {
  const channelId = routingChannelId(message.location);
  if (Object.hasOwn(routing.channels, channelId)) return { botId: routing.channels[channelId], explicit: false };

  if (message.location.kind === "guild") {
    for (const [roleId, botId] of Object.entries(routing.roles)) {
      if (message.roleIds.includes(roleId)) return { botId, explicit: true };
    }
  }

  return routing.defaultBotId === undefined ? undefined : { botId: routing.defaultBotId, explicit: false };
}

export function resolveBotRoute(routing: BotRouting, message: Pick<InboundMessage, "location" | "roleIds">): string | undefined {
  return resolveBotSelection(routing, message)?.botId;
}
