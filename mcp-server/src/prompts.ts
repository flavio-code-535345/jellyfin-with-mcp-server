// MCP prompts: ready-made starting points for common jobs (they show up as slash
// commands in Claude Code, e.g. /mcp__jellyfin__health_check).

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { GetPromptResult } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod';

function userMessage(text: string): GetPromptResult {
  return { messages: [{ role: 'user', content: { type: 'text', text } }] };
}

export function setupLibrariesPrompt(mediaRoot: string | undefined): string {
  const root = mediaRoot?.trim() || '/media';
  return [
    `Set up the Jellyfin libraries for the media under ${root}.`,
    '',
    '1. Call server_status to see the server, its settings and the libraries that already exist.',
    `2. Call browse_server_paths on ${root} and its subfolders to see how the media is organized (movies, shows, music, books, home videos, …).`,
    '3. Propose a plan: one library per kind of content with its folders and type (movies, tvshows, music, books, homevideos, musicvideos, mixed). Skip folders that already belong to a library. Show me the plan and wait for my OK.',
    '4. Create each library with create_library. Its defaults follow the server metadata language and country; mention any option you change and why.',
    '5. Start a scan with scan_libraries (wait: true), then check the result with search_items: counts per library, and items without a year, overview or provider ids (likely wrong or missing matches).',
    '6. List anything that looks misidentified and offer to fix it with identify_item.',
  ].join('\n');
}

export function designThemePrompt(style: string | undefined): string {
  return [
    `Design a custom look for the Jellyfin web client${style?.trim() ? `: ${style.trim()}` : ''}.`,
    '',
    '1. Read the current branding with get_config (key "branding"): CustomCss, LoginDisclaimer, SplashscreenEnabled.',
    '2. Write CSS for the Jellyfin web client. Keep it to colors, fonts, spacing, corner radius, backdrops and card styling, and use selectors the web client has had for a long time (.skinHeader, .backgroundContainer, .card, .cardBox, .cardImageContainer, .emby-button, .button-submit, .itemDetailPage, .detailPagePrimaryContainer, .layout-desktop, .layout-mobile). Keep text readable (contrast) and do not hide controls.',
    '3. Show me the CSS and a short description of the look, then apply it with set_branding (cssMode "replace"). It saves a snapshot, so restore_change_snapshot can undo it.',
    '4. Tell me to reload the web client with Ctrl+F5 to see it, and refine it based on my feedback.',
  ].join('\n');
}

export const HEALTH_CHECK_PROMPT = [
  'Check the health of this Jellyfin server and fix what is safe to fix.',
  '',
  '1. server_status: go through its problems list first.',
  '2. read_log with minLevel "error" and tail 80: group recurring errors and find their cause.',
  '3. list_tasks: tasks whose last run failed; activity_log with minSeverity "Warning" and sinceHours 72.',
  '4. list_plugins and search_plugin_catalog with installedOnly: true: malfunctioning plugins and available updates.',
  '5. get_config: settings that look wrong for this setup (metadata language, transcoding, hardware acceleration, remote access).',
  '6. Report the findings, most important first, each with a proposed fix. Ask me before restarting Jellyfin, deleting anything, installing or uninstalling plugins, or restoring backups; make a server backup (create_server_backup) before bigger changes.',
].join('\n');

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'setup_libraries',
    {
      title: 'Set up libraries',
      description: 'Look at the mounted media folders, propose libraries, create them and check the scan.',
      argsSchema: { mediaRoot: z.string().optional().describe('Folder that holds the media (default /media)') },
    },
    ({ mediaRoot }) => userMessage(setupLibrariesPrompt(mediaRoot)),
  );
  server.registerPrompt(
    'design_theme',
    {
      title: 'Design a theme',
      description: 'Design custom CSS for the Jellyfin web client and apply it.',
      argsSchema: { style: z.string().optional().describe('The look you want, e.g. "dark blue, rounded cards, large posters"') },
    },
    ({ style }) => userMessage(designThemePrompt(style)),
  );
  server.registerPrompt(
    'health_check',
    {
      title: 'Health check',
      description: 'Check logs, tasks, plugins and settings, and propose fixes.',
    },
    () => userMessage(HEALTH_CHECK_PROMPT),
  );
}
