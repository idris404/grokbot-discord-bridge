import { CONFIG_EXIT_CODE, ConfigurationError, formatConfigurationError } from "../adapters/config/configuration-error.js";
import { startBridge } from "./index.js";

try {
  const stop = await startBridge(process.env);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (error) {
  if (error instanceof ConfigurationError) {
    console.error(formatConfigurationError(error));
    process.exitCode = CONFIG_EXIT_CODE;
  } else {
    console.error("Bridge startup failed. Check the configuration and Discord credentials.");
    process.exitCode = 1;
  }
}
