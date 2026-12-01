// Builds the MCP server: every tool, the prompts, and the instructions clients show the model.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { JellyfinContext } from './context.ts';
import { registerPrompts } from './prompts.ts';
import { apiTools } from './tools/api.ts';
import { backupTools } from './tools/backups.ts';
import { registerTools, type Tool } from './tools/common.ts';
import { configurationTools } from './tools/configuration.ts';
import { itemTools } from './tools/items.ts';
import { keyTools } from './tools/keys.ts';
import { libraryTools } from './tools/libraries.ts';
import { pluginTools } from './tools/plugins.ts';
import { serverTools } from './tools/server.ts';
import { snapshotTools } from './tools/snapshots.ts';
import { systemTools } from './tools/system.ts';
import { userTools } from './tools/users.ts';

export const ALL_TOOLS: Tool[] = [
  ...serverTools,
  ...configurationTools,
  ...libraryTools,
  ...itemTools,
  ...userTools,
  ...pluginTools,
  ...systemTools,
  ...keyTools,
  ...backupTools,
  ...snapshotTools,
  ...apiTools,
];

export const INSTRUCTIONS = `Jellyfin MCP: configure and operate a Jellyfin media server through its API, as an administrator.

- Start with server_status: server, connection, libraries, plugins, tasks, disk space and a list of problems with fixes.
- Purpose-built tools cover server settings (get_config, update_config, set_branding), libraries, items (search, edit metadata, refresh, identify), users, plugins, scheduled tasks, logs, the activity log, sessions, API keys and server backups. For anything else: api_search finds the endpoint in this server's OpenAPI document, api_describe shows its parameters and body, api_get reads, api_request writes.
- Settings use Jellyfin's PascalCase names. Patches merge objects key by key; arrays and other values replace. Send only the keys that change.
- Secrets are masked in output ("abcd…wxyz" or "****"), also inside addresses such as addon manifest or stream URLs. In a change, leave such a value out or send it back as shown: the real one is kept as long as everything outside the masked parts is unchanged. Any other masked value is refused, so ask the user for the complete value.
- Every configuration change saves the previous state as a snapshot and reports its id; restore_change_snapshot undoes it, list_change_snapshots lists them. dryRun: true previews the diff. Before big or risky changes (bulk edits, plugin removals, restores) make a full backup with create_server_backup.
- Tools that delete or replace things (delete_library, delete_user, manage_plugin uninstall, manage_api_key revoke, restore_server_backup) need confirm: true. Without it they only describe what would happen: show that to the user and ask before confirming.
- Media is mounted read-only at /media in the default setup (browse_server_paths shows it), so media files cannot be deleted through Jellyfin.
- Installing, updating, enabling, disabling or removing plugins, and some network settings, take effect after restart_server.
- set_branding changes the web client's custom CSS, login disclaimer and splash screen; people see it after reloading the page.`;

export function createMcpServer(ctx: JellyfinContext): McpServer {
  const server = new McpServer(
    { name: 'jellyfin-mcp', title: 'Jellyfin MCP', version: ctx.config.version },
    { instructions: INSTRUCTIONS },
  );
  registerTools(server, ctx, ALL_TOOLS);
  registerPrompts(server);
  return server;
}
