import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("keeps the inline README setup prompt identical to GROKBOT-INSTALL", async () => {
  const prompt = async (path: string) => (await readFile(path, "utf8")).match(/```text\r?\n([\s\S]*?)```/)?.[1];
  const install = await prompt("GROKBOT-INSTALL.md");
  expect(install).toContain("mcp-stdio");
  expect(await prompt("README.md")).toBe(install);
});
