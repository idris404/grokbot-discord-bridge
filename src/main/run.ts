import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigurationError } from "../adapters/config/configuration-error.js";
import { extractEnvFileArgs, loadEnvOverlay, resolveEnvFileSpecs } from "../adapters/config/env-file.js";
import { startBridge } from "./index.js";

export async function runBridge(env: Readonly<Record<string, string | undefined>> = process.env) {
  try {
    const stop = await startBridge(env);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    console.error(error instanceof ConfigurationError
      ? error.message
      : "Bridge startup failed. Check the configuration and Discord credentials.");
    process.exitCode = 1;
  }
}

function isDirectEntrypoint(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(metaUrl));
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  try {
    const { envFiles, rest } = extractEnvFileArgs(process.argv.slice(2));
    if (rest.length) {
      throw new ConfigurationError("Usage: node dist/main/run.js [--env-file PATH]");
    }
    const { specs, explicit } = resolveEnvFileSpecs({ cliEnvFiles: envFiles, execArgv: process.execArgv });
    const { env } = loadEnvOverlay(process.env, explicit ? { envFiles: specs } : {});
    await runBridge(env);
  } catch (error) {
    console.error(error instanceof ConfigurationError
      ? error.message
      : "Bridge startup failed. Check the configuration and Discord credentials.");
    process.exitCode = 1;
  }
}
