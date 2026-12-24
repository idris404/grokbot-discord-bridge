import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_EXIT_CODE, ConfigurationError } from "../src/adapters/config/configuration-error.js";
import {
  extractEnvFileArgs,
  extractExecArgvEnvFiles,
  inspectEnvOverrides,
  loadEnvOverlay,
  overlayEnvValues,
  parseEnvContent,
  resolveEnvFileSpecs,
} from "../src/adapters/config/env-file.js";
import { resolveInviteUrl } from "../src/adapters/discord/invite-url.js";

const tsx = createRequire(import.meta.url).resolve("tsx");
const cliPath = resolve("src/main/cli.ts");
const runPath = resolve("src/main/run.ts");
const inviteScriptPath = resolve("src/main/invite-url.ts");
const registerScriptPath = resolve("src/main/register-commands.ts");

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "grokbot-env-file-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("env-file helper", () => {
  it("parses quotes, comments, export prefix, multiline values, and empty assignments", () => {
    const parsed = parseEnvContent([
      "# leading comment",
      "PLAIN=value # trailing comment",
      'export EXPORTED="quoted # hash = equals"',
      "SINGLE='keep # literal'",
      "MULTILINE=`line1\nline2`",
      "EMPTY=",
      "DUPLICATE=first",
      "DUPLICATE=second",
      "",
    ].join("\n"));

    expect(parsed).toEqual({
      PLAIN: "value",
      EXPORTED: "quoted # hash = equals",
      SINGLE: "keep # literal",
      MULTILINE: "line1\nline2",
      EMPTY: "",
      DUPLICATE: "second",
    });
  });

  it("overlays .env values over inherited env while keeping unspecified inherited variables", async () => {
    await writeFile(join(directory, ".env"), [
      "MCP_PORT=4041",
      "export BOTS_CONFIG_PATH='custom.bots.json'",
      "PUBLIC_BASE_URL=",
      "ONLY_IN_FILE=from-file",
      "",
    ].join("\n"));

    const inherited = {
      MCP_PORT: "3030",
      BOTS_CONFIG_PATH: "/other/missing.json",
      PUBLIC_BASE_URL: "https://other.example.invalid",
      MCP_HOST: "127.0.0.1",
      UNSET_KEY: undefined,
    };

    const result = loadEnvOverlay(inherited, { directory });
    expect(result.loadedFiles).toEqual([join(directory, ".env")]);
    expect(result.explicit).toBe(false);
    expect(result.env).toEqual({
      MCP_PORT: "4041",
      BOTS_CONFIG_PATH: "custom.bots.json",
      PUBLIC_BASE_URL: "",
      ONLY_IN_FILE: "from-file",
      MCP_HOST: "127.0.0.1",
    });
    // Does not mutate the caller's environment object.
    expect(inherited.MCP_PORT).toBe("3030");
  });

  it("ignores missing default .env and rejects missing explicit --env-file or unreadable .env", async () => {
    const inherited = { MCP_PORT: "3030" };
    const missingDefault = loadEnvOverlay(inherited, { directory });
    expect(missingDefault.loadedFiles).toEqual([]);
    expect(missingDefault.env).toEqual({ MCP_PORT: "3030" });

    expect(() => loadEnvOverlay(inherited, { directory, envFile: "missing.env" }))
      .toThrow(ConfigurationError);
    expect(() => loadEnvOverlay(inherited, { directory, envFile: "missing.env" }))
      .toThrow("Env file not found. Check --env-file.");

    await mkdir(join(directory, ".env"));
    expect(() => loadEnvOverlay(inherited, { directory }))
      .toThrow("Could not read .env. Check that the file is readable.");
  });

  it("prefers explicit envFile over ./.env and applies multiple envFiles in order", async () => {
    await writeFile(join(directory, ".env"), "MCP_PORT=3030\nFROM_DEFAULT=yes\n");
    await writeFile(join(directory, "first.env"), "MCP_PORT=4041\nMCP_HOST=127.0.0.1\n");
    await writeFile(join(directory, "second.env"), "MCP_PORT=5051\n");

    const single = loadEnvOverlay({ MCP_PORT: "2020" }, { directory, envFile: "first.env" });
    expect(single.env.MCP_PORT).toBe("4041");
    expect(single.env.FROM_DEFAULT).toBeUndefined();

    const layered = loadEnvOverlay({ MCP_PORT: "2020" }, {
      directory,
      envFiles: [
        { path: "first.env", required: true },
        { path: "second.env", required: true },
      ],
    });
    expect(layered.env).toEqual({ MCP_PORT: "5051", MCP_HOST: "127.0.0.1" });
    expect(layered.loadedFiles).toEqual([join(directory, "first.env"), join(directory, "second.env")]);
  });

  it("ignores __proto__ entries safely during overlay", () => {
    const merged = overlayEnvValues({ KEEP: "1" }, { __proto__: "polluted", SAFE: "2" });
    expect(merged).toEqual({ KEEP: "1", SAFE: "2" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("extracts --env-file flags from CLI args and Node execArgv", () => {
    expect(extractEnvFileArgs(["--env-file", "a.env", "doctor", "--public-url", "https://example.invalid"]))
      .toEqual({ envFiles: ["a.env"], rest: ["doctor", "--public-url", "https://example.invalid"] });
    expect(extractEnvFileArgs(["mcp-stdio", "--env-file=b.env", "--", "--env-file", "ignored.env"]))
      .toEqual({ envFiles: ["b.env"], rest: ["mcp-stdio", "--", "--env-file", "ignored.env"] });
    expect(() => extractEnvFileArgs(["start", "--env-file"])).toThrow("Provide a file path after --env-file.");
    expect(() => extractEnvFileArgs(["start", "--env-file="])).toThrow("Provide a file path after --env-file=.");

    expect(extractExecArgvEnvFiles([
      "--import", "tsx",
      "--env-file=first.env",
      "--env-file", "second.env",
      "--env-file-if-exists=optional.env",
      "--env-file-if-exists", "optional2.env",
    ])).toEqual([
      { path: "first.env", required: true },
      { path: "second.env", required: true },
      { path: "optional.env", required: false },
      { path: "optional2.env", required: false },
    ]);

    expect(resolveEnvFileSpecs({
      directory,
      cliEnvFiles: ["cli.env"],
      execArgv: ["--env-file=exec.env"],
    })).toEqual({
      specs: [{ path: join(directory, "cli.env"), required: true }],
      explicit: true,
    });
  });

  it("identifies overridden and inherited-only bridge variables without leaking values", () => {
    const result = inspectEnvOverrides(
      {
        PATH: "/usr/bin",
        MCP_PORT: "3030",
        MCP_HOST: "127.0.0.1",
        BOTS_CONFIG_PATH: "/other/bots.config.json",
        MCP_BEARER_TOKEN: "fake-inherited-secret",
        CUSTOM_TOKEN: "fake-custom-secret",
      },
      {
        MCP_PORT: "4041",
        MCP_HOST: "127.0.0.1",
        MCP_BEARER_TOKEN: "fake-file-secret",
      },
      ["MCP_PORT", "MCP_HOST", "BOTS_CONFIG_PATH", "MCP_BEARER_TOKEN", "CUSTOM_TOKEN"],
    );

    expect(result).toEqual({
      overridden: ["MCP_PORT", "MCP_BEARER_TOKEN"],
      inheritedOnly: ["BOTS_CONFIG_PATH", "CUSTOM_TOKEN"],
    });
  });
});

describe("CLI and script env precedence", () => {
  const inheritedAppId = "100000000000000001";
  const fileAppId = "200000000000000002";
  const explicitFileAppId = "300000000000000003";
  const cliAppId = "400000000000000004";

  it("applies CLI > --env-file > .env > inherited env in invite-url CLI and script", async () => {
    await writeFile(join(directory, ".env"), `DISCORD_APPLICATION_ID=${fileAppId}\n`);
    await writeFile(join(directory, "custom.env"), `DISCORD_APPLICATION_ID=${explicitFileAppId}\n`);

    const fromDotEnv = spawnSync(process.execPath, ["--import", tsx, cliPath, "invite-url"], {
      cwd: directory,
      env: { PATH: process.env.PATH, DISCORD_APPLICATION_ID: inheritedAppId },
      encoding: "utf8",
      timeout: 8_000,
    });
    expect(fromDotEnv.status, fromDotEnv.stderr).toBe(0);
    expect(fromDotEnv.stdout).toContain(`client_id=${fileAppId}`);

    const fromExplicitFile = spawnSync(
      process.execPath,
      ["--import", tsx, cliPath, "invite-url", "--env-file", "custom.env"],
      {
        cwd: directory,
        env: { PATH: process.env.PATH, DISCORD_APPLICATION_ID: inheritedAppId },
        encoding: "utf8",
        timeout: 8_000,
      },
    );
    expect(fromExplicitFile.status, fromExplicitFile.stderr).toBe(0);
    expect(fromExplicitFile.stdout).toContain(`client_id=${explicitFileAppId}`);

    const fromNodeExecArgv = spawnSync(
      process.execPath,
      [`--env-file=${join(directory, "custom.env")}`, "--import", tsx, inviteScriptPath],
      {
        cwd: directory,
        env: { PATH: process.env.PATH, DISCORD_APPLICATION_ID: inheritedAppId },
        encoding: "utf8",
        timeout: 8_000,
      },
    );
    expect(fromNodeExecArgv.status, fromNodeExecArgv.stderr).toBe(0);
    expect(fromNodeExecArgv.stdout).toContain(`client_id=${explicitFileAppId}`);

    const fromCliArg = spawnSync(
      process.execPath,
      ["--import", tsx, inviteScriptPath, cliAppId],
      {
        cwd: directory,
        env: { PATH: process.env.PATH, DISCORD_APPLICATION_ID: inheritedAppId },
        encoding: "utf8",
        timeout: 8_000,
      },
    );
    expect(fromCliArg.status, fromCliArg.stderr).toBe(0);
    expect(fromCliArg.stdout).toContain(`client_id=${cliAppId}`);
  });

  it("derives invite-url application ID from the overlaid .env / --env-file token over inherited env", async () => {
    const dotEnvToken = "fake-dotenv-bot-token";
    const explicitToken = "fake-explicit-bot-token";
    await writeFile(join(directory, ".env"), [
      "DISCORD_APPLICATION_ID=",
      `DISCORD_BOT_TOKEN=${dotEnvToken}`,
      "",
    ].join("\n"));
    await writeFile(join(directory, "custom.env"), [
      "DISCORD_APPLICATION_ID=",
      `DISCORD_BOT_TOKEN=${explicitToken}`,
      "",
    ].join("\n"));

    const inherited = {
      DISCORD_APPLICATION_ID: inheritedAppId,
      DISCORD_BOT_TOKEN: "fake-inherited-bot-token",
    };
    const seenTokens: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe("https://discord.com/api/v10/applications/@me");
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenTokens.push(auth);
      const id = auth === `Bot ${explicitToken}` ? explicitFileAppId : fileAppId;
      return Response.json({ id });
    });

    const dotEnvOverlay = loadEnvOverlay(inherited, { directory });
    expect(await resolveInviteUrl(undefined, dotEnvOverlay.env, fetcher)).toContain(`client_id=${fileAppId}`);

    const explicitOverlay = loadEnvOverlay(inherited, { directory, envFile: "custom.env" });
    expect(await resolveInviteUrl(undefined, explicitOverlay.env, fetcher)).toContain(`client_id=${explicitFileAppId}`);
    expect(seenTokens).toEqual([`Bot ${dotEnvToken}`, `Bot ${explicitToken}`]);

    await writeFile(join(directory, ".env"), [
      "DISCORD_APPLICATION_ID=",
      "DISCORD_BOT_TOKEN=replace-with-discord-bot-token",
      "",
    ].join("\n"));

    for (const commandArgs of [["--import", tsx, cliPath, "invite-url"], ["--import", tsx, inviteScriptPath]]) {
      const result = spawnSync(process.execPath, commandArgs, {
        cwd: directory,
        env: { PATH: process.env.PATH, ...inherited },
        encoding: "utf8",
        timeout: 8_000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/DISCORD_BOT_TOKEN.*placeholder/i);
    }
  });

  it("overlays .env before validating credentials in register-commands and run entrypoints", async () => {
    await writeFile(join(directory, ".env"), [
      "DISCORD_BOT_TOKEN=fake-valid-token",
      "DISCORD_APPLICATION_ID=not-a-snowflake",
      "BOTS_CONFIG_PATH=missing-from-dotenv.json",
      "",
    ].join("\n"));

    const reg = spawnSync(process.execPath, ["--import", tsx, registerScriptPath], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        DISCORD_BOT_TOKEN: "replace-with-discord-bot-token",
        DISCORD_APPLICATION_ID: inheritedAppId,
      },
      encoding: "utf8",
      timeout: 8_000,
    });
    // .env replaced the invalid placeholder token and overrode the inherited app ID with an invalid ID,
    // failing locally on app ID validation instead of DISCORD_BOT_TOKEN and without network calls.
    expect(reg.status).toBe(1);
    expect(reg.stderr).toContain("Command registration failed");
    expect(reg.stderr).not.toContain("Invalid bridge environment (DISCORD_BOT_TOKEN)");

    const runResult = spawnSync(process.execPath, ["--import", tsx, runPath], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        DISCORD_BOT_TOKEN: "replace-with-discord-bot-token",
        BOTS_CONFIG_PATH: "bots.config.example.json",
      },
      encoding: "utf8",
      timeout: 8_000,
    });
    expect(runResult.status).toBe(CONFIG_EXIT_CODE);
    expect(runResult.stderr).toContain("Bots configuration file not found. Check BOTS_CONFIG_PATH.");

    const startResult = spawnSync(process.execPath, ["--import", tsx, cliPath, "start"], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        DISCORD_BOT_TOKEN: "replace-with-discord-bot-token",
        BOTS_CONFIG_PATH: "bots.config.example.json",
      },
      encoding: "utf8",
      timeout: 8_000,
    });
    expect(startResult.status).toBe(CONFIG_EXIT_CODE);
    expect(startResult.stderr).toContain("Bots configuration file not found. Check BOTS_CONFIG_PATH.");

    const missingExplicit = spawnSync(
      process.execPath,
      ["--import", tsx, cliPath, "start", "--env-file", "does-not-exist.env"],
      {
        cwd: directory,
        env: { PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 8_000,
      },
    );
    expect(missingExplicit.status).not.toBe(0);
    expect(missingExplicit.stderr.toLowerCase()).toContain("not found");
  });
});
