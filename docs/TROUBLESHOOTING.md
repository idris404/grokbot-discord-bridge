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

## Common setup issues

- **Private repository access (`git clone` fails):** This repository is private, so cloning without authenticated GitHub credentials fails. Have the repository owner invite the tester as a collaborator or provide a source archive; see [Repository access](MANUAL-SETUP.md#repository-access).
- **Inherited environment variables on shared hosts:** On shared hosts or machines already running another bridge, exported shell or host environment variables (such as `DISCORD_BOT_TOKEN`, `MCP_PORT`, `ROUTINE_WEBHOOK_URL`, `ROUTINE_WEBHOOK_SECRET`, or `BOTS_CONFIG_PATH`) do not override values defined in `.env` (or an explicit `--env-file PATH`): the env file wins. A key that is not defined in the env file still comes from the inherited environment. Run `doctor`, which warns (naming variables only, never values) when an inherited bridge variable differs from the env file or is set only in the inherited environment. See [Environment file precedence](CONFIGURATION.md#environment-file-precedence).
- **Placeholder values from `.env.example`:** Copying `.env.example` populates `.env` with placeholder tokens (`replace-with-*`) and `https://example.invalid/routine`. Replace required placeholders and remove unused placeholder entries before starting the bridge or running `init`.
- **Routine webhook secret not yet available after creation:** When Grok Bot creates a webhook-triggered routine, the webhook secret only becomes available to the agent on its next turn. Expect a short wait before the next turn, or have the bridge owner copy the URL and Bearer secret from the routine's **Webhook** section into `.env`.
- **Running a second bridge on the same host:** Port `3030` can only serve one bridge daemon. Set a different `MCP_PORT` in the second checkout's `.env` (along with a separate `SQLITE_PATH`); both the daemon and the `mcp-stdio` proxy read `MCP_PORT` from `.env`.
- **Providing `DISCORD_BOT_TOKEN` without echo:** Use a Grok Bot vault environment secret written with `umask 077`, or have the bridge owner enter the token in their own private terminal. See [Providing `DISCORD_BOT_TOKEN` without echo](MANUAL-SETUP.md#providing-discord_bot_token-without-echo).

## Limits and caveats

- The bridge enforces **200 attempts per rolling hour per routine** and **300 globally** in one process. It counts retries, serializes dispatches per destination, and applies the configured per-user cooldown. These counters restart with the process. The routine's own service limits may also apply.
- Routine work is asynchronous. A typing indicator or a 2xx webhook response cannot confirm delivery or scheduling. Bounded retries apply to HTTP 429 and 5xx. Whether the routine deduplicates requests depends on how it uses the idempotency key.
- The webhook auth mode, field names, and scheduler behavior must match the operator's routine. The bridge stores reminder metadata. Scheduling and delivery remain routine responsibilities.
- Inbound attachment metadata is limited to 10 accepted files of up to 8 MiB each and uses signed Discord CDN links that can expire. Outbound uploads allow one file of 1 byte to 8 MiB. Discord permissions still apply, and outbound MCP tools deny private threads.
- Native Grok Bot preview access, UI behavior, and live connector compatibility were not verified during this repository's runs. Validate your account's webhook and MCP capabilities before the demo. This bridge uses the configured webhook and MCP routes and provides no preview enrollment.
