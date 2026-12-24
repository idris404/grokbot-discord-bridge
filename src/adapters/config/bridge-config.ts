import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { defaultReplyDelayMs } from "../../domain/index.js";
import { ConfigurationError } from "./configuration-error.js";

type Environment = Readonly<Record<string, string | undefined>>;

export const discordIdSchema = z.string().regex(/^\d{17,20}$/);
const botId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const fieldName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const guildPolicy = z.strictObject({
  channelIds: z.union([z.array(discordIdSchema), z.literal("*")]).optional(),
  roleIds: z.array(discordIdSchema).optional(),
});

const secretEnv = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
const reservedHeaders = new Set([
  "authorization", "connection", "content-length", "content-type", "host", "idempotency-key",
  "transfer-encoding", "x-grok-signature",
]);
const headerName = z.string().regex(/^[!#$%&'*+.^_`|~0-9a-z-]+$/i)
  .refine((value) => !reservedHeaders.has(value.toLowerCase()));

export const routineWebhookUrlSchema = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return !url.username && !url.password && !url.hash && (url.protocol === "https:" || loopback);
});

const webhookSchema = z.strictObject({
  url: routineWebhookUrlSchema,
  auth: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("none") }),
    z.strictObject({ type: z.literal("bearer"), tokenEnv: secretEnv }),
    z.strictObject({ type: z.literal("header"), name: headerName, tokenEnv: secretEnv }),
    z.strictObject({ type: z.literal("hmac-sha256"), secretEnv }),
  ]),
  payload: z.strictObject({
    message: fieldName, context: fieldName, conversation: fieldName, attachments: fieldName.optional(),
    messageFormat: z.enum(["object", "text"]).default("object"),
  }).refine(({ message, context, conversation, attachments }) => {
    const fields = [message, context, conversation, ...(attachments === undefined ? [] : [attachments])];
    return new Set(fields).size === fields.length;
  }),
  timeoutMs: z.number().int().min(1).max(60_000).default(10_000),
  maxRetries: z.number().int().min(0).max(5).default(2),
  initialRetryDelayMs: z.number().int().min(1).max(10_000).default(250),
  maxRetryDelayMs: z.number().int().min(1).max(60_000).default(10_000),
}).refine((config) => config.initialRetryDelayMs <= config.maxRetryDelayMs);

export type RoutineWebhookConfig = z.infer<typeof webhookSchema>;

const replyMode = z.enum(["inline", "thread"]).default("inline");

const recapLimit = z.number().int().min(0).max(99);

const botsSchema = z.strictObject({
  allowlist: z.strictObject({
    dmUserIds: z.array(discordIdSchema),
    guilds: z.record(discordIdSchema, guildPolicy),
  }),
  conversation: z.strictObject({
    replyDelayMs: z.number().int().min(0).max(5000).default(defaultReplyDelayMs),
    typingTimeoutSeconds: z.number().int().min(1).max(600).default(120),
    autoReactions: z.boolean().default(false),
    replyToBotTrigger: z.boolean().default(false),
    replyWindowMinutes: z.number().int().min(1).max(1440).default(30),
    replyChannelIds: z.array(discordIdSchema).optional(),
    burstWindowMs: z.number().int().min(0).max(10_000).default(0),
  }).prefault({}),
  recapLimit: recapLimit.default(10),
  historyLimit: z.number().int().min(0).max(99).default(30),
  routing: z.strictObject({
    channels: z.record(discordIdSchema, botId),
    roles: z.record(discordIdSchema, botId),
    defaultBotId: botId.optional(),
  }),
  userCooldownMs: z.number().int().min(0).max(3_600_000).default(3_000),
  bots: z.record(botId, z.strictObject({
    replyMode,
    fallbackBotId: botId.optional(),
    routineId: z.string().min(1).max(128).optional(),
    webhook: webhookSchema,
  })),
}).superRefine(({ bots, routing }, ctx) => {
  for (const [id, bot] of Object.entries(bots)) {
    if (bot.fallbackBotId === undefined) continue;
    if (bot.fallbackBotId === id || !Object.hasOwn(bots, bot.fallbackBotId)) {
      ctx.addIssue({
        code: "custom", path: ["bots", id, "fallbackBotId"],
        message: "fallbackBotId must reference a different configured bot",
      });
    }
  }
  const destinations = [...Object.values(routing.channels), ...Object.values(routing.roles)];
  if (routing.defaultBotId) destinations.push(routing.defaultBotId);
  if (destinations.some((id) => !Object.hasOwn(bots, id))) {
    ctx.addIssue({ code: "custom", path: ["routing"], message: "Every route must refer to a configured bot" });
  }
});

const envSchema = z.object({
  DISCORD_BOT_TOKEN: z.string().trim().min(1).refine((value) => value !== "replace-with-discord-bot-token"),
  SQLITE_PATH: z.string().trim().min(1).default("./data/bridge.sqlite"),
  BOTS_CONFIG_PATH: z.string().trim().min(1).default("bots.config.json"),
});

const optionalIdList = z.string().transform((value) => value.split(",").map((id) => id.trim()))
  .pipe(z.array(discordIdSchema)).optional();

const singleBotEnvSchema = z.object({
  ROUTINE_WEBHOOK_URL: routineWebhookUrlSchema,
  ROUTINE_WEBHOOK_SECRET: z.string().refine((value) => Boolean(value.trim()) && !value.startsWith("replace-with-")),
  DISCORD_GUILD_IDS: optionalIdList,
  DISCORD_CHANNEL_IDS: optionalIdList,
  DISCORD_DM_USER_IDS: optionalIdList,
  DISCORD_REPLY_MODE: replyMode,
  RECAP_LIMIT: z.string().regex(/^\d+$/).transform(Number).pipe(recapLimit).optional(),
});

function configFromEnv(env: Environment) {
  const secretName = env.ROUTINE_WEBHOOK_SECRET === undefined && env.GROK_WEBHOOK_TOKEN !== undefined
    ? "GROK_WEBHOOK_TOKEN"
    : "ROUTINE_WEBHOOK_SECRET";
  const allChannels = env.DISCORD_CHANNEL_IDS === undefined && env.DISCORD_CHANNEL_ID?.trim() === "*";
  const values = validate(singleBotEnvSchema.safeParse({
    ROUTINE_WEBHOOK_URL: env.ROUTINE_WEBHOOK_URL ?? env.GROK_WEBHOOK_URL,
    ROUTINE_WEBHOOK_SECRET: env[secretName],
    DISCORD_GUILD_IDS: env.DISCORD_GUILD_IDS ?? env.DISCORD_GUILD_ID,
    DISCORD_CHANNEL_IDS: env.DISCORD_CHANNEL_IDS ?? (allChannels ? undefined : env.DISCORD_CHANNEL_ID),
    DISCORD_DM_USER_IDS: env.DISCORD_DM_USER_IDS ?? env.DISCORD_DM_USER_ID,
    DISCORD_REPLY_MODE: env.DISCORD_REPLY_MODE,
    RECAP_LIMIT: env.RECAP_LIMIT,
  }), "single-bot environment (bots.config.json is missing)");
  return parseBotsConfig({
    recapLimit: values.RECAP_LIMIT,
    allowlist: {
      dmUserIds: values.DISCORD_DM_USER_IDS ?? [],
      guilds: Object.fromEntries((values.DISCORD_GUILD_IDS ?? []).map((id) => [
        id, { channelIds: allChannels ? "*" : values.DISCORD_CHANNEL_IDS ?? [] },
      ])),
    },
    routing: { channels: {}, roles: {}, defaultBotId: "primary" },
    bots: {
      primary: {
        replyMode: values.DISCORD_REPLY_MODE,
        webhook: {
          url: values.ROUTINE_WEBHOOK_URL,
          auth: { type: "bearer", tokenEnv: secretName },
          payload: { message: "message", context: "history", conversation: "conversation" },
        },
      },
    },
  });
}

function validate<T>(result: z.ZodSafeParseResult<T>, name: string): T {
  if (result.success) return result.data;
  const paths = result.error.issues.map(({ path }) => path[0]).filter((key) => key !== undefined);
  const fallbackIssue = result.error.issues.find(({ path }) => path[0] === "bots" && path[2] === "fallbackBotId");
  if (fallbackIssue) throw new ConfigurationError(`Invalid ${name} (fallbackBotId): ${fallbackIssue.message}`);
  const fields = paths.length ? ` (${[...new Set(paths)].join(", ")})` : "";
  throw new ConfigurationError(`Invalid ${name}${fields}`);
}

export function parseBridgeEnv(env: Environment) {
  return validate(envSchema.safeParse(env), "bridge environment");
}

export function parseBotsConfig(input: unknown) {
  return validate(botsSchema.safeParse(input), "bots configuration");
}

export async function loadBotsConfig(path: string, fallbackEnv?: Environment) {
  let input: unknown;
  try {
    input = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      if (fallbackEnv) return configFromEnv(fallbackEnv);
      throw new ConfigurationError("Bots configuration file not found. Check BOTS_CONFIG_PATH.");
    }
    throw new ConfigurationError("Could not read the bots configuration as JSON");
  }
  return parseBotsConfig(input);
}

export async function loadBridgeConfig(env: Environment, directory?: string) {
  const settings = parseBridgeEnv(env);
  const config = await loadBotsConfig(
    directory === undefined ? settings.BOTS_CONFIG_PATH : resolve(directory, settings.BOTS_CONFIG_PATH),
    env.BOTS_CONFIG_PATH === undefined ? env : undefined,
  );
  return { settings, config };
}
