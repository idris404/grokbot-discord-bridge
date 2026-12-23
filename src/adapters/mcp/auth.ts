import { createHash, timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";

export interface McpAccess {
  bearerToken: string;
  allowedIps?: readonly string[];
  allowedOrigins?: readonly string[];
}

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

function mapAddress(address: string) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped && isIP(mapped[1]) === 4 ? mapped[1] : address;
}

export function createMcpAuthorization({ bearerToken, allowedIps, allowedOrigins = [] }: McpAccess) {
  const expected = digest(bearerToken);
  const ips = new BlockList();
  for (const address of allowedIps ?? []) {
    const normalized = mapAddress(address);
    const family = isIP(normalized);
    if (!family) throw new Error("Invalid MCP IP allowlist");
    ips.addAddress(normalized, family === 4 ? "ipv4" : "ipv6");
  }

  return (request: Request, remoteAddress?: string): 401 | 403 | undefined => {
    const origin = request.headers.get("origin");
    if (origin !== null && !allowedOrigins.includes(origin)) return 403;

    const authorization = request.headers.get("authorization") ?? "";
    const match = /^(?:Bearer )?([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization);
    if (!match || !timingSafeEqual(expected, digest(match[1]))) return 401;

    if (allowedIps !== undefined) {
      const address = remoteAddress ? mapAddress(remoteAddress) : "";
      const family = isIP(address);
      if (!family || !ips.check(address, family === 4 ? "ipv4" : "ipv6")) return 403;
    }
  };
}
