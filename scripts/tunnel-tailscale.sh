#!/usr/bin/env bash
set -euo pipefail

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "--foreground" ) ]]; then
  printf '%s\n' 'Usage: tunnel-tailscale.sh [--foreground]' >&2
  exit 1
fi
if ! command -v tailscale >/dev/null 2>&1; then
  printf '%s\n' 'Install Tailscale and make sure the tailscale CLI is on PATH.' >&2
  exit 1
fi

port="${PORT:-3030}"
if [[ ! "$port" =~ ^[0-9]{1,5}$ ]] || (( 10#$port < 1 || 10#$port > 65535 )); then
  printf '%s\n' 'Set PORT to a local port number from 1 to 65535.' >&2
  exit 1
fi

printf '%s\n' 'Run tailscale funnel status to confirm your public hostname.' \
  'MCP URL: https://<host>.<tailnet>.ts.net/mcp'
if [[ ${1:-} == "--foreground" ]]; then
  exec tailscale funnel "$port"
fi
exec tailscale funnel --bg "$port"
