import type { HttpBindings } from "@hono/node-server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMcpAuthorization, type McpAccess } from "./auth.js";
import { createDiscordToolServer, maxBase64FileLength, type DiscordToolUseCases } from "./discord-tools.js";

const maxRequestBodySize = maxBase64FileLength + 128 * 1024;

export function createMcpApp(access: McpAccess, useCases: DiscordToolUseCases) {
  const app = new Hono<{ Bindings: HttpBindings }>();
  const authorize = createMcpAuthorization(access);

  app.get("/healthz", (context) => context.json({ ok: true }));
  app.use("/mcp", async (context, next) => {
    const denied = authorize(context.req.raw, context.env?.incoming?.socket.remoteAddress);
    if (denied === 401) return context.text("Unauthorized", 401, { "WWW-Authenticate": "Bearer" });
    if (denied === 403) return context.text("Forbidden", 403);
    await next();
  });
  app.use("/mcp", bodyLimit({ maxSize: maxRequestBodySize }));

  app.post("/mcp", async (context) => {
    const server = createDiscordToolServer(useCases);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(context.req.raw);
    } finally {
      await server.close();
    }
  });
  app.all("/mcp", (context) => context.text("Method not allowed", 405, { Allow: "POST" }));
  return app;
}
