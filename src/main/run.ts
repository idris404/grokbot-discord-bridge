import { startBridge } from "./index.js";

try {
  const stop = await startBridge(process.env);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch {
  console.error("Bridge startup failed. Check the configuration and Discord credentials.");
  process.exitCode = 1;
}
