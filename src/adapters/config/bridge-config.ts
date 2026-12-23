import { readFile } from "node:fs/promises";
import { z } from "zod";

export const discordIdSchema = z.string().regex(/^\d{17,20}$/);
const botId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const fieldName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const guildPolicy = z.strictObject({
  channelIds: z.array(discordIdSchema),
  roleIds: z.array(discordIdSchema).optional(),
});

const webhook = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password;
  }),
  auth: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("none") }),
    z.strictObject({ type: z.literal("bearer"), tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/) }),
  ]),
  payload: z.strictObject({ message: fieldName, context: fieldName, conversation: fieldName })
    .refine((fields) => new Set(Object.values(fields)).size === 3),
});

const botsSchema = z.strictObject({
  allowlist: z.strictObject({
    dmUserIds: z.array(discordIdSchema),
    guilds: z.record(discordIdSchema, guildPolicy),
  }),
  historyLimit: z.number().int().min(0).max(99).default(10),
  routing: z.strictObject({
    channels: z.record(discordIdSchema, botId),
    roles: z.record(discordIdSchema, botId),
    defaultBotId: botId.optional(),
  }),
  bots: z.record(botId, z.strictObject({ webhook })),
}).superRefine(({ bots, routing }, ctx) => {
  const destinations = [...Object.values(routing.channels), ...Object.values(routing.roles)];
  if (routing.defaultBotId) destinations.push(routing.defaultBotId);
  if (destinations.some((id) => !Object.hasOwn(bots, id))) {
    ctx.addIssue({ code: "custom", path: ["routing"], message: "Every route must refer to a configured bot" });
  }
});

const envSchema = z.object({
  DISCORD_BOT_TOKEN: z.string().trim().min(1).refine((value) => value !== "replace-with-discord-bot-token"),
  BOTS_CONFIG_PATH: z.string().trim().min(1).default("bots.config.json"),
});

function validate<T>(result: z.ZodSafeParseResult<T>, name: string): T {
  if (result.success) return result.data;
  const paths = result.error.issues.map(({ path }) => path[0]).filter((key) => key !== undefined);
  const fields = paths.length ? ` (${[...new Set(paths)].join(", ")})` : "";
  throw new Error(`Invalid ${name}${fields}`);
}

export function parseBridgeEnv(env: Readonly<Record<string, string | undefined>>) {
  return validate(envSchema.safeParse(env), "bridge environment");
}

export function parseBotsConfig(input: unknown) {
  return validate(botsSchema.safeParse(input), "bots configuration");
}

export async function loadBotsConfig(path: string) {
  let input: unknown;
  try {
    input = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error("Could not read the bots configuration as JSON");
  }
  return parseBotsConfig(input);
}
