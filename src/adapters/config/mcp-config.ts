import { isIP } from "node:net";
import { z } from "zod";
import { ConfigurationError } from "./configuration-error.js";

const commaList = z.string().transform((value) => value.split(",").map((entry) => entry.trim()));
const origin = z.url({ protocol: /^https?$/ }).refine((value) => new URL(value).origin === value);
const listenSchema = z.object({
  MCP_HOST: z.string().trim().min(1).default("127.0.0.1"),
  MCP_PORT: z.coerce.number().int().min(1).max(65_535).default(3030),
});
const schema = listenSchema.extend({
  MCP_BEARER_TOKEN: z.string().min(32).regex(/^[A-Za-z0-9._~+/-]+=*$/)
    .refine((value) => value !== "replace-with-a-long-random-mcp-token"),
  MCP_ALLOWED_IPS: commaList.pipe(z.array(z.string().refine((value) => isIP(value) !== 0))).optional(),
  MCP_ALLOWED_ORIGINS: commaList.pipe(z.array(origin)).optional(),
});

function parse<T>(definition: z.ZodType<T>, env: Readonly<Record<string, string | undefined>>) {
  const result = definition.safeParse(env);
  if (!result.success) {
    const names = new Set(result.error.issues.map(({ path }) => path[0]));
    throw new ConfigurationError(`Invalid MCP environment (${[...names].join(", ")})`);
  }
  return result.data;
}

export function parseMcpEnv(env: Readonly<Record<string, string | undefined>>) {
  return parse(schema, env);
}

export function parseMcpListenEnv(env: Readonly<Record<string, string | undefined>>) {
  return parse(listenSchema, env);
}

export function localMcpOrigin({ MCP_HOST: host, MCP_PORT: port }: z.infer<typeof listenSchema>) {
  if (host === "::" || host === "::1") return `http://[::1]:${port}`;
  if (host === "0.0.0.0") return `http://127.0.0.1:${port}`;
  if (host === "localhost" || (isIP(host) === 4 && host.startsWith("127."))) return `http://${host}:${port}`;
  throw new ConfigurationError("Local MCP requires a loopback or wildcard MCP_HOST.");
}
