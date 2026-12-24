# Troubleshooting

## Setup diagnostics

Once the bridge is running, run `node dist/main/cli.js doctor`. The checklist
checks Discord configuration and access, the local health endpoint, an
authenticated MCP `initialize` handshake against local `/mcp` (using
`MCP_BEARER_TOKEN` without ever printing it), and webhook reachability via
HEAD. It exits with status 1 when a required check fails. Set
`PUBLIC_BASE_URL` in `.env` or run
`node dist/main/cli.js doctor --public-url https://bridge.example.invalid` to
also test public health, confirm that the public MCP endpoint returns 401
without authorization, and verify an authenticated MCP `initialize` handshake
over public HTTPS. The webhook probe sends no credentials and never triggers
a routine with POST. Any HTTP response produces a warning because it confirms
reachability only. The probe fails when it receives no HTTP response.
Missing thread permissions are warnings in inline-only mode. When `.env` (or
`--env-file PATH`) is present, `doctor` also warns (naming variables only, never
values) if inherited bridge environment variables are overridden by the env file
or come only from the inherited environment.

## Startup configuration errors

`npm run up` and `grokbot-discord-bridge up` (including `--tunnel`) validate required bridge configuration before starting the supervisor—applying the same `.env` / `--env-file` precedence over inherited environment variables as the bridge itself (keys defined in the active env file win, including empty assignments such as `ROUTINE_WEBHOOK_SECRET=`, while omitted keys fall back to the inherited environment)—and stop without restarting if the bridge exits with configuration error code `78`.

If `up` exits immediately mentioning a missing or invalid setting—such as `ROUTINE_WEBHOOK_SECRET`, `ROUTINE_WEBHOOK_URL`, `DISCORD_BOT_TOKEN`, `MCP_BEARER_TOKEN`, or a `bots.config.json` webhook secret—finish setup by adding real values to `.env` (or updating `bots.config.json`) with no `replace-with-...` placeholders, then start the bridge again. Secret values are never printed in error messages. Genuine runtime crashes still restart automatically with exponential backoff.

## Limits and caveats

- The bridge enforces **200 attempts per rolling hour per routine** and **300 globally** in one process. It counts retries, serializes dispatches per destination, and applies the configured per-user cooldown. These counters restart with the process. The routine's own service limits may also apply.
- Routine work is asynchronous. A typing indicator or a 2xx webhook response cannot confirm delivery or scheduling. Bounded retries apply to HTTP 429 and 5xx. Whether the routine deduplicates requests depends on how it uses the idempotency key.
- The webhook auth mode, field names, and scheduler behavior must match the operator's routine. The bridge stores reminder metadata. Scheduling and delivery remain routine responsibilities.
- Inbound attachment metadata is limited to 10 accepted files of up to 8 MiB each and uses signed Discord CDN links that can expire. Outbound uploads allow one file of 1 byte to 8 MiB. Discord permissions still apply, and outbound MCP tools deny private threads.
- Native Grok Bot preview access, UI behavior, and live connector compatibility were not verified during this repository's runs. Validate your account's webhook and MCP capabilities before the demo. This bridge uses the configured webhook and MCP routes and provides no preview enrollment.
