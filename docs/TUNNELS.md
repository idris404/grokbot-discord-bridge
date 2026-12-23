# Stable HTTPS tunnels for the bridge

Start the bridge and confirm that `http://127.0.0.1:3030/healthz` responds before starting a host tunnel. Both launcher scripts forward port 3030 by default. If you changed `MCP_PORT`, pass the same value as `PORT`, for example `PORT=4041 npm run tunnel:ngrok`.

## ngrok with a free static dev domain

1. Install the ngrok agent. Copy your agent authtoken and the assigned dev domain from the dashboard. The free dev domain keeps the same name when the agent restarts. [ngrok domains](https://ngrok.com/docs/gateway/domains/)
2. Set `NGROK_AUTHTOKEN` and `NGROK_DOMAIN` in the repository's `.env` or export them in the shell. Use only the hostname for `NGROK_DOMAIN`, without `https://` or `/mcp`. Keep the auth token in your local environment.
3. Run `npm run tunnel:ngrok` from the repository root. Once ngrok is connected, use the displayed MCP URL. Stop the agent with Ctrl-C.

### ngrok with Docker Compose

The Compose setup also needs `bots.config.json`. Set the same ngrok variables and start the optional profile:

```sh
docker compose --profile ngrok up --build -d
docker compose logs -f ngrok
```

The agent forwards to `bridge:3030` on the Compose network. Set the connector URL to `https://<NGROK_DOMAIN>/mcp`, using your assigned hostname. To stop the stack and retain the SQLite volume, run `docker compose --profile ngrok down`. [ngrok Docker guide](https://ngrok.com/docs/using-ngrok-with/docker/)

## Tailscale Funnel

Install and sign in to Tailscale on the host. Enable MagicDNS and HTTPS for the tailnet, and make sure its policy allows this device to use Funnel. The first run may ask you to authorize Funnel. Funnel exposes the service to the public internet. [Tailscale Funnel prerequisites](https://tailscale.com/docs/features/tailscale-funnel)

```sh
npm run tunnel:tailscale
tailscale funnel status
```

Use the hostname shown by Tailscale as `https://<host>.<tailnet>.ts.net/mcp`. The launcher starts Funnel in the background. Stop it with `tailscale funnel --bg 3030 off`, substituting your local port if needed. To keep it in the foreground and stop it with Ctrl-C, run `npm run tunnel:tailscale -- --foreground`. [Tailscale Funnel command reference](https://tailscale.com/docs/reference/tailscale-cli/funnel)

## Cloudflare named tunnel

For a domain managed in Cloudflare, create a remotely managed Cloudflare Tunnel and give it a public hostname. For a Compose deployment, configure the hostname's HTTP origin as `http://bridge:3030`, set `CLOUDFLARED_TUNNEL_TOKEN` in `.env`, and run:

```sh
docker compose --profile named-tunnel up -d --build
```

Use that hostname with `/mcp`. For a host-native `cloudflared` agent, configure the origin as `http://127.0.0.1:3030` and follow the dashboard's connector instructions. [Cloudflare Tunnel setup](https://developers.cloudflare.com/tunnel/get-started/)

## Temporary tunnels

Reserve Cloudflare Quick Tunnels (`trycloudflare.com`), anonymous Serveo tunnels, and free localhost.run tunnels for throwaway smoke tests. Quick Tunnel URLs expire when the process stops, anonymous Serveo URLs can expire or change when reconnecting, and free localhost.run domains rotate and share bandwidth. Throttling and DNS failures such as NXDOMAIN can interrupt a running test. A saved Grok Bot MCP connector points to the old URL after a hostname changes. [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), [Serveo anonymous tunnels](https://serveo.net/articles/serveo-alternatives/), [localhost.run free tier](https://localhost.run/docs/free-tier)

For a one-off Cloudflare Quick Tunnel, run `cloudflared tunnel --url http://localhost:3030` on the host or `docker compose --profile quick-tunnel up -d --build` with Compose. For Compose, read the URL with `docker compose logs -f cloudflared-quick` and stop the stack with `docker compose --profile quick-tunnel down`.

## Verify the public connector

Set the connector to **Streamable HTTP** and use the tunnel's HTTPS URL with `/mcp`. Send the bridge's separate `MCP_BEARER_TOKEN` in the `Authorization` header, either raw or prefixed with `Bearer `. Use the doctor command to check that public `/healthz` returns 200 and that an unauthenticated request to public `/mcp` returns 401:

```sh
node dist/main/cli.js doctor --public-url https://bridge.example.invalid
```

Replace the placeholder with your tunnel's HTTPS origin. Setting `PUBLIC_BASE_URL` in `.env` also enables these checks.
