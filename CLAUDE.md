# Jellyfin with MCP access

This repository deploys Jellyfin 12.4 together with an MCP server (`mcp-server/`) that gives you administrator access to the running instance. Work here is of two kinds: configuring the Jellyfin instance through the `jellyfin` MCP tools, and changing this repository's code.

## Configuring the Jellyfin instance

- Make changes with the `jellyfin` MCP tools (`mcp__jellyfin__*`), not through the web UI or curl. Begin with `server_status`.
- If the tools are missing or can't connect, the user has to connect Claude Code to the stack. On Windows, run `scripts/connect-claude.ps1 -Url <host>`. Elsewhere, set `JELLYFIN_MCP_URL` and `JELLYFIN_MCP_TOKEN`. Then restart Claude Code; `/mcp` shows the connection.
- When a change is big or unclear, preview it first with `dryRun: true`. Every change reports a snapshot id. Mention the id to the user, and use `restore_change_snapshot` to undo the change.
- Some tools delete or replace things: `delete_library`, `delete_user`, `manage_plugin` (uninstall), `manage_api_key` (revoke) and `restore_server_backup`. Call them without `confirm` first; they then only describe what would happen. Show that description to the user and ask before calling again with `confirm: true`. Treat `api_request` the same way.
- Before risky or bulk changes (mass metadata edits, removing plugins, upgrading Jellyfin), make a backup with `create_server_backup`.
- Ask before `restart_server`, because it interrupts playback for everyone.
- For anything without a purpose-built tool, use `api_search`, then `api_describe`, then `api_get` or `api_request`.
- Media is mounted read-only at `/media`. Jellyfin can't change or delete media files, so don't offer to.
- The web client theme lives in `branding/custom.css`. Edit that file, then apply it with `set_branding` (cssMode `"replace"`), so the repository and the server stay in sync. Users see the change after reloading the page.
- Never print the MCP token, API keys or passwords. Tool output masks them; keep it that way.

## Changing the code

- Portainer deploys `docker-compose.yml` from `main` as a Git stack. Keep it working with only the variables in `stack.env.example`. Document every new variable in `stack.env.example` and in the README's configuration table.
- Node 24+ runs `mcp-server/` directly with type stripping. That rules out enums, namespaces and constructor parameter properties, and local imports need the `.ts` extension. `npm run build` (tsc) is only used for the Docker image.
- Layout of `mcp-server/src`:
  - `index.ts`: entry point.
  - `config.ts`: environment variables.
  - `http.ts`: the stateless `/mcp` endpoint, bearer auth and `/healthz`.
  - `context.ts`: Jellyfin connection, retries, OpenAPI cache.
  - `setup.ts`: credentials and the first-run setup wizard.
  - `jellyfin-client.ts`: HTTP client and errors.
  - `targets.ts`: configuration objects that can be read, patched, snapshotted and restored.
  - `url-secrets.ts` and `unmask.ts`: masking credentials inside addresses, and putting the real value back before a masked one is written. Mask text before cutting it short, and use made-up secrets in tests.
  - `snapshots.ts` and `state-store.ts`: the state volume.
  - `openapi.ts`: `api_search` and `api_describe`.
  - `tools/*.ts`: tools by area; shared helpers are in `tools/common.ts`.
  - `prompts.ts`: MCP prompts.
  - `server.ts`: the tool list and the instructions clients show the model.
- Adding or changing a tool:
  - Define it with `defineTool` and set `readOnly`, `destructive` and `idempotent` honestly.
  - Configuration writes go through `patchTarget` in `targets.ts`. That gives them `dryRun`, a diff and a snapshot.
  - Anything that deletes or replaces data takes `confirmInput`. Without confirmation it only describes what it would do.
  - Descriptions may only name tools and prompts that exist. `test/unit/server.test.ts` checks every snake_case word.
  - Add unit tests. Teach the fake Jellyfin (`test/fake/handlers.ts`) any new endpoint, and extend `test/e2e/e2e.ts` when the tool changes the server.
- Before committing, run `npm run typecheck`, `npm test` and `npm run e2e` in `mcp-server/`. CI also runs the end-to-end test against the real Jellyfin image.
- Never commit secrets: `stack.env`, `.env` or tokens.
