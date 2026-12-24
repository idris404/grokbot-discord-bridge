import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { loadBridgeConfig } from "../../adapters/config/bridge-config.js";
import { CONFIG_EXIT_CODE, ConfigurationError, formatConfigurationError } from "../../adapters/config/configuration-error.js";
import { loadEnvOverlay, type EnvFileSpec } from "../../adapters/config/env-file.js";
import { parseMcpEnv } from "../../adapters/config/mcp-config.js";
import { RoutineWebhookGateway } from "../../adapters/webhook/routine-webhook-gateway.js";

export type StopSignal = "SIGINT" | "SIGTERM";

export interface SupervisedChild {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
}

export interface SignalSource {
  on(event: StopSignal, listener: () => void): unknown;
  off(event: StopSignal, listener: () => void): unknown;
}

export interface UpOptions {
  directory?: string;
  envFile?: string;
  envFiles?: readonly EnvFileSpec[];
  packagedEntryPath?: string;
  env?: NodeJS.ProcessEnv;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  stableResetMs?: number;
  shutdownTimeoutMs?: number;
  maxRestarts?: number;
  now?: () => number;
  print?: (line: string) => void;
  validateConfig?: (directory: string, env: NodeJS.ProcessEnv) => Promise<void>;
  build?: (directory: string, env: NodeJS.ProcessEnv) => Promise<void>;
  spawnBridge?: (entryPath: string, directory: string, env: NodeJS.ProcessEnv) => SupervisedChild;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  signals?: SignalSource;
}

export function computeBackoffMs(attempt: number, initialBackoffMs = 1_000, maxBackoffMs = 30_000): number {
  if (!Number.isSafeInteger(attempt) || attempt < 0) {
    throw new RangeError("Restart attempt must be a nonnegative integer");
  }
  if (!Number.isFinite(initialBackoffMs) || initialBackoffMs <= 0 || !Number.isFinite(maxBackoffMs) || maxBackoffMs < initialBackoffMs) {
    throw new RangeError("Backoff bounds must be positive finite durations with initial <= max");
  }
  return Math.min(maxBackoffMs, initialBackoffMs * 2 ** attempt);
}

function defaultBuild(directory: string, env: NodeJS.ProcessEnv): Promise<void> {
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise<void>((resolveBuild, rejectBuild) => {
    const child = spawn(npmCommand, ["run", "build"], { cwd: directory, env, stdio: "inherit" });
    child.once("error", rejectBuild);
    child.once("exit", (code, signal) => {
      if (code === 0 && signal === null) resolveBuild();
      else rejectBuild(new Error(`Bridge build failed (${signal ? `signal ${signal}` : `code ${code ?? 1}`}).`));
    });
  });
}

function defaultSpawnBridge(
  entryPath: string,
  directory: string,
  env: NodeJS.ProcessEnv,
  envFileArgs: readonly string[] = [],
): SupervisedChild {
  return spawn(process.execPath, [entryPath, ...envFileArgs], {
    cwd: directory,
    env,
    stdio: "inherit",
  });
}

async function defaultWait(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

function waitForExit(child: SupervisedChild): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolveExit) => {
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      resolveExit({ code, signal });
    };
    child.once("exit", finish);
    child.once("error", () => finish(1, null));
  });
}

async function resolveBridgeEntry(
  root: string,
  packagedEntry: string,
  env: NodeJS.ProcessEnv,
  build: (directory: string, env: NodeJS.ProcessEnv) => Promise<void>,
  print: (line: string) => void,
): Promise<string> {
  const localEntry = join(root, "dist", "main", "run.js");
  if (existsSync(localEntry)) return localEntry;

  const isSourceCheckout = existsSync(join(root, "tsconfig.json")) || existsSync(join(root, "src", "main", "run.ts"));
  if (isSourceCheckout || !existsSync(packagedEntry)) {
    print("dist/ is missing; building the bridge...");
    await build(root, env);
    if (!existsSync(localEntry)) {
      throw new Error("Bridge build completed without producing dist/main/run.js.");
    }
    return localEntry;
  }

  return packagedEntry;
}

async function loadEffectiveEnv(directory: string, env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const envPath = join(directory, ".env");
  let dotEnv: NodeJS.ProcessEnv = {};
  try {
    dotEnv = parseEnv(await readFile(envPath, "utf8"));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new ConfigurationError("Could not read .env. Check that the file is readable.");
    }
  }
  const merged: NodeJS.ProcessEnv = { ...dotEnv };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key !== "__proto__") merged[key] = value;
  }
  return merged;
}

export async function validateBridgeConfig(directory: string, env: NodeJS.ProcessEnv): Promise<void> {
  const effectiveEnv = await loadEffectiveEnv(directory, env);
  const { config } = await loadBridgeConfig(effectiveEnv, directory);
  parseMcpEnv(effectiveEnv);
  new RoutineWebhookGateway(config.bots, effectiveEnv, { now: Date.now });
}

interface SupervisionOptions extends UpOptions {
  name: string;
  spawnTask: () => SupervisedChild;
  prepare?: () => Promise<void>;
  stop?: AbortSignal;
  health?: (signal: AbortSignal) => Promise<boolean>;
  healthIntervalMs?: number;
  restartOnCleanExit?: boolean;
  restartSignal?: StopSignal;
  nonRetryableExitCodes?: ReadonlySet<number>;
}

export async function supervise(options: SupervisionOptions): Promise<number> {
  const { name, spawnTask, stop, health, healthIntervalMs = 15_000 } = options;
  const initialBackoffMs = options.initialBackoffMs ?? 1_000;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const stableResetMs = options.stableResetMs ?? 60_000;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
  const maxRestarts = options.maxRestarts;
  const now = options.now ?? Date.now;
  const print = options.print ?? ((line: string) => console.error(line));
  const wait = options.wait ?? defaultWait;
  const signals = options.signals ?? process;

  computeBackoffMs(0, initialBackoffMs, maxBackoffMs);
  if (!Number.isFinite(stableResetMs) || stableResetMs < 0) {
    throw new RangeError("Stable reset threshold must be a nonnegative finite duration");
  }
  if (!Number.isFinite(shutdownTimeoutMs) || shutdownTimeoutMs <= 0) {
    throw new RangeError("Shutdown timeout must be a positive finite duration");
  }
  if (maxRestarts !== undefined && (!Number.isSafeInteger(maxRestarts) || maxRestarts < 0)) {
    throw new RangeError("Maximum restarts must be a nonnegative integer");
  }

  let stopping = false;
  let activeChild: SupervisedChild | undefined;
  let backoffAbort: AbortController | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const terminateChild = (signal: StopSignal) => {
    if (!activeChild || killTimer || activeChild.exitCode !== null || activeChild.signalCode !== null) return;
    const target = activeChild;
    killTimer = setTimeout(() => {
      if (target.exitCode === null && target.signalCode === null) target.kill("SIGKILL");
    }, shutdownTimeoutMs);
    killTimer.unref?.();
    target.kill(signal);
  };

  const requestStop = (signal: StopSignal) => {
    if (stopping) return;
    stopping = true;
    print(`Received ${signal}; stopping ${name.toLowerCase()}...`);
    backoffAbort?.abort();
    terminateChild(options.restartSignal ?? signal);
  };

  const onSigint = () => requestStop("SIGINT");
  const onSigterm = () => requestStop("SIGTERM");
  signals.on("SIGINT", onSigint);
  signals.on("SIGTERM", onSigterm);
  stop?.addEventListener("abort", onSigterm, { once: true });
  if (stop?.aborted) onSigterm();

  const monitorHealth = async (probe: NonNullable<typeof health>, signal: AbortSignal, restart: () => void) => {
    let failures = 0;
    while (!signal.aborted) {
      await wait(healthIntervalMs, signal);
      if (signal.aborted) return;
      const healthy = await probe(signal);
      if (signal.aborted) return;
      failures = healthy ? 0 : failures + 1;
      if (failures === 3) {
        print(`${name} failed three consecutive health checks; stopping it for restart.`);
        restart();
        return;
      }
    }
  };

  let attempt = 0;
  let restarts = 0;

  try {
    while (!stopping) {
      if (options.prepare) await options.prepare();
      if (stopping) return 0;
      const startedAt = now();
      activeChild = spawnTask();
      const exited = waitForExit(activeChild);
      if (stopping) terminateChild(options.restartSignal ?? "SIGTERM");

      const healthAbort = new AbortController();
      let healthRestart = false;
      const restart = () => {
        healthRestart = true;
        terminateChild(options.restartSignal ?? "SIGTERM");
      };
      const monitor = health && monitorHealth(health, healthAbort.signal, restart).catch(() => {
        if (!healthAbort.signal.aborted) restart();
      });
      const { code, signal } = await exited;
      healthAbort.abort();
      await monitor;
      activeChild = undefined;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }

      if (stopping || (!options.restartOnCleanExit && !healthRestart && code === 0 && signal === null)) return 0;

      if (signal === null && code !== null && options.nonRetryableExitCodes?.has(code)) {
        print(`${name} exited with a configuration error (code ${code}); not restarting. Finish setup and check .env or bots.config.json.`);
        return code;
      }

      if (now() - startedAt >= stableResetMs) attempt = 0;
      restarts += 1;
      if (maxRestarts !== undefined && restarts > maxRestarts) {
        print(`${name} exceeded maximum restart attempts.`);
        return code && code > 0 ? code : 1;
      }

      const delayMs = computeBackoffMs(attempt, initialBackoffMs, maxBackoffMs);
      attempt += 1;
      const reason = signal ? `signal ${signal}` : `code ${code ?? 1}`;
      print(`${name} exited (${reason}); restarting in ${delayMs}ms...`);

      backoffAbort = new AbortController();
      try {
        await wait(delayMs, backoffAbort.signal);
      } catch (error) {
        if (!backoffAbort.signal.aborted) throw error;
      } finally {
        backoffAbort = undefined;
      }
    }
    return 0;
  } finally {
    if (killTimer) clearTimeout(killTimer);
    signals.off("SIGINT", onSigint);
    signals.off("SIGTERM", onSigterm);
    stop?.removeEventListener("abort", onSigterm);
  }
}

export async function runUp(options: UpOptions & Pick<SupervisionOptions, "stop" | "health" | "healthIntervalMs" | "restartOnCleanExit"> = {}): Promise<number> {
  const root = resolve(options.directory ?? ".");
  const packagedEntry = options.packagedEntryPath ?? fileURLToPath(new URL("../run.js", import.meta.url));
  const baseEnv = options.env ?? process.env;
  const { env, loadedFiles, explicit } = loadEnvOverlay(baseEnv, {
    directory: root,
    envFile: options.envFile,
    envFiles: options.envFiles,
  });
  const childEnvFileArgs = explicit ? loadedFiles.flatMap((filePath) => ["--env-file", filePath]) : [];
  const print = options.print ?? ((line: string) => console.error(line));
  const build = options.build ?? defaultBuild;
  const spawnBridge = options.spawnBridge ?? ((entryPath: string, directory: string, bridgeEnv: NodeJS.ProcessEnv) =>
    defaultSpawnBridge(entryPath, directory, bridgeEnv, childEnvFileArgs));
  const validateConfig = options.validateConfig ?? validateBridgeConfig;

  try {
    await validateConfig(root, env);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      print(formatConfigurationError(error));
      return CONFIG_EXIT_CODE;
    }
    throw error;
  }

  let entryPath: string;
  return supervise({
    ...options,
    name: "Bridge",
    nonRetryableExitCodes: new Set([CONFIG_EXIT_CODE]),
    prepare: async () => { entryPath = await resolveBridgeEntry(root, packagedEntry, baseEnv, build, print); },
    spawnTask: () => spawnBridge(entryPath, root, env),
  });
}
