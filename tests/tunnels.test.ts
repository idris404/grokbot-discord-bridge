import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const primaryToken = "synthetic-dotenv-ngrok-token";
const exportedToken = "synthetic-exported-ngrok-token";
const domain = "tunnel.example.invalid";
let directory: string;
let bin: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "grokbot-tunnel-"));
  bin = join(directory, "bin");
  await mkdir(bin);
  await symlink(process.execPath, join(bin, "node"));
  await symlink("/usr/bin/touch", join(bin, "touch"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function installStub(name: "ngrok" | "tailscale") {
  await writeFile(join(bin, name), `#!/usr/bin/env node
const token = process.env.NGROK_AUTHTOKEN;
console.log(JSON.stringify({
  args: process.argv.slice(2),
  auth: token === "${primaryToken}" ? "dotenv" : token === "${exportedToken}" ? "exported" : "none",
  unrelatedEnv: process.env.UNRELATED_BRIDGE_SECRET !== undefined,
}));
`, { mode: 0o700 });
}

function run(script: "ngrok" | "tailscale", args: string[] = [], env: Record<string, string> = {}) {
  const path = fileURLToPath(new URL(`../scripts/tunnel-${script}.sh`, import.meta.url));
  return spawnSync("/bin/bash", [path, ...args], {
    cwd: directory, env: { PATH: bin, ...env }, encoding: "utf8", timeout: 5_000,
  });
}

function stubOutput(stdout: string) {
  return JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? "{}");
}

describe("ngrok tunnel", () => {
  it("parses .env as data and delivers only the ngrok token via the environment", async () => {
    await installStub("ngrok");
    await writeFile(join(directory, ".env"), [
      `NGROK_AUTHTOKEN='${primaryToken}'`,
      `NGROK_DOMAIN="${domain}" # static dev domain`,
      "NODE_OPTIONS=--require=/nonexistent.js",
      "UNRELATED_BRIDGE_SECRET=$(touch marker)",
      "",
    ].join("\n"));
    const result = run("ngrok");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`https://${domain}/mcp`);
    expect(stubOutput(result.stdout)).toEqual({
      args: ["http", `--url=${domain}`, "3030"], auth: "dotenv", unrelatedEnv: false,
    });
    expect(result.stdout + result.stderr).not.toContain(primaryToken);
    await expect(stat(join(directory, "marker"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps exported values and forwards a custom port without needing .env", async () => {
    await installStub("ngrok");
    const result = run("ngrok", [], { NGROK_AUTHTOKEN: exportedToken, NGROK_DOMAIN: domain, PORT: "4041" });
    expect(result.status).toBe(0);
    expect(stubOutput(result.stdout)).toMatchObject({ args: ["http", `--url=${domain}`, "4041"], auth: "exported" });
  });

  it("prefers exported values when .env also defines them", async () => {
    await installStub("ngrok");
    await writeFile(join(directory, ".env"), `NGROK_AUTHTOKEN=${primaryToken}\nNGROK_DOMAIN=dotenv.example.invalid\n`);
    const result = run("ngrok", [], { NGROK_AUTHTOKEN: exportedToken, NGROK_DOMAIN: domain });
    expect(result.status).toBe(0);
    expect(stubOutput(result.stdout)).toMatchObject({ args: ["http", `--url=${domain}`, "3030"], auth: "exported" });
    expect(result.stdout + result.stderr).not.toContain(exportedToken);
  });

  it.each([
    [{ NGROK_DOMAIN: domain }, "NGROK_AUTHTOKEN"],
    [{ NGROK_AUTHTOKEN: exportedToken }, "NGROK_DOMAIN"],
    [{ NGROK_AUTHTOKEN: exportedToken, NGROK_DOMAIN: `https://${domain}/mcp` }, "NGROK_DOMAIN"],
    [{ NGROK_AUTHTOKEN: exportedToken, NGROK_DOMAIN: domain, PORT: "--help" }, "Set PORT"],
  ])("rejects incomplete or malformed settings (%#)", async (env, hint) => {
    await installStub("ngrok");
    const result = run("ngrok", [], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(hint);
    expect(result.stderr).not.toContain(exportedToken);
    expect(result.stdout).toBe("");
  });

  it("gives an install hint when ngrok is absent", () => {
    const result = run("ngrok");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Install the ngrok CLI");
  });
});

describe("Tailscale Funnel", () => {
  it("starts a background Funnel by default and prints the status and MCP hints", async () => {
    await installStub("tailscale");
    const result = run("tailscale");
    expect(result.status).toBe(0);
    expect(stubOutput(result.stdout)).toMatchObject({ args: ["funnel", "--bg", "3030"] });
    expect(result.stdout).toContain("tailscale funnel status");
    expect(result.stdout).toContain("https://<host>.<tailnet>.ts.net/mcp");
  });

  it("supports foreground mode and a custom port", async () => {
    await installStub("tailscale");
    const result = run("tailscale", ["--foreground"], { PORT: "4041" });
    expect(result.status).toBe(0);
    expect(stubOutput(result.stdout)).toMatchObject({ args: ["funnel", "4041"] });
  });

  it("gives an install hint when Tailscale is absent", () => {
    const result = run("tailscale");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Install Tailscale");
  });

  it.each(["0", "65536"])("rejects invalid port %s", async (port) => {
    await installStub("tailscale");
    const result = run("tailscale", [], { PORT: port });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Set PORT");
  });
});
