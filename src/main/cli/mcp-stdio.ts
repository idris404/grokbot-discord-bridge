import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigurationError } from "../../adapters/config/configuration-error.js";
import { localMcpOrigin, parseMcpEnv } from "../../adapters/config/mcp-config.js";
import { maxBase64FileLength } from "../../adapters/mcp/discord-tools.js";

function failureMessage(error: unknown) {
  // SDK exceptions can contain the entire upstream response body.
  if (error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403)) {
    return "Local bridge rejected MCP access. Check MCP_BEARER_TOKEN and MCP_ALLOWED_IPS.";
  }
  return "Could not reach the local MCP bridge or read its response. Check the daemon and MCP_PORT.";
}

export async function runMcpStdio(env: NodeJS.ProcessEnv) {
  const config = parseMcpEnv(env);
  const token = config.MCP_BEARER_TOKEN;
  const http = new StreamableHTTPClientTransport(new URL("/mcp", localMcpOrigin(config)), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
  });
  const stdio = new StdioServerTransport(process.stdin, process.stdout, {
    // Leave room for a full attachment, JSON envelope and trailing input.
    maxBufferSize: maxBase64FileLength + 256 * 1024,
  });

  await http.start();
  try {
    await new Promise<void>((resolve, reject) => {
      let pending = 0;
      let ended = false;
      const fail = (message: string) => reject(new ConfigurationError(message));
      process.stdin.once("end", () => {
        ended = true;
        // Allow piped requests to finish, but never wait indefinitely after EOF.
        if (!pending) resolve();
        else setTimeout(resolve, 1_000).unref();
      });
      process.stdout.once("error", () => fail("MCP stdout closed."));
      stdio.onerror = () => fail("Invalid MCP stdio input.");
      stdio.onmessage = (message) => {
        pending++;
        void http.send(message).catch((error) => fail(failureMessage(error))).finally(() => {
          if (--pending === 0 && ended) resolve();
        });
      };
      http.onmessage = (message) => {
        if (JSON.stringify(message).includes(token)) {
          fail("Refusing to forward a response containing the MCP credential.");
          return;
        }
        void stdio.send(message).catch(() => fail("Could not write MCP response."));
      };
      void stdio.start().catch(() => fail("Could not start MCP stdio."));
    });
  } finally {
    await Promise.all([stdio.close(), http.close()]);
  }
}
