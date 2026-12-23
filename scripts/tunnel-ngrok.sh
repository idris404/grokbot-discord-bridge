#!/usr/bin/env bash
set +x
set -euo pipefail

if ! command -v ngrok >/dev/null 2>&1; then
  printf '%s\n' 'Install the ngrok CLI and make sure ngrok is on PATH.' >&2
  exit 1
fi

port="${PORT:-3030}"
if [[ ! "$port" =~ ^[0-9]{1,5}$ ]] || (( 10#$port < 1 || 10#$port > 65535 )); then
  printf '%s\n' 'Set PORT to a local port number from 1 to 65535.' >&2
  exit 1
fi

# Parse only the tunnel settings. A dotenv file is data, never shell code.
settings="$(node --input-type=module - <<'NODE'
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

let dotenv = {};
try {
  dotenv = parseEnv(readFileSync(".env", "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") {
    console.error("Could not read .env. Check that the file is readable.");
    process.exit(1);
  }
}

const token = process.env.NGROK_AUTHTOKEN ?? dotenv.NGROK_AUTHTOKEN ?? "";
const domain = process.env.NGROK_DOMAIN ?? dotenv.NGROK_DOMAIN ?? "";
if (!/^[!-~]+$/.test(token)) {
  console.error("Set NGROK_AUTHTOKEN in .env or export it in your shell.");
  process.exit(1);
}
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
if (domain.length > 253 || !hostname.test(domain)) {
  console.error("Set NGROK_DOMAIN to your ngrok dashboard hostname without https:// or a path.");
  process.exit(1);
}
process.stdout.write(`${token}\n${domain}`);
NODE
)"
{
  IFS= read -r NGROK_AUTHTOKEN
  IFS= read -r NGROK_DOMAIN
} <<< "$settings"
unset settings
export NGROK_AUTHTOKEN

printf 'MCP URL: https://%s/mcp\n' "$NGROK_DOMAIN"
exec ngrok http --url="$NGROK_DOMAIN" "$port"
