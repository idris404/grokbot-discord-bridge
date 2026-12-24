import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { ConfigurationError } from "./configuration-error.js";

export type EnvRecord = Readonly<Record<string, string | undefined>>;

export interface EnvFileSpec {
  path: string;
  required: boolean;
}

export interface EnvOverlayOptions {
  directory?: string;
  envFile?: string;
  envFiles?: readonly EnvFileSpec[];
  explicit?: boolean;
}

export interface EnvOverlayResult {
  env: NodeJS.ProcessEnv;
  fileValues: Record<string, string>;
  loadedFiles: string[];
  explicit: boolean;
}

export interface EnvOverrideInspection {
  overridden: string[];
  inheritedOnly: string[];
}

export const bridgeEnvKeys = [
  "DISCORD_BOT_TOKEN",
  "DISCORD_APPLICATION_ID",
  "DISCORD_GUILD_ID",
  "DISCORD_GUILD_IDS",
  "DISCORD_CHANNEL_ID",
  "DISCORD_CHANNEL_IDS",
  "DISCORD_DM_USER_ID",
  "DISCORD_DM_USER_IDS",
  "DISCORD_REPLY_MODE",
  "RECAP_LIMIT",
  "ROUTINE_WEBHOOK_URL",
  "ROUTINE_WEBHOOK_SECRET",
  "GROK_WEBHOOK_URL",
  "GROK_WEBHOOK_TOKEN",
  "BOTS_CONFIG_PATH",
  "SQLITE_PATH",
  "MCP_HOST",
  "MCP_PORT",
  "MCP_BEARER_TOKEN",
  "MCP_ALLOWED_IPS",
  "MCP_ALLOWED_ORIGINS",
  "PUBLIC_BASE_URL",
  "NGROK_DOMAIN",
  "NGROK_AUTHTOKEN",
] as const;

export function extractEnvFileArgs(argv: readonly string[]): { envFiles: string[]; rest: string[] } {
  const envFiles: string[] = [];
  const rest: string[] = [];
  let stopOptions = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (stopOptions) {
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      stopOptions = true;
      rest.push(arg);
      continue;
    }
    if (arg === "--env-file") {
      const next = argv[++i];
      if (!next || !next.trim()) {
        throw new ConfigurationError("Provide a file path after --env-file.");
      }
      envFiles.push(next);
      continue;
    }
    if (arg.startsWith("--env-file=")) {
      const value = arg.slice("--env-file=".length);
      if (!value.trim()) {
        throw new ConfigurationError("Provide a file path after --env-file=.");
      }
      envFiles.push(value);
      continue;
    }
    rest.push(arg);
  }
  return { envFiles, rest };
}

export function extractExecArgvEnvFiles(execArgv: readonly string[] = process.execArgv): EnvFileSpec[] {
  const specs: EnvFileSpec[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (arg === "--") break;
    if (arg.startsWith("--env-file=")) {
      const value = arg.slice("--env-file=".length);
      if (value) specs.push({ path: value, required: true });
    } else if (arg === "--env-file" && i + 1 < execArgv.length) {
      const value = execArgv[++i];
      if (value) specs.push({ path: value, required: true });
    } else if (arg.startsWith("--env-file-if-exists=")) {
      const value = arg.slice("--env-file-if-exists=".length);
      if (value) specs.push({ path: value, required: false });
    } else if (arg === "--env-file-if-exists" && i + 1 < execArgv.length) {
      const value = execArgv[++i];
      if (value) specs.push({ path: value, required: false });
    }
  }
  return specs;
}

export function resolveEnvFileSpecs(options: {
  directory?: string;
  cliEnvFiles?: readonly string[];
  execArgv?: readonly string[];
} = {}): { specs: EnvFileSpec[]; explicit: boolean } {
  const directory = resolve(options.directory ?? ".");
  if (options.cliEnvFiles && options.cliEnvFiles.length > 0) {
    return {
      specs: options.cliEnvFiles.map((filePath) => ({ path: resolve(directory, filePath), required: true })),
      explicit: true,
    };
  }
  const execSpecs = options.execArgv ? extractExecArgvEnvFiles(options.execArgv) : [];
  if (execSpecs.length > 0) {
    return {
      specs: execSpecs.map((spec) => ({ path: resolve(directory, spec.path), required: spec.required })),
      explicit: true,
    };
  }
  return { specs: [{ path: resolve(directory, ".env"), required: false }], explicit: false };
}

export function parseEnvContent(content: string): Record<string, string> {
  const parsed = parseEnv(content);
  const values: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "__proto__" || value === undefined) continue;
    values[key] = value;
  }
  return values;
}

export function overlayEnvValues(
  baseEnv: EnvRecord | undefined,
  fileValues: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  if (baseEnv) {
    for (const [key, value] of Object.entries(baseEnv)) {
      if (key === "__proto__" || value === undefined) continue;
      Object.defineProperty(merged, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  for (const [key, value] of Object.entries(fileValues)) {
    if (key === "__proto__") continue;
    Object.defineProperty(merged, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return merged;
}

export function readEnvFile(filePath: string, required: boolean, defaultDotEnv = false): Record<string, string> | undefined {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      if (!required) return undefined;
      throw new ConfigurationError("Env file not found. Check --env-file.");
    }
    throw new ConfigurationError(
      defaultDotEnv
        ? "Could not read .env. Check that the file is readable."
        : "Could not read the env file. Check that the file is readable.",
    );
  }
  return parseEnvContent(content);
}

export function loadEnvOverlay(
  baseEnv: EnvRecord = process.env,
  options: EnvOverlayOptions = {},
): EnvOverlayResult {
  const directory = resolve(options.directory ?? ".");
  const defaultPath = resolve(directory, ".env");
  let specs: readonly EnvFileSpec[];
  let explicit: boolean;
  if (options.envFiles && options.envFiles.length > 0) {
    specs = options.envFiles.map((spec) => ({ path: resolve(directory, spec.path), required: spec.required }));
    explicit = options.explicit ?? true;
  } else if (options.envFile !== undefined) {
    specs = [{ path: resolve(directory, options.envFile), required: true }];
    explicit = options.explicit ?? true;
  } else {
    specs = [{ path: defaultPath, required: false }];
    explicit = options.explicit ?? false;
  }

  const fileValues: Record<string, string> = Object.create(null);
  const loadedFiles: string[] = [];
  for (const spec of specs) {
    const isDefault = !spec.required && spec.path === defaultPath;
    const parsed = readEnvFile(spec.path, spec.required, isDefault);
    if (parsed === undefined) continue;
    loadedFiles.push(spec.path);
    for (const [key, value] of Object.entries(parsed)) {
      if (key === "__proto__") continue;
      fileValues[key] = value;
    }
  }

  return {
    env: overlayEnvValues(baseEnv, fileValues),
    fileValues,
    loadedFiles,
    explicit,
  };
}

export function inspectEnvOverrides(
  inheritedEnv: EnvRecord,
  fileValues: Readonly<Record<string, string>>,
  keys: Iterable<string> = bridgeEnvKeys,
): EnvOverrideInspection {
  const overridden: string[] = [];
  const inheritedOnly: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (!Object.hasOwn(inheritedEnv, key) || inheritedEnv[key] === undefined) continue;
    if (Object.hasOwn(fileValues, key)) {
      if (inheritedEnv[key] !== fileValues[key]) overridden.push(key);
    } else {
      inheritedOnly.push(key);
    }
  }
  return { overridden, inheritedOnly };
}
