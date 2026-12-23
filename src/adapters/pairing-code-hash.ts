import { createHash } from "node:crypto";
import { normalizePairingCode } from "../domain/index.js";

export function hashPairingCode(rawCode: string): string | undefined {
  const normalized = normalizePairingCode(rawCode);
  return normalized === undefined ? undefined : createHash("sha256").update(normalized).digest("hex");
}
