import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { lstat, mkdtemp, open, rename, rm, unlink } from "node:fs/promises";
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
  if (!value.includes("\0")) {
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

export async function readEnvForUpdate(path: string) {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new ConfigurationError("Update requires a regular .env file.");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new ConfigurationError("Update requires a regular .env file.");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function updateEnv(path: string, original: string, values: Record<string, string>) {
  const lockPath = `${path}.init.lock`;
  const lock = await open(lockPath, "wx", 0o600);
  try {
    if (await readEnvForUpdate(path) !== original) throw new ConfigurationError(".env changed during init. Run init again.");
    const directory = await mkdtemp(join(dirname(path), ".env.init-"));
    try {
      const updated = join(directory, "settings");
      await writeNewEnv(updated, values);
      if (await readEnvForUpdate(path) !== original) throw new ConfigurationError(".env changed during init. Run init again.");
      await rename(updated, path);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
