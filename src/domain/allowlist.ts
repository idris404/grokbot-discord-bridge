import { routingChannelId, type ChatLocation } from "./message.js";

export interface Allowlist {
  dmUserIds: readonly string[];
  guilds: Readonly<Record<string, {
    channelIds: readonly string[];
    roleIds?: readonly string[];
  }>>;
}

export function isAllowed(
  allowlist: Allowlist,
  location: ChatLocation,
  roleIds: readonly string[],
): boolean {
  if (location.kind === "dm") return allowlist.dmUserIds.includes(location.userId);

  if (!Object.hasOwn(allowlist.guilds, location.guildId)) return false;
  const guild = allowlist.guilds[location.guildId];
  return guild.channelIds.includes(routingChannelId(location)) &&
    (guild.roleIds === undefined || guild.roleIds.some((roleId) => roleIds.includes(roleId)));
}
