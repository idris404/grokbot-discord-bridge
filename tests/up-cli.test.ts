import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json";
import { computeBackoffMs, runUp, type StopSignal, type SupervisedChild } from "../src/main/cli/up.js";

class FakeChild extends EventEmitter implements SupervisedChild {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly killedWith: (NodeJS.Signals | undefined)[] = [];
  private readonly autoExitOnKill: boolean;

  constructor(options: { autoExitOnKill?: boolean } = {}) {
    super();
    this.autoExitOnKill = options.autoExitOnKill ?? true;
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killedWith.push(signal);
    if (this.autoExitOnKill || signal === "SIGKILL") {
      this.finish(null, signal ?? "SIGTERM");
    }
    return true;
  }
}

class FakeSignals extends EventEmitter {
  send(signal: StopSignal) {
    this.emit(signal);
  }
}

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "grokbot-up-test-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("package.json publish readiness", () => {
  it("declares the CLI binary, dist files allowlist, Node 24 engine, and prepublish gates", async () => {
    expect(pkg.name).toBe("grokbot-discord-bridge");
    expect(pkg.private).toBe(false);
    expect(pkg.license).toBe("MIT");
    expect(pkg.engines).toEqual({ node: ">=24" });
    expect(pkg.bin).toEqual({ "grokbot-discord-bridge": "dist/main/cli.js" });
    expect(pkg.files).toEqual(["dist"]);
    expect(pkg.scripts.prepack).toContain("npm run build");
    expect(pkg.scripts.prepublishOnly).toBe("npm run typecheck && npm run lint && npm test && npm run build");

    const cliSource = await readFile(resolve("src/main/cli.ts"), "utf8");
    expect(cliSource.startsWith("#!/usr/bin/env node\n")).toBe(true);
  });
});

describe("computeBackoffMs", () => {
  it("doubles backoff exponentially up to maxBackoffMs and rejects invalid bounds", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((attempt) => computeBackoffMs(attempt, 1_000, 30_000))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ]);
    expect(() => computeBackoffMs(-1)).toThrow(RangeError);
    expect(() => computeBackoffMs(0, 0, 1_000)).toThrow(RangeError);
    expect(() => computeBackoffMs(0, 2_000, 1_000)).toThrow(RangeError);
  });
});

describe("supervised up command", () => {
  it("rebuilds when dist/ is missing in a source checkout and supervises the built entrypoint", async () => {
    await writeFile(join(directory, "tsconfig.json"), "{}");
    const builtEntry = join(directory, "dist", "main", "run.js");
    const logs: string[] = [];

    const build = vi.fn(async (dir: string) => {
      await mkdir(join(dir, "dist", "main"), { recursive: true });
      await writeFile(builtEntry, "// built\n");
    });
    const spawned: string[] = [];
    const code = await runUp({
      directory,
      packagedEntryPath: join(directory, "nonexistent-packaged-run.js"),
      print: (line) => logs.push(line),
      build,
      spawnBridge: (entryPath) => {
        spawned.push(entryPath);
        const child = new FakeChild();
        queueMicrotask(() => child.finish(0));
        return child;
      },
    });

    expect(code).toBe(0);
    expect(build).toHaveBeenCalledTimes(1);
    expect(spawned).toEqual([builtEntry]);
    expect(logs).toContain("dist/ is missing; building the bridge...");
  });

  it("uses the packaged entrypoint without rebuilding when run outside a source checkout", async () => {
    const packagedEntry = join(directory, "pkg", "dist", "main", "run.js");
    await mkdir(join(directory, "pkg", "dist", "main"), { recursive: true });
    await writeFile(packagedEntry, "// packaged\n");
    const workdir = join(directory, "operator-dir");
    await mkdir(workdir, { recursive: true });

    const build = vi.fn(async () => {});
    const spawned: string[] = [];
    const code = await runUp({
      directory: workdir,
      packagedEntryPath: packagedEntry,
      build,
      print: () => {},
      spawnBridge: (entryPath) => {
        spawned.push(entryPath);
        const child = new FakeChild();
        queueMicrotask(() => child.finish(0));
        return child;
      },
    });

    expect(code).toBe(0);
    expect(build).not.toHaveBeenCalled();
    expect(spawned).toEqual([packagedEntry]);
  });

  it("restarts on crash with exponential backoff and resets backoff after stable uptime", async () => {
    const entry = join(directory, "dist", "main", "run.js");
    await mkdir(join(directory, "dist", "main"), { recursive: true });
    await writeFile(entry, "// built\n");

    let clock = 0;
    const waits: number[] = [];
    const outcomes: { uptimeMs: number; code: number | null; signal?: NodeJS.Signals | null }[] = [
      { uptimeMs: 50, code: 1 },
      { uptimeMs: 50, code: 2 },
      { uptimeMs: 50, code: null, signal: "SIGABRT" },
      { uptimeMs: 5_000, code: 1 },
      { uptimeMs: 100, code: 0 },
    ];

    const exitCode = await runUp({
      directory,
      initialBackoffMs: 100,
      maxBackoffMs: 500,
      stableResetMs: 1_000,
      now: () => clock,
      print: () => {},
      wait: async (ms) => { waits.push(ms); },
      spawnBridge: () => {
        const child = new FakeChild();
        const next = outcomes.shift()!;
        queueMicrotask(() => {
          clock += next.uptimeMs;
          child.finish(next.code, next.signal ?? null);
        });
        return child;
      },
    });

    expect(exitCode).toBe(0);
    expect(waits).toEqual([100, 200, 400, 100]);
  });

  it("forwards SIGTERM cleanly, escalates to SIGKILL on timeout, and removes signal listeners", async () => {
    const entry = join(directory, "dist", "main", "run.js");
    await mkdir(join(directory, "dist", "main"), { recursive: true });
    await writeFile(entry, "// built\n");

    const signals = new FakeSignals();
    let spawnedChild: FakeChild | undefined;
    const code = await runUp({
      directory,
      signals,
      shutdownTimeoutMs: 15,
      print: () => {},
      spawnBridge: () => {
        const child = new FakeChild({ autoExitOnKill: false });
        spawnedChild = child;
        queueMicrotask(() => signals.send("SIGTERM"));
        return child;
      },
    });

    expect(code).toBe(0);
    expect(spawnedChild?.killedWith).toEqual(["SIGTERM", "SIGKILL"]);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("cancels an active backoff wait immediately on SIGINT without spawning again", async () => {
    const entry = join(directory, "dist", "main", "run.js");
    await mkdir(join(directory, "dist", "main"), { recursive: true });
    await writeFile(entry, "// built\n");

    const signals = new FakeSignals();
    let spawns = 0;
    const code = await runUp({
      directory,
      signals,
      initialBackoffMs: 60_000,
      maxBackoffMs: 60_000,
      print: () => {},
      spawnBridge: () => {
        spawns += 1;
        const child = new FakeChild();
        queueMicrotask(() => {
          child.finish(1);
          queueMicrotask(() => signals.send("SIGINT"));
        });
        return child;
      },
    });

    expect(code).toBe(0);
    expect(spawns).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("supervises a real Node child process across a crash restart and forwards OS SIGTERM cleanly", async () => {
    const entry = join(directory, "dist", "main", "run.js");
    const marker = join(directory, "attempts.txt");
    await mkdir(join(directory, "dist", "main"), { recursive: true });
    await writeFile(entry, [
      'import { appendFileSync, readFileSync, existsSync } from "node:fs";',
      `const marker = ${JSON.stringify(marker)};`,
      'const count = existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\\n").filter(Boolean).length : 0;',
      'appendFileSync(marker, `start-${count + 1}\\n`);',
      'if (count === 0) process.exit(1);',
      'process.on("SIGTERM", () => {',
      '  appendFileSync(marker, "clean-sigterm\\n");',
      '  process.exit(0);',
      '});',
      'process.stdout.write("BRIDGE_READY\\n");',
      'setInterval(() => {}, 1_000);',
    ].join("\n"));

    const harness = join(directory, "supervisor.mjs");
    const upModuleUrl = new URL("../src/main/cli/up.ts", import.meta.url).href;
    await writeFile(harness, [
      `import { runUp } from ${JSON.stringify(upModuleUrl)};`,
      `process.exitCode = await runUp({ directory: ${JSON.stringify(directory)}, initialBackoffMs: 30, maxBackoffMs: 60 });`,
    ].join("\n"));

    const supervisor = spawn(process.execPath, ["--import", "tsx", harness], {
      cwd: resolve("."),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
      supervisor.once("error", rejectExit);
      supervisor.once("exit", (code, signal) => resolveExit({ code, signal }));
    });
    supervisor.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.includes("BRIDGE_READY")) {
        supervisor.kill("SIGTERM");
      }
    });

    const result = await exited;
    expect(result).toEqual({ code: 0, signal: null });
    const events = (await readFile(marker, "utf8")).trim().split("\n");
    expect(events).toEqual(["start-1", "start-2", "clean-sigterm"]);
  });
});
