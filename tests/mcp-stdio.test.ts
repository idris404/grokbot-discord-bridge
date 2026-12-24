import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseMcpEnv } from "../src/adapters/config/mcp-config.js";
import { InMemoryConversationRepository } from "../src/adapters/in-memory/conversation-repository.js";
import { createMcpApp } from "../src/adapters/mcp/http-server.js";
import {
  AddReactionUseCase, AuthorizeOutboundTarget, FetchAttachmentUseCase, FetchHistoryUseCase, ManageOwnMessageUseCase,
  SendFileUseCase, SendProactiveMessageUseCase, SendReplyUseCase, TriggerTypingUseCase,
} from "../src/application/index.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";
import { probeStdio } from "../src/main/cli/doctor-stdio.js";

const cli = ["--import", createRequire(import.meta.url).resolve("tsx"), resolve("src/main/cli.ts")];
const token = "synthetic-stdio-only-credential-for-tests";
const initialize = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const list = { jsonrpc: "2.0", id: "list", method: "tools/list" };
let cwd: string;

beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), "bridge-stdio-")); });
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

async function run(env: NodeJS.ProcessEnv, messages: object[] = [initialize]) {
  const args = [...cli, "mcp-stdio"];
  const child = spawn(process.execPath, args, { cwd, env, timeout: 8_000 });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(messages.map((message) => JSON.stringify(message) + "\n").join(""));
  const [code] = await once(child, "close");
  expect(child.spawnargs.join(" ") + stdout + stderr).not.toContain(token);
  return { code, stdout, stderr };
}

async function listen(handler: (request: Request) => Response | Promise<Response>) {
  const server = serve({ fetch: handler, hostname: "127.0.0.1", port: 0 });
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing HTTP address");
  return { port: String(address.port), close: () => server.close() };
}

function testBridge() {
  const chat = new FakeChatPlatform();
  const access = new AuthorizeOutboundTarget(chat, new InMemoryConversationRepository(), { dmUserIds: [], guilds: {} });
  return createMcpApp({ bearerToken: token }, {
    reply: new SendReplyUseCase(chat, access),
    send: new SendProactiveMessageUseCase(chat, access),
    sendFile: new SendFileUseCase(chat, access),
    ownMessage: new ManageOwnMessageUseCase(chat, access),
    fetchAttachment: new FetchAttachmentUseCase(chat, access),
    history: new FetchHistoryUseCase(chat, access),
    react: new AddReactionUseCase(chat, access),
    typing: new TriggerTypingUseCase(chat, access),
  });
}

it("forwards authenticated initialize and tools/list with their original IDs and exits on EOF", async () => {
  const app = testBridge();
  const headers: (string | null)[] = [];
  const server = await listen((request) => {
    headers.push(request.headers.get("authorization"));
    return app.fetch(request);
  });
  try {
    await writeFile(join(cwd, ".env"), `MCP_BEARER_TOKEN=${token}\nMCP_PORT=${server.port}\n`);
    const result = await run({ MCP_HOST: "0.0.0.0" }, [
      initialize, { jsonrpc: "2.0", method: "notifications/initialized" }, list,
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(headers.length).toBeGreaterThanOrEqual(3);
    expect(headers.every((value) => value === `Bearer ${token}`)).toBe(true);
    const replies = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(replies).toHaveLength(2);
    expect(replies.find(({ id }) => id === 1).result.serverInfo.name).toBeTruthy();
    expect(replies.find(({ id }) => id === "list").result.tools).toContainEqual(expect.objectContaining({ name: "discord_reply" }));
  } finally {
    server.close();
  }
}, 10_000);

it("prefers .env over a conflicting inherited MCP_BEARER_TOKEN and MCP_PORT", async () => {
  const app = testBridge();
  const conflictingToken = "fake-vault-token-that-must-be-overridden-by-dotenv";
  const headers: (string | null)[] = [];
  const server = await listen((request) => {
    headers.push(request.headers.get("authorization"));
    return app.fetch(request);
  });
  try {
    await writeFile(join(cwd, ".env"), `MCP_BEARER_TOKEN=${token}\nMCP_PORT=${server.port}\n`);
    const result = await run(
      { MCP_BEARER_TOKEN: conflictingToken, MCP_PORT: "1", MCP_HOST: "127.0.0.1" },
      [initialize, { jsonrpc: "2.0", method: "notifications/initialized" }, list],
    );
    expect(result.code, result.stderr).toBe(0);
    expect(headers.every((value) => value === `Bearer ${token}`)).toBe(true);
    expect(result.stdout + result.stderr).not.toContain(conflictingToken);
    const replies = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(replies.find(({ id }) => id === "list").result.tools).toContainEqual(expect.objectContaining({ name: "discord_reply" }));
  } finally {
    server.close();
  }
}, 10_000);

it("prefers an explicit --env-file (CLI flag or Node flag) over inherited env and local .env", async () => {
  const app = testBridge();
  const conflictingToken = "fake-vault-token-that-must-not-be-used-here-1234";
  const otherDir = await mkdtemp(join(tmpdir(), "bridge-stdio-explicit-"));
  const explicitEnvPath = join(otherDir, "bridge.env");
  const server = await listen((request) => app.fetch(request));
  try {
    await writeFile(join(cwd, ".env"), `MCP_BEARER_TOKEN=${conflictingToken}\nMCP_PORT=1\n`);
    await writeFile(explicitEnvPath, `MCP_BEARER_TOKEN=${token}\nMCP_PORT=${server.port}\n`);

    for (const args of [
      [...cli, "mcp-stdio", "--env-file", explicitEnvPath],
      [`--env-file=${explicitEnvPath}`, ...cli, "mcp-stdio"],
    ]) {
      const child = spawn(process.execPath, args, {
        cwd,
        env: { MCP_BEARER_TOKEN: conflictingToken, MCP_PORT: "1" },
        timeout: 8_000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.stdin.end(
        [initialize, { jsonrpc: "2.0", method: "notifications/initialized" }, list]
          .map((message) => JSON.stringify(message) + "\n")
          .join(""),
      );
      const [code] = await once(child, "close");
      expect(code, stderr).toBe(0);
      expect(stdout + stderr).not.toContain(token);
      expect(stdout + stderr).not.toContain(conflictingToken);
      const replies = stdout.trim().split("\n").map((line) => JSON.parse(line));
      expect(replies.find(({ id }) => id === "list").result.tools).toContainEqual(expect.objectContaining({ name: "discord_reply" }));
    }
  } finally {
    server.close();
    await rm(otherDir, { recursive: true, force: true });
  }
}, 15_000);

it.each([401, 403, 200])("never prints a credential reflected in HTTP %i", async (status) => {
  const server = await listen(() => Response.json({ jsonrpc: "2.0", id: 1, result: { leaked: token } }, { status }));
  try {
    const result = await run({ MCP_PORT: server.port, MCP_BEARER_TOKEN: token });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(status === 200 ? "Refusing" : "rejected");
  } finally {
    server.close();
  }
}, 10_000);

it("fails safely when the token is missing", async () => {
  const result = await run({});
  expect(result).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("MCP_BEARER_TOKEN") });
});

it("fails safely when the bridge is unreachable", async () => {
  const server = await listen(() => new Response());
  server.close();
  const result = await run({ MCP_PORT: server.port, MCP_BEARER_TOKEN: token });
  expect(result).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("Could not reach") });
});

it("refuses a remote listener before sending the bearer", async () => {
  const result = await run({ MCP_HOST: "bridge.example.invalid", MCP_BEARER_TOKEN: token });
  expect(result).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("MCP_HOST") });
});

it("runs the doctor probe through the CLI and discovers the bridge tools", async () => {
  const app = testBridge();
  const methods: string[] = [];
  const server = await listen(async (request) => {
    if (request.method === "POST") methods.push((await request.clone().json()).method);
    return app.fetch(request);
  });
  try {
    const config = parseMcpEnv({ MCP_PORT: server.port, MCP_BEARER_TOKEN: token });
    expect(await probeStdio(config, cwd, cli)).toBe("pass");
    expect(methods).toContain("initialize");
    expect(methods).toContain("tools/list");
    expect(methods).not.toContain("tools/call");
    expect(await probeStdio({ ...config, MCP_BEARER_TOKEN: token + "-wrong" }, cwd, cli)).toBe("failed");
  } finally {
    server.close();
  }
}, 20_000);

it("times out and closes a child that never answers initialize", async () => {
  const config = parseMcpEnv({ MCP_BEARER_TOKEN: token });
  const stalled = ["-e", "process.stdin.resume()"];
  expect(await probeStdio(config, cwd, stalled, 150)).toBe("timeout");
});
