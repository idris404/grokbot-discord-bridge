export const CONFIG_EXIT_CODE = 78;

export class ConfigurationError extends Error {}

export function formatConfigurationError(error: ConfigurationError): string {
  const detail = error.message.trim().replace(/\.+$/, "");
  if (detail.includes("ROUTINE_WEBHOOK_URL") && detail.includes("ROUTINE_WEBHOOK_SECRET")) {
    return `Configuration error: ${detail}. Finish setup by adding ROUTINE_WEBHOOK_URL and ROUTINE_WEBHOOK_SECRET to .env (or configure bots.config.json), then start the bridge again.`;
  }
  if (
    detail.includes("ROUTINE_WEBHOOK_SECRET") ||
    detail.includes("Missing routine webhook secret") ||
    detail.includes("Invalid routine webhook credential")
  ) {
    return `Configuration error: ${detail}. Finish setup by adding the routine webhook secret to .env, then start the bridge again.`;
  }
  return `Configuration error: ${detail}. Finish setup and check .env or bots.config.json, then start the bridge again.`;
}
