import { lstat, open, unlink } from "node:fs/promises";
import { parseEnv } from "node:util";
import { ConfigurationError } from "../../adapters/config/configuration-error.js";

export function publicBaseUrl(value: string) {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ConfigurationError("Enter an HTTP(S) public base URL without credentials, a query, or a fragment.");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export async function assertEnvAbsent(path: string) {
  try {
    await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  throw new ConfigurationError("An .env file already exists. Move it to a safe location before running init.");
}

function envLine(key: string, value: string) {
  if (!["\r", "\n", "\0"].some((character) => value.includes(character))) {
    for (const quote of ["'", '"', "`"]) {
      const line = `${key}=${quote}${value}${quote}`;
      const parsed = parseEnv(line);
      if (Object.keys(parsed).length === 1 && parsed[key] === value) return line;
    }
  }
  throw new ConfigurationError(`The value for ${key} cannot be stored safely in .env.`);
}

export async function writeNewEnv(path: string, values: Record<string, string>) {
  const contents = Object.entries(values).map(([key, value]) => envLine(key, value)).join("\n") + "\n";
  const file = await open(path, "wx", 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(contents, "utf8");
  } catch (error) {
    await file.close();
    await unlink(path);
    throw error;
  }
  await file.close();
}
