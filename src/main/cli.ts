#!/usr/bin/env node
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { Writable } from "node:stream";
import { ConfigurationError } from "../adapters/config/configuration-error.js";
import {
  extractEnvFileArgs, extractExecArgvEnvFiles, loadEnvOverlay, resolveEnvFileSpecs,
} from "../adapters/config/env-file.js";
import { createInviteUrl } from "../adapters/discord/invite-url.js";
import { runDoctor } from "./cli/doctor.js";
import { runInit } from "./cli/init.js";
import { runTunnelUp } from "./cli/tunnel-up.js";
import { runUp } from "./cli/up.js";

const usage = "Usage: grokbot-discord-bridge [--env-file PATH] <start | mcp-stdio | up [--tunnel ngrok|tailscale] | invite-url [appId] | init | doctor [--public-url URL]>";

const initUsage = "Usage: grokbot-discord-bridge init [--env-file PATH] [--non-interactive] [--all-channels | --channel-id ID] [--guild-id ID] [--public-url URL] [--update] [--json]";

async function init(args: string[], cliEnvFiles: readonly string[]) {
  if (cliEnvFiles.length > 1) throw new ConfigurationError("Specify at most one --env-file with init.");
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        "non-interactive": { type: "boolean" }, "all-channels": { type: "boolean" },
        "guild-id": { type: "string" }, "channel-id": { type: "string" }, "public-url": { type: "string" },
        update: { type: "boolean" }, json: { type: "boolean" },
      },
    }));
  } catch {
    throw new ConfigurationError(initUsage);
  }
  if (values["all-channels"] && values["channel-id"] !== undefined) throw new ConfigurationError(initUsage);
  const execEnvFiles = extractExecArgvEnvFiles(process.execArgv);
  const initEnv = cliEnvFiles.length === 0 && execEnvFiles.length > 0
    ? loadEnvOverlay(process.env, { envFiles: execEnvFiles }).env
    : process.env;
  const options = {
    nonInteractive: values["non-interactive"], allChannels: values["all-channels"],
    update: values.update, json: values.json, guildId: values["guild-id"],
    channelId: values["channel-id"], publicUrl: values["public-url"],
    envFile: cliEnvFiles[0], env: initEnv,
  };
  if (values.json && !values["non-interactive"]) throw new ConfigurationError("--json requires --non-interactive.");
  if (values["non-interactive"]) {
    const result = await runInit({
      print: console.log,
      async ask() { throw new Error("Non-interactive init cannot prompt"); },
    }, fetch, ".", options);
    if (values.json) console.log(JSON.stringify(result));
    return;
  }
  await interactiveInit(options);
}

async function interactiveInit(options: Parameters<typeof runInit>[3]) {
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) });
  if (process.stdin.isTTY) console.log("Input is hidden while you type. Press Enter to submit each answer.");
  const lines = reader[Symbol.asyncIterator]();
  try {
    await runInit({
      print: (line) => console.log(line),
      async ask(prompt) {
        process.stdout.write(prompt);
        const line = await lines.next();
        process.stdout.write("\n");
        if (line.done) throw new ConfigurationError("Input ended before setup was complete.");
        return line.value;
      },
    }, fetch, ".", options);
  } finally {
    reader.close();
  }
}

async function main(argv: string[]) {
  const { envFiles: cliEnvFiles, rest } = extractEnvFileArgs(argv);
  const [command, ...args] = rest;
  const { specs, explicit } = resolveEnvFileSpecs({ cliEnvFiles, execArgv: process.execArgv });
  const envOptions = explicit ? { envFiles: specs } : {};

  switch (command) {
    case undefined:
    case "--help":
    case "-h":
      console.log(usage);
      return;
    case "init":
      await init(args, cliEnvFiles);
      return;
    case "mcp-stdio": {
      if (args.length) throw new ConfigurationError(usage);
      const { env } = loadEnvOverlay(process.env, envOptions);
      const { runMcpStdio } = await import("./cli/mcp-stdio.js");
      await runMcpStdio(env);
      return;
    }
    case "start": {
      if (args.length) throw new ConfigurationError(usage);
      const { env } = loadEnvOverlay(process.env, envOptions);
      const { runBridge } = await import("./run.js");
      await runBridge(env);
      return;
    }
    case "up": {
      if (!args.length) {
        process.exitCode = await runUp(envOptions);
        return;
      }
      const provider = args[1];
      if (args.length !== 2 || args[0] !== "--tunnel" || (provider !== "ngrok" && provider !== "tailscale")) {
        throw new ConfigurationError(usage);
      }
      process.exitCode = await runTunnelUp(provider, envOptions);
      return;
    }
    case "invite-url": {
      if (args.length > 1) throw new ConfigurationError(usage);
      const { env } = loadEnvOverlay(process.env, envOptions);
      try {
        console.log(createInviteUrl(args[0] ?? env.DISCORD_APPLICATION_ID));
      } catch {
        throw new ConfigurationError("Provide a valid Discord application ID as an argument or DISCORD_APPLICATION_ID.");
      }
      return;
    }
    case "doctor":
      if (args.length && (args.length !== 2 || args[0] !== "--public-url" || !args[1]?.trim())) {
        throw new ConfigurationError(usage);
      }
      process.exitCode = await runDoctor(process.env, fetch, console.log, args[1], ".", envOptions);
      return;
    default:
      throw new ConfigurationError(usage);
  }
}

function wantsJsonInitError(argv: readonly string[]): boolean {
  try {
    const { rest } = extractEnvFileArgs(argv);
    return rest[0] === "init" && rest.slice(1).includes("--json");
  } catch {
    return argv.includes("init") && argv.includes("--json");
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof ConfigurationError ? error.message : "Command failed. Check input, network access, and .env permissions.";
  if (wantsJsonInitError(process.argv.slice(2))) {
    console.log(JSON.stringify({ status: "error", message }));
  } else console.error(message);
  process.exitCode = 1;
}
