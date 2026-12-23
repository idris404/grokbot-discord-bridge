#!/usr/bin/env node
import { loadEnvFile } from "node:process";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { Writable } from "node:stream";
import { ConfigurationError } from "../adapters/config/configuration-error.js";
import { createInviteUrl } from "../adapters/discord/invite-url.js";
import { runDoctor } from "./cli/doctor.js";
import { runInit } from "./cli/init.js";
import { runTunnelUp } from "./cli/tunnel-up.js";
import { runUp } from "./cli/up.js";

const usage = "Usage: grokbot-discord-bridge <start | mcp-stdio | up [--tunnel ngrok|tailscale] | invite-url [appId] | init | doctor [--public-url URL]>";

function loadOptionalEnv() {
  try {
    loadEnvFile(".env");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw new ConfigurationError("Could not read .env. Check that the file is readable.");
  }
}

const initUsage = "Usage: grokbot-discord-bridge init [--non-interactive] [--all-channels | --channel-id ID] [--guild-id ID] [--public-url URL] [--update] [--json]";

async function init(args: string[]) {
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
  const options = {
    nonInteractive: values["non-interactive"], allChannels: values["all-channels"],
    update: values.update, json: values.json, guildId: values["guild-id"],
    channelId: values["channel-id"], publicUrl: values["public-url"], env: process.env,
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

async function main([command, ...args]: string[]) {
  switch (command) {
    case undefined:
    case "--help":
    case "-h":
      console.log(usage);
      return;
    case "init":
      await init(args);
      return;
    case "mcp-stdio": {
      if (args.length) throw new ConfigurationError(usage);
      loadOptionalEnv();
      const { runMcpStdio } = await import("./cli/mcp-stdio.js");
      await runMcpStdio(process.env);
      return;
    }
    case "start":
      if (args.length) throw new ConfigurationError(usage);
      loadOptionalEnv();
      await import("./run.js");
      return;
    case "up": {
      if (!args.length) {
        process.exitCode = await runUp();
        return;
      }
      const provider = args[1];
      if (args.length !== 2 || args[0] !== "--tunnel" || (provider !== "ngrok" && provider !== "tailscale")) {
        throw new ConfigurationError(usage);
      }
      loadOptionalEnv();
      process.exitCode = await runTunnelUp(provider);
      return;
    }
    case "invite-url":
      if (args.length > 1) throw new ConfigurationError(usage);
      loadOptionalEnv();
      try {
        console.log(createInviteUrl(args[0] ?? process.env.DISCORD_APPLICATION_ID));
      } catch {
        throw new ConfigurationError("Provide a valid Discord application ID as an argument or DISCORD_APPLICATION_ID.");
      }
      return;
    case "doctor":
      if (args.length && (args.length !== 2 || args[0] !== "--public-url" || !args[1]?.trim())) {
        throw new ConfigurationError(usage);
      }
      loadOptionalEnv();
      process.exitCode = await runDoctor(process.env, fetch, console.log, args[1]);
      return;
    default:
      throw new ConfigurationError(usage);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof ConfigurationError ? error.message : "Command failed. Check input, network access, and .env permissions.";
  if (process.argv[2] === "init" && process.argv.slice(3).includes("--json")) {
    console.log(JSON.stringify({ status: "error", message }));
  } else console.error(message);
  process.exitCode = 1;
}
