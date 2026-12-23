import { ConfigurationError } from "../adapters/config/configuration-error.js";
import { startBridge } from "./index.js";

try {
  const stop = await startBridge(process.env);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (error) {
  console.error(error instanceof ConfigurationError
    ? error.message
    : "Bridge startup failed. Check the configuration and Discord credentials.");
  process.exitCode = 1;
}
