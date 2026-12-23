import { routingChannelId, type ChatLocation } from "./message.js";

export interface Allowlist {
  dmUserIds: readonly string[];
  guilds: Readonly<Record<string, {
    channelIds?: readonly string[] | "*";
    roleIds?: readonly string[];
  }>>;
}

export interface DmAllowlistReader {
  isDmUserAllowed?(userId: string): boolean;
}

export function isDmUserAllowed(
  allowlist: Allowlist,
  userId: string,
  pairedDmUsers?: DmAllowlistReader,
): boolean {
  return allowlist.dmUserIds.includes(userId) || Boolean(pairedDmUsers?.isDmUserAllowed?.(userId));
}

export function isAllowed(
  allowlist: Allowlist,
  location: ChatLocation,
  roleIds: readonly string[],
  pairedDmUsers?: DmAllowlistReader,
): boolean {
  if (location.kind === "dm") return isDmUserAllowed(allowlist, location.userId, pairedDmUsers);

  if (!Object.hasOwn(allowlist.guilds, location.guildId)) return false;
  const { channelIds, roleIds: allowedRoleIds } = allowlist.guilds[location.guildId];
  return (channelIds === undefined || channelIds === "*" || channelIds.includes(routingChannelId(location))) &&
    (allowedRoleIds === undefined || allowedRoleIds.some((roleId) => roleIds.includes(roleId)));
}
