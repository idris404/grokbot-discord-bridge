# Roadmap

This document tracks post-MVP explorations that are **not built** in the current bridge release.

## P2 — Local `stdio` MCP on the bridge host to drop the public HTTPS tunnel (Exploration, Not Built)

- **Priority & status:** P2 exploration — **not built**.
- **Current constraint:** Architecture A targets hosted Grok Bot webhook routines that run remotely. Because the remote routine calls back into the bridge's MCP tools over the network, the bridge currently exposes a stateless Streamable HTTP `/mcp` server behind `MCP_BEARER_TOKEN` and requires a stable public HTTPS ingress (such as ngrok's free static dev domain, Tailscale Funnel, a Cloudflare named tunnel, or paid cloud hosting).
- **Motivation:** When an operator runs a local agent runtime or local Grok Bot worker on the **same machine** as the bridge, maintaining a public HTTPS tunnel, `PUBLIC_BASE_URL`, and public ingress firewall rules adds operational overhead that a local inter-process transport could avoid.
- **Questions to resolve before building:**
  1. **Single Gateway and SQLite owner:** Only one process should hold the Discord Gateway WebSocket connection and mutate local SQLite state. Because MCP `stdio` clients typically spawn one subprocess per session, a `stdio` entry point would either own the Gateway directly in single-client setups or forward tool calls over a local Unix domain socket / named pipe (`0600` permissions) to the supervised bridge daemon.
  2. **Trigger direction:** Verify how inbound Discord events reach a co-located agent when no hosted HTTPS routine webhook is used (for example, MCP notifications/sampling vs. a loopback-only `http://127.0.0.1` webhook receiver on the same host).
  3. **Security and compatibility:** Keep `DiscordToolUseCases` and fail-closed Discord allowlists identical across transports, ensure `Streamable HTTP` remains fully supported for remote hosted Grok Bot routines, and avoid weakening secret isolation on multi-user hosts.

## Post-MVP — Discord voice channel participation (Not Built)

- **Status:** Post-MVP idea — **not built**.
- **Scope:** The current bridge supports Discord text channels, public threads, announcement channels, slash commands, attachments, and DMs. Voice channel connection, audio capture, and real-time voice streaming are out of scope for the current architecture.
