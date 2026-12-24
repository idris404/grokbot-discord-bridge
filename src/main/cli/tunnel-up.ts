import { spawn } from "node:child_process";
import { mkdir, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CONFIG_EXIT_CODE, ConfigurationError, formatConfigurationError } from "../../adapters/config/configuration-error.js";
import { loadEnvOverlay } from "../../adapters/config/env-file.js";
import { parseMcpListenEnv } from "../../adapters/config/mcp-config.js";
import { publicBaseUrl } from "./settings.js";
import { runUp, supervise, validateEffectiveBridgeConfig, type SupervisedChild, type UpOptions } from "./up.js";

export type TunnelProvider = "ngrok" | "tailscale";

interface TunnelOptions extends UpOptions {
  lockPath?: string;
  fetcher?: typeof fetch;
  healthIntervalMs?: number;
  spawnTunnel?: (command: TunnelProvider, args: string[], directory: string, env: NodeJS.ProcessEnv) => SupervisedChild;
}

const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function tunnelSettings(provider: TunnelProvider, env: NodeJS.ProcessEnv) {
  const { MCP_HOST: host, MCP_PORT: port } = parseMcpListenEnv(env);
  const localHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  const target = `http://${localHost.includes(":") && !localHost.startsWith("[") ? `[${localHost}]` : localHost}:${port}`;
  const base = env.PUBLIC_BASE_URL ?? (provider === "ngrok" && env.NGROK_DOMAIN ? `https://${env.NGROK_DOMAIN}` : "");
  const publicUrl = new URL(publicBaseUrl(base));
  if (publicUrl.protocol !== "https:") throw new ConfigurationError("Set PUBLIC_BASE_URL to the tunnel's public HTTPS URL.");

  const tunnelEnv: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "Path", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot"]) {
    if (env[key] !== undefined) tunnelEnv[key] = env[key];
  }

  if (provider === "tailscale") {
    return { target, publicUrl, tunnelEnv, args: ["funnel", `--https=${publicUrl.port || 443}`, target] };
  }

  const domain = env.NGROK_DOMAIN ?? publicUrl.hostname;
  if (domain.length > 253 || !hostname.test(domain)) throw new ConfigurationError("Set NGROK_DOMAIN to an ngrok hostname.");
  if (!env.NGROK_AUTHTOKEN || !/^[!-~]+$/.test(env.NGROK_AUTHTOKEN)) {
    throw new ConfigurationError("Set NGROK_AUTHTOKEN privately in the environment or .env.");
  }
  tunnelEnv.NGROK_AUTHTOKEN = env.NGROK_AUTHTOKEN;
  return { target, publicUrl, tunnelEnv, args: ["http", `--url=https://${domain}`, target] };
}

async function probeHealth(fetcher: typeof fetch, url: string, signal: AbortSignal) {
  try {
    const response = await fetcher(url, {
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      headers: { "User-Agent": "grokbot-discord-bridge-health" },
    });
    if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("application/json") || !response.body) {
      await response.body?.cancel();
      return false;
    }

    // The health endpoint returns a short JSON response. Bound reads from external endpoints.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let body = "";
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return JSON.parse(body + decoder.decode())?.ok === true;
        bytes += value.byteLength;
        if (bytes > 1_024) return false;
        body += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel();
    }
  } catch {
    return false;
  }
}

function quietSpawn(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return spawn(command, args, { cwd, env, stdio: "ignore" });
}

export async function runTunnelUp(provider: TunnelProvider, options: TunnelOptions = {}): Promise<number> {
  const directory = resolve(options.directory ?? ".");
  const out = options.print ?? ((line: string) => console.error(line));
  const envOptions = { envFile: options.envFile, envFiles: options.envFiles };
  let env: NodeJS.ProcessEnv;
  let loadedFiles: string[];
  let explicit: boolean;
  try {
    ({ env, loadedFiles, explicit } = loadEnvOverlay(options.env ?? process.env, {
      directory,
      ...envOptions,
    }));
  } catch (error) {
    if (error instanceof ConfigurationError) {
      out(formatConfigurationError(error));
      return CONFIG_EXIT_CODE;
    }
    throw error;
  }
  const childEnvFileArgs = explicit ? loadedFiles.flatMap((filePath) => ["--env-file", filePath]) : [];
  const { args, target, publicUrl, tunnelEnv } = tunnelSettings(provider, env);
  const lockPath = options.lockPath ?? join(homedir(), ".grokbot-discord-bridge-tunnel.lock");
  const fetcher = options.fetcher ?? fetch;
  const spawnTunnel = options.spawnTunnel ?? quietSpawn;

  try {
    if (options.validateConfig) {
      await options.validateConfig(directory, env, envOptions);
    } else {
      await validateEffectiveBridgeConfig(directory, env);
    }
  } catch (error) {
    if (error instanceof ConfigurationError) {
      out(formatConfigurationError(error));
      return CONFIG_EXIT_CODE;
    }
    throw error;
  }

  let remainingLines = 100;
  const print = (line: string) => {
    if (remainingLines === 0) return;
    out(line);
    remainingLines -= 1;
    if (remainingLines === 0) out("Supervisor log limit reached. Health checks and restarts will continue.");
  };

  try {
    await mkdir(lockPath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ConfigurationError("A tunnel supervisor already holds the lock. See docs/TUNNELS.md for recovery.");
    }
    throw error;
  }

  const stop = new AbortController();
  const run = async (start: () => Promise<number>) => {
    try {
      return await start();
    } finally {
      stop.abort();
    }
  };

  try {
    print(`Starting the bridge and ${provider} tunnel supervisor.`);
    const common = { ...options, env, directory, print, stop: stop.signal };
    const results = await Promise.allSettled([
      run(() => runUp({
        ...common,
        validateConfig: async () => {},
        restartOnCleanExit: true,
        spawnBridge: options.spawnBridge ?? ((entryPath, cwd, bridgeEnv) =>
          quietSpawn(process.execPath, [entryPath, ...childEnvFileArgs], cwd, bridgeEnv)),
        health: (signal) => probeHealth(fetcher, `${target}/healthz`, signal),
      })),
      run(() => supervise({
        ...common,
        name: "Tunnel",
        restartOnCleanExit: true,
        restartSignal: provider === "tailscale" ? "SIGINT" : undefined,
        spawnTask: () => spawnTunnel(provider, args, directory, tunnelEnv),
        health: (signal) => probeHealth(fetcher, `${publicUrl.href.replace(/\/$/, "")}/healthz`, signal),
      })),
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      if (result.value !== 0) return result.value;
    }
    return 0;
  } finally {
    await rmdir(lockPath);
  }
}
