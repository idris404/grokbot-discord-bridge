# Deployment options

**Railway and Fly.io are paid, usage-based options for this always-on deployment.** Plan for compute and persistent storage charges. Provider credits can offset usage, but neither option guarantees a free always-on bridge. The free setup runs the [local CLI](../AGENT-SETUP.md) on your own machine and uses [ngrok's free static dev domain or Tailscale Funnel](TUNNELS.md) for HTTPS. The host needs to stay online. [Railway pricing](https://docs.railway.com/pricing/plans), [Fly.io resource pricing](https://docs.fly.io/about/pricing)

> **Avoid Render Free.** A free Render web service sleeps after 15 minutes without inbound HTTP or WebSocket traffic. If it sleeps, the bridge process loses its Discord Gateway WebSocket. Incoming Discord messages cannot reach the sleeping bridge or wake it through that Gateway connection. [Render Free service behavior](https://render.com/docs/free)

## Runtime settings

Create and install the Discord app in a test server, enable Message Content Intent, and obtain the Grok Bot routine webhook URL and Bearer credential. The [setup guide](../AGENT-SETUP.md) covers the wizard, the routine prompt, and the connector fields.

| Variable | Value |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Discord app's Bot token. |
| `DISCORD_GUILD_ID` and `DISCORD_CHANNEL_ID` | The test server and channel selected in the wizard. Set both for a guild test. `DISCORD_DM_USER_ID` is optional for DMs. |
| `ROUTINE_WEBHOOK_URL` | The routine's incoming HTTPS POST URL. |
| `ROUTINE_WEBHOOK_SECRET` | Bearer credential sent to the routine webhook. |
| `MCP_BEARER_TOKEN` | A separate random credential of at least 32 characters. A locally generated 64-character hex token is suitable. |
| `MCP_HOST` and `MCP_PORT` | `0.0.0.0` and `3030` in the container. |
| `SQLITE_PATH` | `/data/bridge.sqlite`. Mount persistent storage at `/data`. |

For zero-JSON mode, leave `BOTS_CONFIG_PATH` unset and omit `bots.config.json`. Store credentials as runtime secrets or protected local environment values. The cloud templates run one service instance because the bridge uses local SQLite state and each replica would maintain a Discord Gateway connection.

## GHCR releases

1. After the publishing workflow is present in the release commit, verify that commit and push a new version tag. Replace the illustrative version with your intended release.

   ```sh
   git tag -a v1.2.3 -m 'Release v1.2.3'
   git push origin refs/tags/v1.2.3
   ```

2. Check **Actions → Publish GHCR image**. A stable SemVer tag publishes `v1.2.3`, `1.2.3`, `sha-<full-commit-sha>`, and `latest` for `linux/amd64` and `linux/arm64`. A SemVer prerelease keeps its prerelease and SHA tags without updating `latest`. Once the workflow is on the default branch, **Run workflow** can publish a selected ref. A manual branch run publishes only the SHA tag.
3. Find the image under your GitHub Packages and use the lowercase owner in its path. Keep a private package private and grant access only to the intended consumers. The workflow publishes with its repository `GITHUB_TOKEN`. An authorized external pull of a private image needs registry authentication, such as a classic GitHub PAT scoped to `read:packages`. Supply the credential with `docker login ghcr.io --password-stdin`. [GitHub Container registry permissions](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
4. Use a release or SHA tag for deployment. On a Docker host, populate a private `.env.deploy` file with the runtime settings above and run:

   ```sh
   docker run --detach --name grokbot-bridge --restart unless-stopped \
     --env-file .env.deploy --mount type=volume,source=bridge-data,target=/data \
     --publish 127.0.0.1:3030:3030 \
     ghcr.io/<owner>/grokbot-discord-bridge:v1.2.3
   ```

   Replace `<owner>` and the release tag before running the command. Use the [stable tunnel guide](TUNNELS.md) to expose the loopback port if the host has no public HTTPS ingress.

## Railway — paid, usage-based

1. In a Railway project with always-on compute enabled, add a service from this GitHub repository and select the intended release branch. Use the root [`railway.json`](../railway.json) for the Dockerfile build, the `/healthz` deploy check, one replica, and **On Failure** restarts. Keep **Serverless** disabled.
2. Attach a persistent volume to the bridge service at `/data`. Set `SQLITE_PATH=/data/bridge.sqlite` and `RAILWAY_RUN_UID=0` in service variables. Railway mounts volumes as root, and the image normally runs as the non-root `node` user. The UID setting is Railway-specific. [Railway volume permissions](https://docs.railway.com/volumes#permissions)
3. Add the zero-JSON runtime settings in **Variables**. Set both `PORT=3030` for Railway's health check and `MCP_PORT=3030` for the bridge listener, plus `MCP_HOST=0.0.0.0`. Keep **Build** free of runtime secrets. [Railway health check port](https://docs.railway.com/deployments/healthchecks)
4. Under **Networking**, generate a public domain and select target port 3030. Deploy after the volume and variables are set. Use `https://<app>.up.railway.app/mcp` with the actual domain Railway assigned to the service. [Railway public networking](https://docs.railway.com/networking/public-networking)

### Deploy on Railway template and button (paid, usage-based option)

No **Deploy on Railway** button or published Railway template is available yet. Deploy
from this GitHub repository by following the manual Railway steps above, or configure a
template from the specification below. If the GHCR image is not public, build the image
from source with the root `Dockerfile`. Always-on compute and the persistent volume
incur usage charges.

Configure the template in Railway's editor using the following specification.
The GitHub service uses the checked-in [railway.json](../railway.json). [Railway template creation](https://docs.railway.com/templates/create)

| Template setting | Value |
| --- | --- |
| Source | GitHub repository at the public release branch |
| Build and runtime | Root `Dockerfile`, one replica, On Failure restarts, Serverless disabled |
| Health check | `/healthz` with a 120-second startup timeout |
| Public networking | Generate a public HTTPS domain with target port `3030` |
| Required persistent volume | Mount at `/data` with `SQLITE_PATH=/data/bridge.sqlite` and `RAILWAY_RUN_UID=0` |
| Listener and proxy | `MCP_HOST=0.0.0.0`, `MCP_PORT=3030`, and `PORT=3030` |
| Generated connector secret | Set `MCP_BEARER_TOKEN` to `${{secret(64, "abcdef0123456789")}}` so each deployment gets a fresh 64-character hexadecimal token |
| Discord channel policy | Default `DISCORD_CHANNEL_ID=*` to all channels in the selected guild. Deployer can supply one channel ID to narrow access. |
| Required deployer inputs | `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, `ROUTINE_WEBHOOK_URL`, `ROUTINE_WEBHOOK_SECRET` |
| Optional deployer input | `DISCORD_DM_USER_ID` |

If a Railway template is published later, add its generated **Deploy on Railway**
button and verified template URL here. Keep the paid hosting label visible.

## Fly.io — paid, usage-based

1. From the checkout, replace the placeholder app name in [`fly.toml`](../fly.toml) with a globally unique name that you choose. Set `primary_region` to the Fly region you will use for the Machine and volume. Sign in with an existing Fly account.
2. Create the app and one persistent volume. Replace both placeholders in the first two lines before running the commands.

   ```sh
   fly_app='<your-unique-app-name>'
   fly_region='<your-region>'
   fly apps create "$fly_app"
   fly volumes create bridge_data --app "$fly_app" --region "$fly_region" --size 1
   ```

3. In a private `.env.fly` file, enter `DISCORD_BOT_TOKEN`, both Discord IDs, the routine URL and credential, and a generated `MCP_BEARER_TOKEN` as key-value pairs. Import through stdin and deploy the checked-in configuration. The port, bind address, and SQLite path are already in `fly.toml`.

   ```sh
   fly secrets import --stage --app "$fly_app" < .env.fly
   fly deploy --config fly.toml --ha=false
   fly status --app "$fly_app"
   fly checks list --app "$fly_app"
   ```

4. Verify one Machine is running with the `bridge_data` volume mounted at `/data`. The app forces HTTPS at the proxy and serves HTTP on internal port 3030. Use `https://<app>.fly.dev/mcp` with the actual Fly hostname.

Keep `auto_stop_machines = "off"` so a quiet public endpoint does not stop the Discord Gateway connection. The template includes `min_machines_running = 1` and enables autostart. With autostop off, Fly doesn't use the minimum to change the Machine count. The first deploy uses `--ha=false` to provision a single Machine. [Fly configuration](https://docs.fly.io/reference/configuration), [Fly autostop behavior](https://docs.fly.io/launch/autostop-autostart), [Fly secret import](https://docs.fly.io/flyctl/cmd/fly_secrets_import)

## Verify the deployment

Run `node dist/main/cli.js doctor --public-url 'https://<your-public-domain>'` (with the deployment's `MCP_BEARER_TOKEN` and configuration in `.env` or the container environment). `doctor` confirms HTTP 200 on `/healthz`, HTTP 401 on unauthenticated `GET /mcp`, and a passing authenticated `POST /mcp` JSON-RPC `initialize` handshake using `MCP_BEARER_TOKEN` without ever printing the bearer secret. Configure the Grok Bot connector for **Streamable HTTP** at that domain's `/mcp` path and enter the private bridge token in `Authorization`, either raw or prefixed with `Bearer `. Confirm the connector lists the MCP tools, then send a test mention in the allowlisted Discord channel and verify the reply. [Preflight and first mention](../AGENT-SETUP.md#step-6--run-doctor-then-try-the-first-live-mention)
