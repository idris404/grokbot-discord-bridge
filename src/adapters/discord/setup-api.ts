import { ChannelType, PermissionFlagsBits } from "discord.js";
import { z } from "zod";
import { discordIdSchema } from "../config/bridge-config.js";

const guild = z.object({ id: discordIdSchema, name: z.string() });
const permissionBits = z.string().regex(/^\d+$/).transform((value) => BigInt(value));
const role = z.object({ id: discordIdSchema, permissions: permissionBits });
const member = z.object({ roles: z.array(discordIdSchema), pending: z.boolean().optional() });
const overwrite = z.object({
  id: discordIdSchema,
  type: z.union([z.literal(0), z.literal(1)]),
  allow: permissionBits,
  deny: permissionBits,
});
const channel = guild.extend({ type: z.number(), permission_overwrites: z.array(overwrite).optional() });

const intentFlags = (1 << 18) | (1 << 19);
export const messageContentHint = "Enable Message Content Intent in Discord Developer Portal → Bot → Privileged Gateway Intents.";

export const channelPermissions = {
  ViewChannel: PermissionFlagsBits.ViewChannel,
  SendMessages: PermissionFlagsBits.SendMessages,
  ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory,
  CreatePublicThreads: PermissionFlagsBits.CreatePublicThreads,
  SendMessagesInThreads: PermissionFlagsBits.SendMessagesInThreads,
};

export function isTextChannel(candidate: z.output<typeof channel>) {
  return candidate.type === ChannelType.GuildText || candidate.type === ChannelType.GuildAnnouncement;
}

export function missingChannelPermissions(
  guildId: string,
  botId: string,
  botMember: z.output<typeof member>,
  roles: z.output<typeof role>[],
  overwrites: z.output<typeof overwrite>[],
) {
  const roleIds = new Set(botMember.roles);
  let flags = 0n;
  for (const role of roles) {
    if (role.id === guildId || roleIds.has(role.id)) flags |= role.permissions;
  }
  if ((flags & PermissionFlagsBits.Administrator) !== 0n) return [];

  const everyone = overwrites.find(({ id, type }) => type === 0 && id === guildId);
  if (everyone) flags = (flags & ~everyone.deny) | everyone.allow;

  let denied = 0n;
  let allowed = 0n;
  for (const entry of overwrites) {
    if (entry.type !== 0 || !roleIds.has(entry.id)) continue;
    denied |= entry.deny;
    allowed |= entry.allow;
  }
  flags = (flags & ~denied) | allowed;

  const personal = overwrites.find(({ id, type }) => type === 1 && id === botId);
  if (personal) flags = (flags & ~personal.deny) | personal.allow;

  return Object.entries(channelPermissions).filter(([, bit]) => (flags & bit) === 0n).map(([name]) => name);
}

const applicationSchema = z.object({
  id: discordIdSchema,
  flags: z.number().int().optional(),
});

export function isPlaceholderToken(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized.startsWith("replace-with-") || normalized === "replace-me" || normalized.startsWith("replace-me-");
}

export function createDiscordSetupApi(token: string, fetcher: typeof fetch) {
  async function get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const response = await fetcher(`https://discord.com/api/v10${path}`, {
      method: "GET",
      headers: { authorization: `Bot ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Discord REST request failed");
    }
    return schema.parse(await response.json());
  }

  async function botUser() {
    return get("/users/@me", z.object({ id: discordIdSchema, bot: z.literal(true) }));
  }

  async function application() {
    const app = await get("/applications/@me", applicationSchema);
    return {
      applicationId: app.id,
      hasMessageContent: ((app.flags ?? 0) & intentFlags) !== 0,
    };
  }

  return {
    botUser,
    application,
    async identity() {
      const user = await botUser();
      const app = await application();
      return {
        botId: user.id,
        applicationId: app.applicationId,
        hasMessageContent: app.hasMessageContent,
      };
    },
    async guilds() {
      const firstPath = "/users/@me/guilds";
      let page = await get(firstPath, z.array(guild));
      const guilds = [...page];
      while (page.length === 200) {
        page = await get(`${firstPath}?after=${page[page.length - 1].id}`, z.array(guild));
        guilds.push(...page);
      }
      return guilds;
    },
    channels: (guildId: string) => get(`/guilds/${guildId}/channels`, z.array(channel)),
    member: (guildId: string, botId: string) => get(`/guilds/${guildId}/members/${botId}`, member),
    roles: (guildId: string) => get(`/guilds/${guildId}/roles`, z.array(role)),
  };
}
