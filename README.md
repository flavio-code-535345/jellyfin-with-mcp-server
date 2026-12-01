# Jellyfin with MCP access

[Jellyfin](https://jellyfin.org) 12.4 bundled with an MCP server, so Claude Code (or any other MCP client) can set up and run the server for you: libraries, users, plugins, scheduled tasks, metadata, branding, and every other setting the Jellyfin API exposes. It deploys as a single Portainer stack.

```
Claude Code ──(HTTP, bearer token)──▶ jellyfin-mcp :8097 ──(Jellyfin API key)──▶ jellyfin :8096
```

- **`docker-compose.yml`**: Jellyfin 12.4 plus the MCP server, ready to use as a Portainer Git stack. Your media is mounted read-only.
- **`mcp-server/`**: the MCP server, written in TypeScript for Node 24+. It has 44 tools and 3 prompts. On a fresh install it runs Jellyfin's setup wizard and creates its own API key, so no manual steps are needed.
- **Undo built in**: every configuration change saves the previous state, and `restore_change_snapshot` puts it back. Tools that delete things wait for your explicit confirmation.
- **`.mcp.json`**: Claude Code finds the `jellyfin` server automatically when you start it in this folder.
- **CI**: unit tests, an end-to-end test against the real Jellyfin image, and amd64/arm64 images published to GHCR and Docker Hub.

## Deploy with Portainer

1. Generate a token for the MCP endpoint, for example with `openssl rand -hex 32`, or in PowerShell:

   ```powershell
   $b = [byte[]]::new(32); [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') })
   ```

2. In Portainer go to **Stacks → Add stack**, give the stack a name (for example `jellyfin`), choose **Repository** and fill in:

   | Field | Value |
   |---|---|
   | Repository URL | `https://github.com/flavio-code-535345/jellyfin-with-mcp-server` |
   | Repository reference | `refs/heads/main` |
   | Compose path | `docker-compose.yml` |

3. Under **Environment variables**, add at least these:

   | Variable | Value |
   |---|---|
   | `MCP_AUTH_TOKEN` | The token from step 1 |
   | `JELLYFIN_ADMIN_PASSWORD` | Password for the Jellyfin admin account, which is called `admin` unless you set `JELLYFIN_ADMIN_USER` |
   | `MEDIA_PATH` | Absolute host path of your media, for example `/srv/media`. Jellyfin sees it read-only at `/media`. |

   Alternatively, fill in a copy of [`stack.env.example`](stack.env.example), which documents every variable, and load it with **Load variables from .env file**.

4. Optional: turn on **GitOps updates** (polling) together with **Re-pull image**. Portainer then redeploys when this repository changes and pulls the newest MCP server image when it does.
5. Click **Deploy the stack**.

On first start, the MCP server waits for Jellyfin and then runs the setup wizard. It creates the admin account and applies the first-run settings: server name, UI language, and metadata language and country. Next it creates an API key named "Jellyfin MCP" and stores it in the `mcp-state` volume. Once that key exists you can remove `JELLYFIN_ADMIN_PASSWORD` from the stack if you like.

- Jellyfin: `http://<host>:8096`
- MCP endpoint: `http://<host>:8097/mcp`
- Health check: `http://<host>:8097/healthz` returns `{"status":"ok"}`. If you send the token with the request, the answer also shows whether the MCP server is connected to Jellyfin. The connect script below runs this check for you.

**Migrating an existing Jellyfin.** Stop the old container first. Point `JELLYFIN_CONFIG_PATH` and `JELLYFIN_CACHE_PATH` at its folders; this assumes the official `jellyfin/jellyfin` image layout. Set `JELLYFIN_UID`/`JELLYFIN_GID` to the user that owns those folders. For credentials, either give an existing administrator's name and password in `JELLYFIN_ADMIN_USER`/`JELLYFIN_ADMIN_PASSWORD` (the MCP server signs in once and creates its own API key), or set `JELLYFIN_API_KEY` to a key from **Dashboard → API Keys**.

**If the image can't be pulled.** The stack pulls `ghcr.io/flavio-code-535345/jellyfin-mcp:latest` by default. If Portainer can't pull it, make the package public on GitHub (profile → Packages → `jellyfin-mcp` → Package settings → Change visibility). You can also add GHCR credentials under Portainer's **Registries**, or set `MCP_IMAGE=docker.io/<dockerhub-user>/jellyfin-mcp:latest`.

**GPU transcoding, extra mounts.** A Git stack runs the compose file exactly as it is in the repository. To change it (for example, uncomment `/dev/dri`), fork this repository, edit `docker-compose.yml` and point Portainer at your fork.

## Run with Docker Compose

```sh
git clone https://github.com/flavio-code-535345/jellyfin-with-mcp-server.git
cd jellyfin-with-mcp-server
cp stack.env.example .env    # set MCP_AUTH_TOKEN, JELLYFIN_ADMIN_PASSWORD and MEDIA_PATH
docker compose up -d
```

To build the MCP server from source instead of pulling the image:

```sh
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```

## Connect Claude Code

[`.mcp.json`](.mcp.json) defines an MCP server called `jellyfin`. It reads its address from `JELLYFIN_MCP_URL` (default `http://localhost:8097/mcp`) and its token from `JELLYFIN_MCP_TOKEN`.

**Windows.** From the repository folder, run the connect script. It asks for the token without displaying it, checks that the MCP server accepts the token, and saves both variables for your Windows user:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\connect-claude.ps1 -Url nas.local
```

`-Url` accepts a host name (port 8097 is assumed), `http://host:8097`, or a full URL such as `https://mcp.example.com/mcp`.

**macOS and Linux.** Add these lines to your shell profile:

```sh
export JELLYFIN_MCP_URL=http://nas.local:8097/mcp
export JELLYFIN_MCP_TOKEN=<MCP_AUTH_TOKEN of the stack>
```

Then restart Claude Code (the desktop app, or the terminal you start `claude` from), open this folder and approve the `jellyfin` server when Claude Code asks. `/mcp` shows whether it's connected.

To use the server from any folder, add it to your user config instead. This stores the token in your Claude Code user settings:

```sh
claude mcp add --transport http --scope user jellyfin http://nas.local:8097/mcp --header "Authorization: Bearer <token>"
```

**Other MCP clients.** Any client that supports Streamable HTTP works: use `http://<host>:8097/mcp` with the header `Authorization: Bearer <MCP_AUTH_TOKEN>`. The endpoint is stateless and accepts POST only. For clients that can only start local (stdio) servers, such as Claude Desktop's config file, use a bridge like [`mcp-remote`](https://www.npmjs.com/package/mcp-remote):

```json
{
  "mcpServers": {
    "jellyfin": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://nas.local:8097/mcp", "--allow-http", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer <MCP_AUTH_TOKEN>" }
    }
  }
}
```

The server can also run over stdio itself: `node mcp-server/dist/index.js --stdio`, with `JELLYFIN_URL` and credentials set in its environment.

## What to ask

- "Check the server and fix whatever `server_status` flags."
- "Set up libraries for everything under /media."
- "Give the web client a dark blue look with rounded posters. Edit branding/custom.css and apply it."
- "Create a user `kids` who only sees the Kids library and can't play anything rated above PG."
- "Find a subtitles plugin in the catalog, install it and restart Jellyfin."
- "Run the library scan every night at 3:00."
- "Is anyone transcoding right now? Why?"
- "This movie was matched to the wrong film. It's the 1982 version."
- "Undo the last change."

In Claude Code, the MCP server's prompts appear as slash commands:

| Command | What it does |
|---|---|
| `/mcp__jellyfin__setup_libraries` | Looks through the media folders, proposes libraries, creates them after you OK the plan, scans them and checks for wrong matches |
| `/mcp__jellyfin__design_theme` | Designs custom CSS for the web client in the style you describe and applies it |
| `/mcp__jellyfin__health_check` | Goes through problems, errors, failed tasks, plugin updates and questionable settings, then proposes fixes |

## Tools

| Area | Tools |
|---|---|
| Server | `server_status` (start here: server info, connection, libraries, plugins, tasks, disk space, and problems with suggested fixes), `restart_server` |
| Settings | `get_config`, `update_config` (main settings, or a named configuration such as `encoding` or `network`), `set_branding` (custom CSS, login disclaimer, splash screen) |
| Libraries | `list_libraries`, `create_library`, `update_library`, `delete_library` ⚠, `scan_libraries`, `browse_server_paths` |
| Items | `search_items`, `get_item`, `update_item` (metadata editor), `refresh_item`, `identify_item` (fix a wrong match) |
| Users | `list_users`, `create_user`, `update_user` (password, admin rights, library access, parental control, any policy field), `delete_user` ⚠ |
| Plugins | `list_plugins`, `get_plugin_config`, `update_plugin_config`, `search_plugin_catalog`, `install_plugin`, `manage_plugin` ⚠ (enable, disable, uninstall), `manage_plugin_repositories` |
| Tasks and logs | `list_tasks`, `run_task`, `set_task_triggers` (schedules), `read_log`, `activity_log`, `list_sessions` (who's watching, and why it transcodes) |
| API keys | `list_api_keys`, `manage_api_key` ⚠ |
| Backups | `list_server_backups`, `create_server_backup`, `restore_server_backup` ⚠ |
| Undo | `list_change_snapshots`, `restore_change_snapshot` |
| Any endpoint | `api_search` and `api_describe` (search and read this server's own OpenAPI document, plugin endpoints included), `api_get`, `api_request` |

⚠ These tools delete or replace things. Unless called with `confirm: true`, they only describe what they would do. `api_request` can call any endpoint, so clients treat it as destructive too.

## Safety

- **The token gives admin access.** Anyone who has `MCP_AUTH_TOKEN` can administer Jellyfin. Keep it out of git (`stack.env` and `.env` are git-ignored) and out of chats.
- **Who can connect.** Requests without the correct bearer token are rejected. Keep port 8097 on your LAN or VPN (see `MCP_BIND_ADDRESS`). If it has to cross a network you don't trust, put a reverse proxy with TLS in front of it; never forward it to the internet as plain HTTP. Browsers are blocked unless their origin is listed in `MCP_ALLOWED_ORIGINS`.
- **Media is read-only.** The media folder is mounted `:ro`, so nothing done through Jellyfin can delete or change your files.
- **Configuration changes can be undone.** Before changing server settings, branding, a library, item metadata, a user, plugin settings or task schedules, the tools save the previous state as a snapshot and report its id. `restore_change_snapshot` puts it back, and `dryRun: true` shows the diff without writing anything.
- **Backups.** `create_server_backup` uses Jellyfin's own full backup (database, users, settings, watch history), and `restore_server_backup` restores one. Make a backup before big changes or Jellyfin upgrades.
- **Credentials.** The admin password is only used to create the MCP server's own API key, "Jellyfin MCP", which you can see and revoke under **Dashboard → API Keys**. Tokens in Jellyfin's responses are masked in tool output, and so are credentials inside addresses, in settings and logs alike: debrid and stream links, addon manifest URLs, `user:password@` and webhooks. The host and the rest of the address stay readable. Send a masked value back unchanged and the real one is kept; a masked value that doesn't clearly match a current one is refused, so it is never saved. Masking goes by the shape of a token or address, so it can't catch every secret: a setting that holds a plain password or API key by itself is shown as it is. `api_request` only accepts plain paths on the Jellyfin API: no other hosts, no `..`.

## Configuration

Set these as stack environment variables, or in `.env` when you use plain Docker. [`stack.env.example`](stack.env.example) describes each one.

| Variable | Default | Purpose |
|---|---|---|
| `MCP_AUTH_TOKEN` | required | Bearer token for the MCP endpoint, at least 16 characters |
| `JELLYFIN_ADMIN_PASSWORD` | | On a fresh install, the password of the admin account the MCP server creates. On an existing install, an administrator's password. |
| `JELLYFIN_ADMIN_USER` | `admin` | Name of that admin account |
| `JELLYFIN_API_KEY` | | Use this API key instead of signing in |
| `MEDIA_PATH` | named volume | Host folder with your media, mounted read-only at `/media` |
| `JELLYFIN_CONFIG_PATH`, `JELLYFIN_CACHE_PATH` | named volumes | Host folders for Jellyfin's configuration and cache |
| `JELLYFIN_UID`, `JELLYFIN_GID` | `0` | User and group that Jellyfin runs as |
| `TZ` | `Etc/UTC` | Time zone of both containers |
| `JELLYFIN_PORT`, `MCP_PORT` | `8096`, `8097` | Host ports |
| `MCP_BIND_ADDRESS` | `0.0.0.0` | Host address the MCP port listens on, for example `127.0.0.1` or a VPN address |
| `JELLYFIN_PUBLIC_URL` | | URL people use to reach Jellyfin; used for client discovery and for links in tool output |
| `JELLYFIN_SERVER_NAME`, `JELLYFIN_UI_CULTURE`, `JELLYFIN_METADATA_LANGUAGE`, `JELLYFIN_METADATA_COUNTRY` | none, `en-US`, `en`, `US` | Applied once, when the MCP server completes the setup wizard |
| `MCP_IMAGE` | `ghcr.io/flavio-code-535345/jellyfin-mcp:latest` | MCP server image, for example a version tag or the Docker Hub copy |
| `MCP_ALLOWED_ORIGINS` | | Browser origins allowed to call the endpoint, comma-separated |
| `MCP_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `JELLYFIN_CONTAINER_NAME`, `MCP_CONTAINER_NAME` | `jellyfin`, `jellyfin-mcp` | Container names |
| `MCP_MAX_OUTPUT_CHARS` | `40000` | Longest tool output before it is cut (1000 to 2000000) |
| `JELLYFIN_TIMEOUT_SECONDS` | `60` | Timeout for one request to Jellyfin |
| `MCP_READY_TIMEOUT_SECONDS` | `25` | How long a tool call waits for the connection to Jellyfin |
| `MCP_SNAPSHOT_LIMIT` | `200` | Number of change snapshots kept |
| `MCP_MAX_BODY_BYTES` | `8388608` | Largest accepted MCP request body |
| `MCP_API_KEY_NAME` | `Jellyfin MCP` | Name of the API key the MCP server creates |

If you run the image without this compose file, a few more variables apply: `JELLYFIN_URL`, `MCP_HOST`, `MCP_PORT` (the port inside the container), `MCP_STATE_DIR` and `MCP_ALLOW_UNAUTHENTICATED`. Without a token, only clients on the same machine can connect unless `MCP_ALLOW_UNAUTHENTICATED=true`. Any variable can also be read from a file: set `<NAME>_FILE` to its path, for use with Docker secrets.

## Development

```sh
cd mcp-server
npm ci
npm test            # unit tests
npm run typecheck
npm run e2e         # end-to-end test against the built-in fake Jellyfin
npm run dev         # run from source with --watch (set JELLYFIN_URL and credentials first)
```

Node 24 and newer runs the TypeScript sources directly (type stripping). `npm run build` compiles them to `dist/` for the Docker image. The fake Jellyfin in `test/fake/` checks the requests it receives against Jellyfin 12.4's OpenAPI schema. `npm run e2e` can also target a real stack (set `E2E_MCP_URL` and `E2E_MCP_TOKEN`), but only use a throwaway one: the test creates and deletes libraries, users and settings, and it needs the sample media that CI generates. [`CLAUDE.md`](CLAUDE.md) lists the conventions for adding tools.

## CI and images

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push and pull request:

1. Typecheck, unit tests, build and the fake-Jellyfin end-to-end test, on Node 24 and 26.
2. An end-to-end test against the real Jellyfin image. It starts this compose stack with the MCP server built from the commit and sample media generated with Jellyfin's own ffmpeg, then exercises every area of tools over MCP.
3. On `main` and on `v*` tags: builds linux/amd64 and linux/arm64 images and pushes them to `ghcr.io/flavio-code-535345/jellyfin-mcp` and `docker.io/<DOCKER_USERNAME>/jellyfin-mcp`.

| Push | Image tags |
|---|---|
| `main` | `latest`, `sha-<commit>` |
| tag `v1.2.3` | `1.2.3`, `1.2`, `sha-<commit>` |

Publishing to Docker Hub needs the repository secrets `DOCKER_USERNAME` and `DOCKER_PASSWORD` (a Docker Hub access token with read and write access). GHCR uses the workflow's built-in `GITHUB_TOKEN`.

## Updating

- **Jellyfin** is pinned to `jellyfin/jellyfin:12.4`. When a newer version is released, Dependabot opens a pull request and CI runs the end-to-end test against it. After merging, redeploy the stack, or let GitOps updates do it. Make a backup first (ask Claude to run `create_server_backup`), because Jellyfin can't be downgraded once its database has been migrated.
- **The MCP server** image is rebuilt on every push to `main`. Redeploy with **Re-pull image** to pick it up, or pin `MCP_IMAGE` to a `sha-…` or version tag.

## License

MIT, see [LICENSE](LICENSE). Jellyfin is a separate project licensed under GPL-2.0. This repository only uses its official Docker image.
