import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json";
import { runTunnelUp } from "../src/main/cli/tunnel-up.js";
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
  it("declares the CLI binary, package files allowlist, Node 24 engine, and prepublish gates", async () => {
    expect(pkg.name).toBe("grokbot-discord-bridge");
    expect(pkg.private).toBe(false);
    expect(pkg.license).toBe("MIT");
    expect(pkg.engines).toEqual({ node: ">=24" });
    expect(pkg.bin).toEqual({ "grokbot-discord-bridge": "dist/main/cli.js" });
    expect(pkg.files).toEqual(["dist", "GROKBOT-INSTALL.md", "docs/"]);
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

  it("overlays .env over conflicting inherited BOTS_CONFIG_PATH and MCP_PORT for spawned bridge children", async () => {
    const entry = join(directory, "dist", "main", "run.js");
    const outputFile = join(directory, "child-env.json");
    await mkdir(join(directory, "dist", "main"), { recursive: true });
    await writeFile(join(directory, ".env"), [
      "BOTS_CONFIG_PATH=local.bots.json",
      "MCP_PORT=4041",
      "",
    ].join("\n"));
    await writeFile(entry, [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(outputFile)}, JSON.stringify({`,
      "  BOTS_CONFIG_PATH: process.env.BOTS_CONFIG_PATH,",
      "  MCP_PORT: process.env.MCP_PORT,",
      "  KEEP_INHERITED: process.env.KEEP_INHERITED,",
      "  argv: process.argv.slice(2),",
      "}));",
    ].join("\n"));

    const code = await runUp({
      directory,
      env: {
        PATH: process.env.PATH,
        BOTS_CONFIG_PATH: "/other-bridge/missing.json",
        MCP_PORT: "3030",
        KEEP_INHERITED: "yes",
      },
      print: () => {},
    });

    expect(code).toBe(0);
    expect(JSON.parse(await readFile(outputFile, "utf8"))).toEqual({
      BOTS_CONFIG_PATH: "local.bots.json",
      MCP_PORT: "4041",
      KEEP_INHERITED: "yes",
      argv: [],
    });

    const customEnvPath = join(directory, "custom.env");
    await writeFile(customEnvPath, "BOTS_CONFIG_PATH=explicit.bots.json\nMCP_PORT=5051\n");
    const explicitCode = await runUp({
      directory,
      envFile: customEnvPath,
      env: {
        PATH: process.env.PATH,
        BOTS_CONFIG_PATH: "/other-bridge/missing.json",
        MCP_PORT: "3030",
        KEEP_INHERITED: "yes",
      },
      print: () => {},
    });

    expect(explicitCode).toBe(0);
    expect(JSON.parse(await readFile(outputFile, "utf8"))).toEqual({
      BOTS_CONFIG_PATH: "explicit.bots.json",
      MCP_PORT: "5051",
      KEEP_INHERITED: "yes",
      argv: ["--env-file", customEnvPath],
    });
  });
});

describe("supervised tunnel mode", () => {
  const localHealth = "http://127.0.0.1:4041/healthz";
  const publicHealth = "https://tunnel.example.invalid/healthz";

  async function setup() {
    const packagedEntryPath = join(directory, "run.js");
    await writeFile(packagedEntryPath, "// stub entry\n");
    const options = {
      directory,
      packagedEntryPath,
      lockPath: join(directory, "supervisor.lock"),
      env: {
        MCP_PORT: "4041",
        NGROK_DOMAIN: "tunnel.example.invalid",
        NGROK_AUTHTOKEN: "synthetic-token",
        DISCORD_BOT_TOKEN: "synthetic-discord-token",
      },
      signals: new FakeSignals(),
      print: vi.fn(),
      healthIntervalMs: 2,
      initialBackoffMs: 1,
      maxBackoffMs: 2,
    };
    return options;
  }

  it("restarts a live tunnel only after three consecutive public failures and waits for it to exit", async () => {
    const options = await setup();
    const publicResponses = [false, false, true, false, false, false];
    const urls: string[] = [];
    const tunnels: FakeChild[] = [];
    const bridge = new FakeChild();
    const spawnBridge = vi.fn(() => bridge);
    const spawnTunnel = vi.fn(() => {
      if (tunnels.length === 1) {
        expect(publicResponses).toEqual([]);
        expect(tunnels[0]?.signalCode).toBe("SIGKILL");
        queueMicrotask(() => options.signals.send("SIGTERM"));
      }
      const child = new FakeChild({ autoExitOnKill: tunnels.length !== 0 });
      tunnels.push(child);
      return child;
    });
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      urls.push(url);
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      if (url === publicHealth && !publicResponses.shift()) {
        return new Response("<html>interstitial</html>", { headers: { "content-type": "text/html" } });
      }
      return Response.json({ ok: true });
    };
    expect(await runTunnelUp("ngrok", { ...options, spawnBridge, spawnTunnel, fetcher, shutdownTimeoutMs: 5 })).toBe(0);
    expect(spawnBridge).toHaveBeenCalledTimes(1);
    expect(spawnTunnel).toHaveBeenCalledTimes(2);
    expect(spawnTunnel).toHaveBeenNthCalledWith(1, "ngrok", [
      "http", "--url=https://tunnel.example.invalid", "http://127.0.0.1:4041",
    ], directory, { NGROK_AUTHTOKEN: "synthetic-token" });
    expect(new Set(urls)).toEqual(new Set([localHealth, publicHealth]));
    expect(urls.filter((url) => url === publicHealth)).toHaveLength(6);
    expect(tunnels[0].killedWith).toEqual(["SIGTERM", "SIGKILL"]);
    expect(bridge.killedWith).toEqual(["SIGTERM"]);
    expect(options.signals.listenerCount("SIGTERM")).toBe(0);
    expect(options.print.mock.calls.flat().join(" ")).not.toContain("synthetic-token");
  });

  it("restarts the bridge after three local failures and stops the foreground Funnel on shutdown", async () => {
    const options = await setup();
    const bridges: FakeChild[] = [];
    const tunnel = new FakeChild();
    const spawnTunnel = vi.fn(() => tunnel);
    let localProbes = 0;
    const fetcher: typeof fetch = async (input) => {
      if (String(input) === localHealth) {
        localProbes += 1;
        throw new TypeError("fetch failed");
      }
      expect(String(input)).toBe("https://device.example.invalid:8443/healthz");
      return Response.json({ ok: true });
    };
    const code = await runTunnelUp("tailscale", {
      ...options,
      env: { ...options.env, PUBLIC_BASE_URL: "https://device.example.invalid:8443" },
      spawnTunnel,
      spawnBridge: () => {
        if (bridges.length === 1) {
          expect(localProbes).toBe(3);
          expect(bridges[0].signalCode).toBe("SIGTERM");
          queueMicrotask(() => options.signals.send("SIGTERM"));
        }
        const bridge = new FakeChild();
        bridges.push(bridge);
        return bridge;
      },
      fetcher,
    });
    expect(code).toBe(0);
    expect(bridges).toHaveLength(2);
    expect(spawnTunnel).toHaveBeenCalledExactlyOnceWith("tailscale", [
      "funnel", "--https=8443", "http://127.0.0.1:4041",
    ], directory, {});
    expect(tunnel.killedWith).toEqual(["SIGINT"]);
  });

  it("rejects a second supervisor and releases the lock after shutdown", async () => {
    const options = await setup();
    const tunnelStarted = Promise.withResolvers<void>();
    const spawnTunnel = vi.fn(() => {
      tunnelStarted.resolve();
      return new FakeChild();
    });
    const runOptions = {
      ...options,
      spawnTunnel,
      spawnBridge: () => new FakeChild(),
      fetcher: async () => Response.json({ ok: true }),
    };
    const first = runTunnelUp("ngrok", runOptions);
    await tunnelStarted.promise;
    try {
      await expect(runTunnelUp("ngrok", runOptions)).rejects.toThrow("A tunnel supervisor already holds the lock");
      expect(spawnTunnel).toHaveBeenCalledTimes(1);
    } finally {
      options.signals.send("SIGINT");
      await first;
    }
    await expect(readFile(options.lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("bounds status logs while continuing to restart a child after clean exits", async () => {
    const options = await setup();
    const { setTimeout: delay } = await import("node:timers/promises");
    let starts = 0;
    const code = await runTunnelUp("ngrok", {
      ...options,
      healthIntervalMs: 10_000,
      spawnBridge: () => new FakeChild(),
      spawnTunnel: () => {
        const child = new FakeChild();
        starts += 1;
        queueMicrotask(() => {
          if (starts === 110) options.signals.send("SIGTERM");
          else child.finish(0);
        });
        return child;
      },
      wait: async (ms, signal) => {
        if (ms === 10_000) await delay(ms, undefined, { signal });
      },
      fetcher: async () => Response.json({ ok: true }),
    });
    expect(code).toBe(0);
    expect(starts).toBe(110);
    expect(options.print).toHaveBeenCalledTimes(101);
    expect(options.print).toHaveBeenLastCalledWith("Supervisor log limit reached. Health checks and restarts will continue.");
  });

  it("overlays .env over conflicting inherited tunnel and bridge settings", async () => {
    const options = await setup();
    await writeFile(join(directory, ".env"), [
      "MCP_PORT=4049",
      "BOTS_CONFIG_PATH=local.bots.json",
      "NGROK_DOMAIN=dotenv.example.invalid",
      "NGROK_AUTHTOKEN=synthetic-dotenv-ngrok-token",
      "PUBLIC_BASE_URL=https://dotenv.example.invalid",
      "",
    ].join("\n"));

    let bridgeEnvSeen: NodeJS.ProcessEnv | undefined;
    const urls: string[] = [];
    let tunnelSpawned = false;
    const maybeStop = () => {
      if (bridgeEnvSeen && tunnelSpawned && urls.includes("http://127.0.0.1:4049/healthz") && urls.includes("https://dotenv.example.invalid/healthz")) {
        options.signals.send("SIGTERM");
      }
    };
    const spawnBridge = vi.fn((_entryPath: string, _dir: string, bridgeEnv: NodeJS.ProcessEnv) => {
      bridgeEnvSeen = bridgeEnv;
      queueMicrotask(maybeStop);
      return new FakeChild();
    });
    const spawnTunnel = vi.fn(() => {
      tunnelSpawned = true;
      queueMicrotask(maybeStop);
      return new FakeChild();
    });

    const code = await runTunnelUp("ngrok", {
      ...options,
      env: {
        ...options.env,
        MCP_PORT: "3030",
        BOTS_CONFIG_PATH: "/other/missing.json",
        NGROK_DOMAIN: "inherited.example.invalid",
        NGROK_AUTHTOKEN: "synthetic-inherited-ngrok-token",
        PUBLIC_BASE_URL: "https://inherited.example.invalid",
      },
      spawnBridge,
      spawnTunnel,
      fetcher: async (input) => {
        urls.push(String(input));
        queueMicrotask(maybeStop);
        return Response.json({ ok: true });
      },
    });

    expect(code).toBe(0);
    expect(bridgeEnvSeen?.MCP_PORT).toBe("4049");
    expect(bridgeEnvSeen?.BOTS_CONFIG_PATH).toBe("local.bots.json");
    expect(urls).toContain("http://127.0.0.1:4049/healthz");
    expect(urls).toContain("https://dotenv.example.invalid/healthz");
    expect(urls.some((url) => url.includes("3030") || url.includes("inherited.example.invalid"))).toBe(false);
    expect(spawnTunnel).toHaveBeenCalledExactlyOnceWith(
      "ngrok",
      ["http", "--url=https://dotenv.example.invalid", "http://127.0.0.1:4049"],
      directory,
      { NGROK_AUTHTOKEN: "synthetic-dotenv-ngrok-token" },
    );
    expect(options.print.mock.calls.flat().join(" ")).not.toContain("synthetic-dotenv-ngrok-token");
    expect(options.print.mock.calls.flat().join(" ")).not.toContain("synthetic-inherited-ngrok-token");
  });
});
