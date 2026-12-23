import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { adaptersLayer } from "../src/adapters/index.js";
import { applicationLayer } from "../src/application/index.js";
import { domainLayer } from "../src/domain/index.js";
import { mainLayer } from "../src/main/index.js";

describe("Clean Architecture skeleton", () => {
  it("exports the four layer entry points", () => {
    expect([domainLayer, applicationLayer, adaptersLayer, mainLayer]).toEqual([
      "domain",
      "application",
      "adapters",
      "main",
    ]);
  });

  const externalImports = [
    "discord.js",
    "@modelcontextprotocol/sdk/server/index.js",
    "hono",
    "@hono/node-server",
    "better-sqlite3",
    "node:http",
    "node:https",
    "zod",
  ];

  it.each([
    {
      filePath: "src/domain/index.ts",
      forbidden: [...externalImports, "../application/index.js", "../adapters/index.js", "../main/index.js"],
      allowed: "./message.js",
    },
    {
      filePath: "src/application/index.ts",
      forbidden: [...externalImports, "../adapters/index.js", "../main/index.js"],
      allowed: "../domain/index.js",
    },
  ])("enforces import boundaries for $filePath", async ({ filePath, forbidden, allowed }) => {
    const eslint = new ESLint();
    const imports = forbidden.map((specifier) => `import "${specifier}";`).join("\n");
    const [rejected] = await eslint.lintText(imports, { filePath });

    expect(rejected.messages.map(({ ruleId }) => ruleId)).toEqual(
      forbidden.map(() => "no-restricted-imports"),
    );

    const [accepted] = await eslint.lintText(`import "${allowed}";`, { filePath });
    expect(accepted.messages).toEqual([]);
  });
});
