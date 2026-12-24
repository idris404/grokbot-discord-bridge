import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { PermissionFlagsBits } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import example from "../bots.config.example.json";
import { channelPermissions } from "../src/adapters/discord/setup-api.js";
import { InMemoryConversationRepository } from "../src/adapters/in-memory/conversation-repository.js";
import { createMcpApp } from "../src/adapters/mcp/http-server.js";
import {
  AddReactionUseCase, AuthorizeOutboundTarget, FetchAttachmentUseCase, FetchHistoryUseCase, ManageOwnMessageUseCase,
  SendFileUseCase, SendProactiveMessageUseCase, SendReplyUseCase, TriggerTypingUseCase,
} from "../src/application/index.js";
import { probeStdio } from "../src/main/cli/doctor-stdio.js";
import { runDoctor } from "../src/main/cli/doctor.js";
import { runInit } from "../src/main/cli/init.js";
import { FakeChatPlatform } from "./fakes/chat-platform.js";

vi.mock("../src/main/cli/doctor-stdio.js", () => ({ probeStdio: vi.fn(async () => "pass") }));

const cli = ["--import", createRequire(import.meta.url).resolve("tsx"), resolve("src/main/cli.ts")];
const discordApi = "https://discord.com/api/v10";
const appId = "100000000000000001";
const guildId = "100000000000000002";
const channelId = "100000000000000003";
const roleId = "100000000000000004";
const botId = "100000000000000005";
const botToken = "synthetic-discord-token";
const webhookSecret = "synthetic-routine-#-\"-secret";
const webhookUrl = "https://routine.example.invalid/hooks/test";
const publicUrl = "https://bridge.example.invalid/bridge";
const mcpToken = "synthetic-mcp-test-token-for-local-tests";
const channel = { id: channelId, name: "bridge-testing", type: 0, permission_overwrites: [] };
const memberPath = `/guilds/${guildId}/members/${botId}`;
const channelsPath = `/guilds/${guildId}/channels`;
const rolesPath = `/guilds/${guildId}/roles`;
const intent = 1 << 19;
const permissions = Object.values(channelPermissions).reduce((all, bit) => all | bit, 0n);

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "grokbot-cli-test-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

function discordFixtures(flags = intent): Record<string, unknown> {
  return {
    "/users/@me": { id: botId, bot: true },
    "/applications/@me": { id: appId, flags },
    "/users/@me/guilds": [{ id: guildId, name: "test-server" }],
    [channelsPath]: [channel],
    [memberPath]: { roles: [roleId] },
    [rolesPath]: [{ id: guildId, permissions: "0" }, { id: roleId, permissions: permissions.toString() }],
  };
}

const mcpInitializeResult = {
  jsonrpc: "2.0",
  id: 1,
  result: {
    protocolVersion: "2025-03-26",
    capabilities: { tools: {} },
    serverInfo: { name: "grokbot-discord-bridge", version: "0.1.0" },
  },
};

function fakeFetch(
  discord = discordFixtures(),
  statuses: Record<string, number | Response | (() => Response)> = {},
) {
  const calls: { url: string; method: string; authorization: string | null; redirect?: RequestRedirect }[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, options) => {
    const url = String(input);
    const method = options?.method ?? "GET";
    const headers = new Headers(options?.headers);
    const authorization = headers.get("authorization");
    calls.push({ url, method, authorization, redirect: options?.redirect });
    if (url.startsWith(discordApi + "/")) {
      expect(method).toBe("GET");
      expect(authorization).toBe(`Bot ${botToken}`);
      expect(options?.redirect).toBe("error");
      const data = discord[url.slice(discordApi.length)];
      if (typeof data === "function") return (data as () => Response)();
      return data instanceof Response ? data : Response.json(data ?? {}, { status: data === undefined ? 404 : 200 });
    }
    expect(options?.redirect).toBe("manual");
    const configured = statuses[`${method} ${url}`];
    if (method === "POST" && url.endsWith("/mcp")) {
      expect(authorization).toBe(`Bearer ${mcpToken}`);
      expect(headers.get("accept")).toContain("application/json");
      expect(headers.get("accept")).toContain("text/event-stream");
      expect(JSON.parse(String(options?.body))).toMatchObject({ jsonrpc: "2.0", method: "initialize" });
      if (typeof configured === "function") return configured();
      if (configured instanceof Response) return configured;
      return Response.json(mcpInitializeResult, { status: configured ?? 200 });
    }
    expect(authorization).toBeNull();
    if (typeof configured === "function") return configured();
    if (configured instanceof Response) return configured;
    return new Response(null, { status: configured ?? 418 });
  });
  return { fetcher, calls };
}

function fakeIO(...answers: string[]) {
  const print = vi.fn<(line: string) => void>();
  const ask = vi.fn<(prompt: string, secret?: boolean) => Promise<string>>(async () => {
    const answer = answers.shift();
    if (answer === undefined) throw new Error("Unplanned prompt");
    return answer;
  });
  return { ask, print, output: () => print.mock.calls.flat().join("\n") };
}

async function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [...cli, ...args], {
    cwd,
    env: { PATH: process.env.PATH, ...env },
    timeout: 8_000,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end();
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

describe("init wizard", () => {
  it("uses the application ID, selects a text channel, and stores secrets without printing them", async () => {
    const fixtures = discordFixtures(0);
    fixtures["/users/@me/guilds"] = [{ id: roleId, name: "other server" }, { id: guildId, name: "test-server" }];
    fixtures[channelsPath] = [
      { id: appId, name: "unused-voice-channel", type: 2 },
      { id: roleId, name: "announcements", type: 5 },
      channel,
    ];
    const { fetcher, calls } = fakeFetch(fixtures);
    const io = fakeIO(botToken, "2", "2", webhookUrl, webhookSecret, publicUrl + "/");
    await runInit(io, fetcher, directory);
    expect(calls.map(({ url }) => url)).toEqual([
      `${discordApi}/users/@me`, `${discordApi}/applications/@me`,
      `${discordApi}/users/@me/guilds`, `${discordApi}${channelsPath}`,
    ]);
    const path = join(directory, ".env");
    const values = parseEnv(await readFile(path, "utf8"));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(values).toMatchObject({
      DISCORD_BOT_TOKEN: botToken, DISCORD_APPLICATION_ID: appId, DISCORD_GUILD_ID: guildId,
      DISCORD_CHANNEL_ID: channelId, ROUTINE_WEBHOOK_URL: webhookUrl, ROUTINE_WEBHOOK_SECRET: webhookSecret,
      PUBLIC_BASE_URL: publicUrl, MCP_BEARER_TOKEN: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(io.ask.mock.calls.filter(([, secret]) => secret)).toHaveLength(2);
    const output = io.output();
    expect(output).toContain(`client_id=${appId}`);
    expect(output).toContain("Message Content Intent");
    expect(output).not.toContain("unused-voice-channel");
    expect(output).toContain("Discord routine prompt v3");
    expect(output).toContain("conversationKey = conversation.key");
    expect(output).toContain("Streamable HTTP");
    expect(output).toContain(`${publicUrl}/mcp`);
    expect(output).toContain("Bearer <token>");
    expect(output).toContain("****");
    for (const secret of [botToken, webhookSecret, values.MCP_BEARER_TOKEN]) expect(output).not.toContain(secret);
  });

  it("asks the user to install the bot and lets them skip the webhook and public URL", async () => {
    const { fetcher } = fakeFetch();
    fetcher.mockImplementationOnce(async () => Response.json({ id: botId, bot: true }));
    fetcher.mockImplementationOnce(async () => Response.json({ id: appId, flags: 1 << 18 }));
    fetcher.mockImplementationOnce(async () => Response.json([]));
    const io = fakeIO(botToken, "", "1", "1", "", "", "");
    await runInit(io, fetcher, directory);
    expect(io.ask.mock.calls.map(([prompt]) => prompt)).toContain("Invite the bot to your server, then press Enter to refresh: ");
    expect(io.output()).toContain("<public-url>/mcp");
    expect(io.output()).not.toContain("Message Content Intent");
    const env = parseEnv(await readFile(join(directory, ".env"), "utf8"));
    expect(env.ROUTINE_WEBHOOK_URL).toBeUndefined();
    expect(env.ROUTINE_WEBHOOK_SECRET).toBeUndefined();
    expect(env.PUBLIC_BASE_URL).toBeUndefined();
  });

  it("rejects a token Discord returns as unauthorized without writing or printing it", async () => {
    const { fetcher } = fakeFetch({ "/users/@me": new Response(botToken, { status: 401 }) });
    const io = fakeIO(botToken);
    await expect(runInit(io, fetcher, directory)).rejects.toThrow("Check the Bot token");
    await expect(stat(join(directory, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(io.output()).not.toContain(botToken);
  });

  it("rejects a symlink .env without prompting, calling Discord, or modifying its target", async () => {
    const path = join(directory, ".env");
    const existing = join(directory, "existing.env");
    await writeFile(existing, "KEEP=this-value\n");
    await symlink(existing, path);
    const { fetcher } = fakeFetch();
    const io = fakeIO();
    await expect(runInit(io, fetcher, directory)).rejects.toThrow("regular .env file");
    expect(await readFile(existing, "utf8")).toBe("KEEP=this-value\n");
    expect(io.ask).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("falls back to prompting for the Application ID interactively when /applications/@me fails without leaking the token", async () => {
    const { fetcher } = fakeFetch({
      ...discordFixtures(),
      "/applications/@me": new Response(`upstream error ${botToken}`, { status: 503 }),
    });
    const io = fakeIO(botToken, appId, "1", "1", "", "", "");
    const result = await runInit(io, fetcher, directory);
    expect(result).toMatchObject({ status: "configured", applicationId: appId, hasMessageContent: false });
    expect(io.ask.mock.calls.map(([prompt]) => prompt)).toContain("Discord application ID: ");
    expect(io.output()).toContain("Could not derive the Discord Application ID automatically");
    expect(io.output()).not.toContain(botToken);
    expect(parseEnv(await readFile(join(directory, ".env"), "utf8"))).toMatchObject({
      DISCORD_APPLICATION_ID: appId,
    });
  });

  it("does not overwrite a file created while the wizard is open", async () => {
    const path = join(directory, ".env");
    const { fetcher } = fakeFetch();
    const io = fakeIO("1", "1", "", "", "");
    io.ask.mockImplementationOnce(async () => {
      await writeFile(path, "KEEP=created-during-setup\n");
      return botToken;
    });
    await expect(runInit(io, fetcher, directory)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(path, "utf8")).toBe("KEEP=created-during-setup\n");
  });
});

describe("non-interactive init", () => {
  const env = {
    DISCORD_BOT_TOKEN: botToken, ROUTINE_WEBHOOK_URL: webhookUrl, ROUTINE_WEBHOOK_SECRET: webhookSecret,
    MCP_BEARER_TOKEN: mcpToken,
  };

  it("writes the selected guild-wide config and returns masked JSON data without prompting", async () => {
    const { fetcher, calls } = fakeFetch();
    const io = fakeIO();
    const result = await runInit(io, fetcher, directory, {
      nonInteractive: true, allChannels: true, json: true, guildId, publicUrl, env,
    });
    expect(result).toMatchObject({ status: "configured", guildId, channelId: "*", webhookReady: true, mcpUrl: `${publicUrl}/mcp` });
    expect(result).toMatchObject({ secrets: { DISCORD_BOT_TOKEN: "****", ROUTINE_WEBHOOK_SECRET: "****", MCP_BEARER_TOKEN: "****" } });
    expect(JSON.stringify(result)).not.toContain(botToken);
    expect(JSON.stringify(result)).not.toContain(mcpToken);
    expect(io.ask).not.toHaveBeenCalled();
    expect(io.output()).toBe("");
    expect(calls.some(({ url }) => url.endsWith(channelsPath))).toBe(false);
    expect(parseEnv(await readFile(join(directory, ".env"), "utf8"))).toMatchObject({
      DISCORD_CHANNEL_ID: "*", ROUTINE_WEBHOOK_SECRET: webhookSecret, MCP_BEARER_TOKEN: mcpToken,
    });
  });

  it("returns the same routine prompt documented for Grok Bot", async () => {
    const { fetcher } = fakeFetch();
    const result = await runInit(fakeIO(), fetcher, directory, {
      nonInteractive: true, allChannels: true, json: true, env,
    });
    if (result.status !== "configured") throw new Error("Expected configured init");
    expect(result.routinePrompt).toContain("durable memory");
    expect(result.routinePrompt).toContain("recap when present");
    for (const instruction of [
      "Discord routine prompt v3", "Only act when addressed", "message.authorName",
      "message.referencedMessage", "discord_fetch_attachment", "isVoiceMessage", "Never guess what was said", "via discord_reply", "conversation.target.replyToMessageId",
      "1–3 short bubbles", "single content array", "discord_react", "discord_send", "reminder.dueAt",
      "discord_edit_message", "discord_delete_message", "discord_send_file",
    ]) expect(result.routinePrompt).toContain(instruction);
    for (const file of ["README.md", "GROKBOT-INSTALL.md"]) {
      expect(await readFile(file, "utf8")).toContain("v3 routinePrompt");
    }
    for (const file of ["docs/CONFIGURATION.md", "AGENT-SETUP.md"]) {
      expect(await readFile(file, "utf8")).toContain(`\`\`\`text\n${result.routinePrompt}\n\`\`\``);
    }
  });

  it("returns an invite action without writing a file when the bot is not installed", async () => {
    const { fetcher } = fakeFetch({ ...discordFixtures(), "/users/@me/guilds": [] });
    const io = fakeIO();
    const result = await runInit(io, fetcher, directory, { nonInteractive: true, json: true, env });
    expect(result).toMatchObject({ status: "invite_required", inviteUrl: expect.stringContaining(appId) });
    await expect(stat(join(directory, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("loads an existing .env without --update, updates it in place, and preserves unrelated keys", async () => {
    const path = join(directory, ".env");
    await writeFile(path, [
      `DISCORD_BOT_TOKEN=${botToken}`,
      "MCP_PORT=4040",
      "SQLITE_PATH=./data/custom.sqlite",
      "CLOUDFLARED_TUNNEL_TOKEN=replace-me-optional",
      "KEEP='line one\nline two'",
      "",
    ].join("\n"), { mode: 0o644 });
    const { fetcher, calls } = fakeFetch();
    const io = fakeIO();
    const result = await runInit(io, fetcher, directory, { nonInteractive: true, json: true });
    expect(result).toMatchObject({
      status: "configured",
      applicationId: appId,
      guildId,
      channelId,
      webhookReady: false,
      secrets: { DISCORD_BOT_TOKEN: "****", MCP_BEARER_TOKEN: "****" },
    });
    expect(JSON.stringify(result)).not.toContain(botToken);
    expect(io.output()).toBe("");
    expect(calls.map(({ url }) => url)).toEqual([
      `${discordApi}/users/@me`,
      `${discordApi}/applications/@me`,
      `${discordApi}/users/@me/guilds`,
      `${discordApi}${channelsPath}`,
    ]);
    const values = parseEnv(await readFile(path, "utf8"));
    expect(values).toMatchObject({
      DISCORD_BOT_TOKEN: botToken,
      DISCORD_APPLICATION_ID: appId,
      DISCORD_GUILD_ID: guildId,
      DISCORD_CHANNEL_ID: channelId,
      MCP_PORT: "4040",
      SQLITE_PATH: "./data/custom.sqlite",
      CLOUDFLARED_TUNNEL_TOKEN: "replace-me-optional",
      KEEP: "line one\nline two",
      MCP_BEARER_TOKEN: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("retains unrelated settings and the previous MCP token when --update is passed for backward compatibility", async () => {
    const path = join(directory, ".env");
    await writeFile(path, [
      `DISCORD_BOT_TOKEN=${botToken}`, `MCP_BEARER_TOKEN=${mcpToken}`, `DISCORD_CHANNEL_IDS=${channelId}`,
      "MCP_PORT=4141", "KEEP='line one\nline two'", "",
    ].join("\n"), { mode: 0o644 });
    const { fetcher } = fakeFetch();
    await runInit(fakeIO(), fetcher, directory, {
      nonInteractive: true, update: true, allChannels: true,
      env: { ROUTINE_WEBHOOK_URL: webhookUrl, ROUTINE_WEBHOOK_SECRET: webhookSecret },
    });
    const values = parseEnv(await readFile(path, "utf8"));
    expect(values).toMatchObject({
      MCP_PORT: "4141", KEEP: "line one\nline two", MCP_BEARER_TOKEN: mcpToken, DISCORD_CHANNEL_ID: "*",
    });
    expect(values.DISCORD_CHANNEL_IDS).toBeUndefined();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["DISCORD_BOT_TOKEN", "replace-with-discord-bot-token", "DISCORD_BOT_TOKEN"],
    ["MCP_BEARER_TOKEN", "replace-with-a-long-random-mcp-token", "MCP_BEARER_TOKEN"],
    ["ROUTINE_WEBHOOK_SECRET", "replace-with-webhook-token", "ROUTINE_WEBHOOK_SECRET"],
    ["ROUTINE_WEBHOOK_URL", "https://example.invalid/routine", "ROUTINE_WEBHOOK_URL"],
  ])("rejects the .env.example placeholder for %s before calling Discord", async (key, placeholder, expectedField) => {
    const path = join(directory, ".env");
    const contents = [
      `DISCORD_BOT_TOKEN=${key === "DISCORD_BOT_TOKEN" ? placeholder : botToken}`,
      `MCP_BEARER_TOKEN=${key === "MCP_BEARER_TOKEN" ? placeholder : mcpToken}`,
      ...(key === "ROUTINE_WEBHOOK_SECRET" ? [`ROUTINE_WEBHOOK_SECRET=${placeholder}`] : []),
      ...(key === "ROUTINE_WEBHOOK_URL" ? [`ROUTINE_WEBHOOK_URL=${placeholder}`] : []),
      "MCP_PORT=4040",
      "",
    ].join("\n");
    await writeFile(path, contents);
    const { fetcher } = fakeFetch();
    await expect(runInit(fakeIO(), fetcher, directory, { nonInteractive: true, json: true }))
      .rejects.toThrow(new RegExp(`${expectedField}.*placeholder`, "i"));
    expect(fetcher).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe(contents);
  });

  it("rejects an unedited copy of .env.example before calling Discord", async () => {
    const exampleEnv = await readFile(resolve(".env.example"), "utf8");
    const path = join(directory, ".env");
    await writeFile(path, exampleEnv);
    const { fetcher } = fakeFetch();
    await expect(runInit(fakeIO(), fetcher, directory, { nonInteractive: true, json: true }))
      .rejects.toThrow(/DISCORD_BOT_TOKEN.*placeholder/i);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe(exampleEnv);
  });

  it("fails gracefully with a clear error when /applications/@me fails and DISCORD_APPLICATION_ID is unknown", async () => {
    const { fetcher } = fakeFetch({
      ...discordFixtures(),
      "/applications/@me": new Response(`bad gateway ${botToken}`, { status: 502 }),
    });
    const error = await runInit(fakeIO(), fetcher, directory, { nonInteractive: true, json: true, env })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("Could not derive the Discord Application ID");
    expect(message).toContain("DISCORD_APPLICATION_ID");
    expect(message).not.toContain(botToken);
    await expect(stat(join(directory, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("falls back to an existing DISCORD_APPLICATION_ID when /applications/@me fails", async () => {
    const path = join(directory, ".env");
    await writeFile(path, [
      `DISCORD_BOT_TOKEN=${botToken}`,
      `DISCORD_APPLICATION_ID=${appId}`,
      `MCP_BEARER_TOKEN=${mcpToken}`,
      "MCP_PORT=4242",
      "",
    ].join("\n"));
    const { fetcher } = fakeFetch({
      ...discordFixtures(),
      "/applications/@me": () => { throw new TypeError("network down"); },
    });
    const io = fakeIO();
    const result = await runInit(io, fetcher, directory, { nonInteractive: true });
    expect(result).toMatchObject({
      status: "configured",
      applicationId: appId,
      hasMessageContent: false,
      guildId,
      channelId,
    });
    expect(io.output()).toContain("using configured DISCORD_APPLICATION_ID");
    expect(io.output()).not.toContain(botToken);
    expect(parseEnv(await readFile(path, "utf8"))).toMatchObject({
      DISCORD_APPLICATION_ID: appId,
      MCP_PORT: "4242",
    });
  });

  it("rejects updates to symlinks", async () => {
    const existing = join(directory, "existing.env");
    await writeFile(existing, "KEEP=original\n");
    await symlink(existing, join(directory, ".env"));
    const { fetcher } = fakeFetch();
    await expect(runInit(fakeIO(), fetcher, directory, { nonInteractive: true, update: true, env }))
      .rejects.toThrow("regular .env file");
    expect(await readFile(existing, "utf8")).toBe("KEEP=original\n");
  });

  it("leaves an external edit intact when the file changes during validation", async () => {
    const path = join(directory, ".env");
    await writeFile(path, "KEEP=original\n");
    const { fetcher } = fakeFetch();
    fetcher.mockImplementationOnce(async () => {
      await writeFile(path, "KEEP=edited\n");
      return Response.json({ id: botId, bot: true });
    });
    await expect(runInit(fakeIO(), fetcher, directory, { nonInteractive: true, env }))
      .rejects.toThrow(".env changed during init");
    expect(await readFile(path, "utf8")).toBe("KEEP=edited\n");
  });

  it.each([
    { flags: ["--help"] },
    { flags: ["-h"] },
    { flags: ["--help", "--json"] },
  ])("prints init usage and exits 0 for init $flags", async ({ flags }) => {
    const { code, stdout, stderr } = await runCli(["init", ...flags], directory);
    expect(code).toBe(0);
    expect(stdout.trim()).toContain("Usage: grokbot-discord-bridge init");
    expect(stdout).toContain("--env-file");
    expect(stdout).toContain("--non-interactive");
    expect(stdout).toContain("--help");
    expect(stderr).toBe("");
  });

  it("outputs a structured JSON error from the CLI when .env holds a placeholder token", async () => {
    await writeFile(join(directory, ".env"), [
      `DISCORD_BOT_TOKEN=${botToken}`,
      "MCP_BEARER_TOKEN=replace-with-a-long-random-mcp-token",
      "",
    ].join("\n"));
    const { code, stdout, stderr } = await runCli(["init", "--non-interactive", "--json"], directory);
    expect(code).toBe(1);
    expect(stderr).toBe("");
    const parsed = JSON.parse(stdout.trim()) as { status: string; message: string };
    expect(parsed.status).toBe("error");
    expect(parsed.message).toMatch(/MCP_BEARER_TOKEN.*placeholder/i);
    expect(stdout).not.toContain(botToken);
  });

  it("prefers existing .env values over conflicting inherited env without --update while honoring CLI flags", async () => {
    const path = join(directory, ".env");
    await writeFile(path, [
      `DISCORD_BOT_TOKEN=${botToken}`,
      `MCP_BEARER_TOKEN=${mcpToken}`,
      `PUBLIC_BASE_URL=${publicUrl}`,
      "MCP_PORT=4045",
      "",
    ].join("\n"));
    const { fetcher } = fakeFetch();
    const result = await runInit(fakeIO(), fetcher, directory, {
      nonInteractive: true,
      allChannels: true,
      json: true,
      env: {
        DISCORD_BOT_TOKEN: "fake-inherited-bot-token",
        MCP_BEARER_TOKEN: "fake-inherited-mcp-token-that-must-not-win-1234",
        PUBLIC_BASE_URL: "https://other-bridge.example.invalid",
        ROUTINE_WEBHOOK_URL: webhookUrl,
        ROUTINE_WEBHOOK_SECRET: webhookSecret,
      },
    });
    expect(result).toMatchObject({ status: "configured", mcpUrl: `${publicUrl}/mcp` });
    expect(parseEnv(await readFile(path, "utf8"))).toMatchObject({
      DISCORD_BOT_TOKEN: botToken,
      MCP_BEARER_TOKEN: mcpToken,
      PUBLIC_BASE_URL: publicUrl,
      MCP_PORT: "4045",
      ROUTINE_WEBHOOK_URL: webhookUrl,
      ROUTINE_WEBHOOK_SECRET: webhookSecret,
    });

    const flagUrl = "https://cli-flag.example.invalid";
    const flagged = await runInit(fakeIO(), fetcher, directory, {
      nonInteractive: true,
      update: true,
      allChannels: true,
      json: true,
      publicUrl: flagUrl,
      env: { PUBLIC_BASE_URL: "https://other-bridge.example.invalid" },
    });
    expect(flagged).toMatchObject({ status: "configured", mcpUrl: `${flagUrl}/mcp` });
    expect(parseEnv(await readFile(path, "utf8")).PUBLIC_BASE_URL).toBe(flagUrl);

    const customEnvPath = join(directory, "secondary.env");
    await runInit(fakeIO(), fetcher, directory, {
      nonInteractive: true,
      allChannels: true,
      json: true,
      envFile: customEnvPath,
      env,
    });
    expect(parseEnv(await readFile(customEnvPath, "utf8")).DISCORD_BOT_TOKEN).toBe(botToken);
  });
});

describe("doctor", () => {
  const env = {
    DISCORD_BOT_TOKEN: botToken, DISCORD_GUILD_ID: guildId, DISCORD_CHANNEL_ID: channelId,
    ROUTINE_WEBHOOK_URL: webhookUrl, ROUTINE_WEBHOOK_SECRET: webhookSecret, MCP_BEARER_TOKEN: mcpToken,
  };
  const endpoints = {
    "GET http://127.0.0.1:3030/healthz": 200,
    [`GET ${publicUrl}/healthz`]: 200,
    [`GET ${publicUrl}/mcp`]: 401,
    [`HEAD ${webhookUrl}`]: 204,
  };

  it("passes Discord permissions, local and public HTTP/MCP initialize checks, and probes the webhook without credentials or POST", async () => {
    const { fetcher, calls } = fakeFetch(discordFixtures(), endpoints);
    const io = fakeIO();
    expect(await runDoctor({ ...env, PUBLIC_BASE_URL: publicUrl }, fetcher, io.print, undefined, directory)).toBe(0);
    expect(io.output()).not.toContain("[FAIL]");
    expect(io.output()).not.toContain("[WARN] Channel");
    expect(io.output()).toContain(`Bot is a member of guild ${guildId}`);
    expect(io.output()).toContain("Local /mcp authenticated initialize succeeded");
    expect(io.output()).toContain("[PASS] Local MCP stdio initialize + tools/list found discord_reply");
    expect(io.output()).toContain("Public /mcp without authorization returned 401");
    expect(io.output()).toContain("Public /mcp authenticated initialize succeeded");
    expect(calls.filter(({ url }) => !url.startsWith(discordApi))).toEqual([
      { url: "http://127.0.0.1:3030/healthz", method: "GET", authorization: null, redirect: "manual" },
      { url: "http://127.0.0.1:3030/mcp", method: "POST", authorization: `Bearer ${mcpToken}`, redirect: "manual" },
      { url: `${publicUrl}/healthz`, method: "GET", authorization: null, redirect: "manual" },
      { url: `${publicUrl}/mcp`, method: "GET", authorization: null, redirect: "manual" },
      { url: `${publicUrl}/mcp`, method: "POST", authorization: `Bearer ${mcpToken}`, redirect: "manual" },
      { url: webhookUrl, method: "HEAD", authorization: null, redirect: "manual" },
    ]);
    expect(io.output()).not.toContain(webhookSecret);
    expect(io.output()).not.toContain(botToken);
    expect(io.output()).not.toContain(mcpToken);
  });

  it.each([204, 301, 404, 429, 503])("warns without failing when the webhook responds with %i", async (status) => {
    const { fetcher, calls } = fakeFetch(discordFixtures(), { ...endpoints, [`HEAD ${webhookUrl}`]: status });
    const io = fakeIO();

    expect(await runDoctor(env, fetcher, io.print, publicUrl, directory)).toBe(0);
    expect(io.output()).toContain(`[WARN] Webhook for primary responded to HEAD with ${status} — Reachable, delivery not verifiable.`);
    expect(calls.filter(({ url }) => url === webhookUrl)).toEqual([
      { url: webhookUrl, method: "HEAD", authorization: null, redirect: "manual" },
    ]);
  });

  it("fails when the webhook does not respond", async () => {
    const { fetcher } = fakeFetch(discordFixtures(), {
      ...endpoints,
      [`HEAD ${webhookUrl}`]: () => { throw new TypeError("fetch failed"); },
    });
    const io = fakeIO();

    expect(await runDoctor(env, fetcher, io.print, publicUrl, directory)).toBe(1);
    expect(io.output()).toContain("[FAIL] Webhook for primary returned no response to HEAD");
  });

  it("fails with a hint for unauthorized Discord and still checks HTTP", async () => {
    const { fetcher } = fakeFetch({ "/users/@me": new Response(null, { status: 401 }) }, endpoints);
    const io = fakeIO();
    expect(await runDoctor(env, fetcher, io.print, publicUrl, directory)).toBe(1);
    expect(io.output()).toContain("[FAIL] Discord could not verify the bot token");
    expect(io.output()).toContain("Check DISCORD_BOT_TOKEN");
    expect(io.output()).toContain("[PASS] Local /healthz returned 200");
  });

  it.each([{ channelIds: "*" }, {}])("inspects guild text channels for policy %j", async (policy) => {
    await writeFile(join(directory, "bots.config.json"), JSON.stringify({
      ...example, allowlist: { dmUserIds: [], guilds: { [guildId]: policy } },
    }));
    const anotherChannel = "100000000000000006";
    const voiceChannel = "100000000000000007";
    const { fetcher } = fakeFetch({
      ...discordFixtures(),
      [channelsPath]: [channel, { ...channel, id: anotherChannel }, { ...channel, id: voiceChannel, type: 2 }],
    }, { ...endpoints, [`HEAD ${example.bots.primary.webhook.url}`]: 204 });
    const io = fakeIO();
    expect(await runDoctor(env, fetcher, io.print, publicUrl, directory)).toBe(0);
    expect(io.output()).not.toContain("[FAIL]");
    expect(io.output()).not.toContain("[WARN] Channel");
    expect(io.output()).toContain(`Channel ${channelId} permissions are set`);
    expect(io.output()).toContain(`Channel ${anotherChannel} permissions are set`);
    expect(io.output()).not.toContain(voiceChannel);
  });

  it("fails with instructions for enabling Message Content Intent", async () => {
    const { fetcher } = fakeFetch(discordFixtures(0), endpoints);
    const io = fakeIO();
    expect(await runDoctor(env, fetcher, io.print, publicUrl, directory)).toBe(1);
    expect(io.output()).toContain("[FAIL] Message Content Intent is disabled");
    expect(io.output()).toContain("Privileged Gateway Intents");
  });

  it("uses member overrides after role overrides and warns about thread permissions in inline mode", async () => {
    const fixtures = discordFixtures();
    const denied = PermissionFlagsBits.SendMessages | PermissionFlagsBits.CreatePublicThreads | PermissionFlagsBits.SendMessagesInThreads;
    fixtures[channelsPath] = [{ ...channel, permission_overwrites: [
      { id: roleId, type: 0, deny: denied.toString(), allow: "0" },
      { id: botId, type: 1, deny: "0", allow: PermissionFlagsBits.SendMessages.toString() },
    ] }];
    const { fetcher } = fakeFetch(fixtures, { ...endpoints, [`HEAD ${webhookUrl}`]: 405 });
    const io = fakeIO();
    expect(await runDoctor(env, fetcher, io.print, publicUrl, directory)).toBe(0);
    expect(io.output()).toContain(`[WARN] Channel ${channelId} is missing CreatePublicThreads, SendMessagesInThreads`);
    expect(io.output()).toContain("[WARN] Webhook for primary responded to HEAD with 405");
    expect(await runDoctor({ ...env, DISCORD_REPLY_MODE: "thread" }, fetcher, io.print, publicUrl, directory)).toBe(1);
  });

  it("uses validated JSON and checks membership while prioritizing the explicit public URL", async () => {
    await writeFile(join(directory, "bots.config.json"), JSON.stringify(example));
    const jsonWebhook = example.bots.primary.webhook.url;
    const { fetcher, calls } = fakeFetch({
      ...discordFixtures(), [memberPath]: new Response(null, { status: 404 }),
    }, { ...endpoints, [`HEAD ${jsonWebhook}`]: 200, [`GET ${publicUrl}/mcp`]: 200 });
    const io = fakeIO();
    expect(await runDoctor({ ...env, PUBLIC_BASE_URL: "invalid" }, fetcher, io.print, publicUrl, directory)).toBe(1);
    expect(io.output()).toContain("[FAIL] Could not verify bot membership");
    expect(io.output()).toContain("[FAIL] Public /mcp without authorization returned 200");
    expect(calls.some(({ url }) => url === jsonWebhook)).toBe(true);
    expect(calls.some(({ url }) => url === webhookUrl)).toBe(false);
  });

  it.each(["failed", "timeout"] as const)("fails doctor when stdio returns %s", async (result) => {
    vi.mocked(probeStdio).mockResolvedValueOnce(result);
    const { fetcher } = fakeFetch(discordFixtures(), endpoints);
    const io = fakeIO();
    expect(await runDoctor(env, fetcher, io.print, undefined, directory)).toBe(1);
    expect(io.output()).toContain(`[FAIL] Local MCP stdio initialize + tools/list ${result === "timeout" ? "timed out" : "failed"}`);
    expect(io.output()).not.toContain(mcpToken);
  });

  it("reports missing configuration and still checks local health", async () => {
    const { fetcher } = fakeFetch({}, endpoints);
    const io = fakeIO();
    expect(await runDoctor({}, fetcher, io.print, undefined, directory)).toBe(1);
    expect(io.output()).toContain("[FAIL] Bridge configuration");
    expect(io.output()).toContain("MCP_BEARER_TOKEN");
    expect(io.output()).toContain("[PASS] Local /healthz returned 200");
    expect(io.output()).toContain("[FAIL] Local /mcp authenticated initialize skipped");
    expect(io.output()).toContain("[WARN] Local MCP stdio initialize + tools/list skipped");
  });

  it("completes authenticated MCP initialize against the real Streamable HTTP server and fails on token mismatch without printing secrets", async () => {
    const chat = new FakeChatPlatform();
    const conversations = new InMemoryConversationRepository();
    const authorize = new AuthorizeOutboundTarget(chat, conversations, { dmUserIds: [], guilds: {} });
    const app = createMcpApp({ bearerToken: mcpToken }, {
      reply: new SendReplyUseCase(chat, authorize),
      send: new SendProactiveMessageUseCase(chat, authorize),
      sendFile: new SendFileUseCase(chat, authorize),
      ownMessage: new ManageOwnMessageUseCase(chat, authorize),
      fetchAttachment: new FetchAttachmentUseCase(chat, authorize),
      history: new FetchHistoryUseCase(chat, authorize),
      typing: new TriggerTypingUseCase(chat, authorize),
      react: new AddReactionUseCase(chat, authorize),
    });

    const baseFetch = fakeFetch(discordFixtures(), { [`HEAD ${webhookUrl}`]: 204 }).fetcher;
    const realMcpFetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:3030/") || url.startsWith(publicUrl + "/")) {
        const path = url.endsWith("/healthz") ? "/healthz" : "/mcp";
        return app.request(path, init);
      }
      return baseFetch(input, init);
    };

    const okIo = fakeIO();
    expect(await runDoctor({ ...env, PUBLIC_BASE_URL: publicUrl }, realMcpFetcher, okIo.print, undefined, directory)).toBe(0);
    expect(okIo.output()).toContain("[PASS] Local /mcp authenticated initialize succeeded");
    expect(okIo.output()).toContain("[PASS] Public /mcp authenticated initialize succeeded");
    expect(okIo.output()).not.toContain(mcpToken);

    const wrongToken = "wrong-synthetic-mcp-bearer-token-value-123456";
    const failIo = fakeIO();
    expect(await runDoctor({ ...env, MCP_BEARER_TOKEN: wrongToken, PUBLIC_BASE_URL: publicUrl }, realMcpFetcher, failIo.print, undefined, directory)).toBe(1);
    expect(failIo.output()).toContain("[FAIL] Local /mcp authenticated initialize returned 401");
    expect(failIo.output()).toContain("[FAIL] Public /mcp authenticated initialize returned 401");
    expect(failIo.output()).not.toContain(mcpToken);
    expect(failIo.output()).not.toContain(wrongToken);
  });

  it("fails on invalid MCP initialize payloads or echoed error bodies and refuses cleartext non-loopback HTTP", async () => {
    const { fetcher, calls } = fakeFetch(discordFixtures(), {
      ...endpoints,
      "GET http://bridge.example.invalid/healthz": 200,
      "GET http://bridge.example.invalid/mcp": 401,
      "POST http://127.0.0.1:3030/mcp": () => new Response(JSON.stringify({
        jsonrpc: "2.0", id: 1, error: { code: -32600, message: `Echoed ${mcpToken}` },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const io = fakeIO();
    expect(await runDoctor(env, fetcher, io.print, "http://bridge.example.invalid", directory)).toBe(1);
    expect(io.output()).toContain("[FAIL] Local /mcp authenticated initialize returned an invalid MCP initialize payload");
    expect(io.output()).toContain("[FAIL] Public /mcp authenticated initialize refused over cleartext HTTP");
    expect(calls.some(({ method, url }) => method === "POST" && url === "http://bridge.example.invalid/mcp")).toBe(false);
    expect(io.output()).not.toContain(mcpToken);
  });

  it("overlays .env over conflicting inherited BOTS_CONFIG_PATH, MCP_PORT, and secrets and warns without printing values", async () => {
    const localBotsPath = "local.bots.json";
    const customSecretEnv = "CUSTOM_ROUTINE_TOKEN";
    await writeFile(join(directory, localBotsPath), JSON.stringify({
      ...example,
      allowlist: { dmUserIds: [], guilds: { [guildId]: { channelIds: [channelId] } } },
      bots: {
        primary: {
          ...example.bots.primary,
          webhook: {
            ...example.bots.primary.webhook,
            url: webhookUrl,
            auth: { type: "bearer", tokenEnv: customSecretEnv },
          },
        },
      },
    }));
    await writeFile(join(directory, ".env"), [
      `DISCORD_BOT_TOKEN=${botToken}`,
      `MCP_BEARER_TOKEN=${mcpToken}`,
      `BOTS_CONFIG_PATH=${localBotsPath}`,
      "MCP_PORT=4041",
      "RECAP_LIMIT=10",
      `PUBLIC_BASE_URL=${publicUrl}`,
      `${customSecretEnv}=${webhookSecret}`,
      "",
    ].join("\n"));

    const inheritedBotToken = "fake-inherited-discord-bot-token";
    const inheritedMcpToken = "fake-inherited-mcp-bearer-token-do-not-print";
    const inheritedBotsPath = "/other-bridge/missing-bots.config.json";
    const inheritedPublicUrl = "https://other-bridge.example.invalid";
    const inheritedCustomSecret = "fake-inherited-custom-routine-secret";
    const inheritedSqlitePath = "/other-bridge/inherited.sqlite";

    const { fetcher, calls } = fakeFetch(discordFixtures(), {
      "GET http://127.0.0.1:4041/healthz": 200,
      [`GET ${publicUrl}/healthz`]: 200,
      [`GET ${publicUrl}/mcp`]: 401,
      [`HEAD ${webhookUrl}`]: 204,
    });
    const io = fakeIO();

    const exitCode = await runDoctor(
      {
        DISCORD_BOT_TOKEN: inheritedBotToken,
        MCP_BEARER_TOKEN: inheritedMcpToken,
        BOTS_CONFIG_PATH: inheritedBotsPath,
        MCP_PORT: "3030",
        PUBLIC_BASE_URL: inheritedPublicUrl,
        [customSecretEnv]: inheritedCustomSecret,
        RECAP_LIMIT: "10",
        SQLITE_PATH: inheritedSqlitePath,
        MCP_HOST: "127.0.0.1",
      },
      fetcher,
      io.print,
      undefined,
      directory,
    );

    expect(exitCode).toBe(0);
    const output = io.output();
    expect(output).not.toContain("[FAIL]");
    expect(calls.some(({ url }) => url === "http://127.0.0.1:4041/healthz")).toBe(true);
    expect(calls.some(({ url }) => url === "http://127.0.0.1:3030/healthz")).toBe(false);

    for (const key of ["DISCORD_BOT_TOKEN", "MCP_BEARER_TOKEN", "BOTS_CONFIG_PATH", "MCP_PORT", "PUBLIC_BASE_URL", customSecretEnv]) {
      expect(output).toContain(`[WARN] ${key} in the inherited environment is overridden by .env`);
    }
    for (const key of ["SQLITE_PATH", "MCP_HOST"]) {
      expect(output).toContain(`[WARN] ${key} is inherited from the process environment and not set in .env`);
    }
    expect(output).not.toContain("RECAP_LIMIT");
    for (const secretOrValue of [
      botToken,
      mcpToken,
      webhookSecret,
      inheritedBotToken,
      inheritedMcpToken,
      inheritedBotsPath,
      inheritedPublicUrl,
      inheritedCustomSecret,
      inheritedSqlitePath,
    ]) {
      expect(output).not.toContain(secretOrValue);
    }
  });

  it("lets an explicit envFile win over ./.env while keeping --public-url precedence over the env file", async () => {
    await writeFile(join(directory, ".env"), "MCP_PORT=3030\nDISCORD_BOT_TOKEN=fake-ignored-default\n");
    const explicitPath = join(directory, "custom.env");
    await writeFile(explicitPath, [
      `DISCORD_BOT_TOKEN=${botToken}`,
      `DISCORD_GUILD_ID=${guildId}`,
      `DISCORD_CHANNEL_ID=${channelId}`,
      `ROUTINE_WEBHOOK_URL=${webhookUrl}`,
      `ROUTINE_WEBHOOK_SECRET=${webhookSecret}`,
      `MCP_BEARER_TOKEN=${mcpToken}`,
      "MCP_PORT=4042",
      "PUBLIC_BASE_URL=https://ignored-from-env-file.example.invalid",
      "",
    ].join("\n"));

    const { fetcher, calls } = fakeFetch(discordFixtures(), {
      "GET http://127.0.0.1:4042/healthz": 200,
      [`GET ${publicUrl}/healthz`]: 200,
      [`GET ${publicUrl}/mcp`]: 401,
      [`HEAD ${webhookUrl}`]: 204,
    });
    const io = fakeIO();

    const exitCode = await runDoctor(
      { MCP_PORT: "3030" },
      fetcher,
      io.print,
      publicUrl,
      directory,
      { envFile: explicitPath },
    );

    expect(exitCode).toBe(0);
    expect(io.output()).toContain("[WARN] MCP_PORT in the inherited environment is overridden by the env file");
    expect(calls.some(({ url }) => url === "http://127.0.0.1:4042/healthz")).toBe(true);
    expect(calls.some(({ url }) => url === `${publicUrl}/healthz`)).toBe(true);
    expect(calls.some(({ url }) => url.includes("ignored-from-env-file"))).toBe(false);
    expect(vi.mocked(probeStdio)).toHaveBeenLastCalledWith(
      expect.objectContaining({ MCP_PORT: 4042, MCP_BEARER_TOKEN: mcpToken }),
      directory,
      undefined,
      undefined,
      [explicitPath],
    );
  });
});
