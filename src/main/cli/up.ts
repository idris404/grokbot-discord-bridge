import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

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
  packagedEntryPath?: string;
  env?: NodeJS.ProcessEnv;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  stableResetMs?: number;
  shutdownTimeoutMs?: number;
  maxRestarts?: number;
  now?: () => number;
  print?: (line: string) => void;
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

function defaultSpawnBridge(entryPath: string, directory: string, env: NodeJS.ProcessEnv): SupervisedChild {
  return spawn(process.execPath, ["--env-file-if-exists=.env", entryPath], {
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

export async function runUp(options: UpOptions = {}): Promise<number> {
  const root = resolve(options.directory ?? ".");
  const packagedEntry = options.packagedEntryPath ?? fileURLToPath(new URL("../run.js", import.meta.url));
  const env = options.env ?? process.env;
  const initialBackoffMs = options.initialBackoffMs ?? 1_000;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const stableResetMs = options.stableResetMs ?? 60_000;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
  const maxRestarts = options.maxRestarts;
  const now = options.now ?? Date.now;
  const print = options.print ?? ((line: string) => console.error(line));
  const build = options.build ?? defaultBuild;
  const spawnBridge = options.spawnBridge ?? defaultSpawnBridge;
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

  const requestStop = (signal: StopSignal) => {
    if (!stopping) {
      stopping = true;
      print(`Received ${signal}; stopping bridge...`);
    }
    backoffAbort?.abort();
    if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
      activeChild.kill(signal);
      if (!killTimer) {
        const target = activeChild;
        killTimer = setTimeout(() => {
          if (target.exitCode === null && target.signalCode === null) target.kill("SIGKILL");
        }, shutdownTimeoutMs);
        killTimer.unref?.();
      }
    }
  };

  const onSigint = () => requestStop("SIGINT");
  const onSigterm = () => requestStop("SIGTERM");
  signals.on("SIGINT", onSigint);
  signals.on("SIGTERM", onSigterm);

  let attempt = 0;
  let restarts = 0;

  try {
    while (!stopping) {
      const entryPath = await resolveBridgeEntry(root, packagedEntry, env, build, print);
      if (stopping) return 0;

      const startedAt = now();
      activeChild = spawnBridge(entryPath, root, env);
      if (stopping) {
        requestStop("SIGTERM");
      }

      const { code, signal } = await waitForExit(activeChild);
      activeChild = undefined;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }

      if (stopping || (code === 0 && signal === null)) return 0;

      if (now() - startedAt >= stableResetMs) attempt = 0;
      restarts += 1;
      if (maxRestarts !== undefined && restarts > maxRestarts) {
        print("Bridge exceeded maximum restart attempts.");
        return code && code > 0 ? code : 1;
      }

      const delayMs = computeBackoffMs(attempt, initialBackoffMs, maxBackoffMs);
      attempt += 1;
      const reason = signal ? `signal ${signal}` : `code ${code ?? 1}`;
      print(`Bridge exited unexpectedly (${reason}); restarting in ${delayMs}ms...`);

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
  }
}
