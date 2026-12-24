import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { parseMcpEnv } from "../../adapters/config/mcp-config.js";

export async function probeStdio(
  config: ReturnType<typeof parseMcpEnv>,
  directory: string,
  cli = [fileURLToPath(new URL("../cli.js", import.meta.url))],
  timeoutMs = 8_000,
  envFiles: readonly string[] = [],
) {
  const client = new Client({ name: "grokbot-discord-bridge-doctor", version: "0.1.0" });
  const envArgs = envFiles.flatMap((filePath) => ["--env-file", filePath]);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...cli, "mcp-stdio", ...envArgs],
    cwd: directory,
    stderr: "ignore",
    env: {
      MCP_HOST: config.MCP_HOST,
      MCP_PORT: String(config.MCP_PORT),
      MCP_BEARER_TOKEN: config.MCP_BEARER_TOKEN,
    },
  });
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    await client.connect(transport, { signal });
    const { tools } = await client.listTools(undefined, { signal });
    return tools.some(({ name }) => name === "discord_reply") ? "pass" : "failed";
  } catch {
    return signal.aborted ? "timeout" : "failed";
  } finally {
    await client.close();
  }
}
