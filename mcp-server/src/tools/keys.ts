// API keys (Dashboard -> API Keys): list, create and revoke.

import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import type { AuthenticationInfo, QueryResult } from '../jellyfin-types.ts';
import { NotFoundError } from '../lookup.ts';
import { compact, maskSecret } from '../util.ts';
import { confirmInput, defineTool, type Tool } from './common.ts';

async function listKeys(ctx: JellyfinContext): Promise<AuthenticationInfo[]> {
  const result = await ctx.get<QueryResult<AuthenticationInfo>>('/Auth/Keys');
  return (result.Items ?? []).filter((key) => typeof key.AccessToken === 'string' && !key.DateRevoked);
}

function keySummary(key: AuthenticationInfo, mcpToken: string | undefined): Record<string, unknown> {
  return compact({
    app: key.AppName,
    key: maskSecret(key.AccessToken ?? ''),
    created: key.DateCreated,
    lastUsed: key.DateLastActivity,
    usedByMcp: mcpToken !== undefined && key.AccessToken === mcpToken ? true : undefined,
  });
}

/** Finds a key by its full value, its masked form ("abcd…wxyz") or a unique app name. */
export function resolveKey(keys: AuthenticationInfo[], key: string | undefined, appName: string | undefined): AuthenticationInfo {
  if (key) {
    const value = key.trim().replace(/\.{3}/g, '…');
    const exact = keys.find((candidate) => candidate.AccessToken === value);
    if (exact) return exact;
    const masked = value.includes('…') ? keys.filter((candidate) => maskSecret(candidate.AccessToken ?? '') === value) : [];
    if (masked.length === 1 && masked[0]) return masked[0];
    if (masked.length > 1) throw new Error(`${masked.length} keys match ${value}; pass the full key or appName instead.`);
    throw new NotFoundError('No API key matches that value; list_api_keys shows the keys (masked).');
  }
  if (appName) {
    const name = appName.trim().toLowerCase();
    const matches = keys.filter((candidate) => candidate.AppName?.trim().toLowerCase() === name);
    if (matches.length === 1 && matches[0]) return matches[0];
    if (matches.length > 1) throw new Error(`${matches.length} keys belong to "${appName}"; pass key (the masked value from list_api_keys) to pick one.`);
    throw new NotFoundError(`No API key for an app named "${appName}"; list_api_keys shows them.`);
  }
  throw new Error('Pass key (full or masked as list_api_keys shows it) or appName.');
}

export const keyTools: Tool[] = [
  defineTool({
    name: 'list_api_keys',
    title: 'List API keys',
    description: 'Lists the API keys (masked) with their app name, creation date, last use, and which one the MCP server uses.',
    readOnly: true,
    input: {},
    async run(_args, ctx) {
      const keys = await listKeys(ctx);
      const mcpToken = ctx.client.currentToken();
      return { count: keys.length, keys: keys.map((key) => keySummary(key, mcpToken)) };
    },
  }),

  defineTool({
    name: 'manage_api_key',
    title: 'Create or revoke an API key',
    description:
      'create: makes a new API key for an app or script and returns it once (keep it secret). revoke: deletes a key, ' +
      'by its masked value or app name; needs confirm: true. The key the MCP server itself uses cannot be revoked here.',
    destructive: true,
    input: {
      action: z.enum(['create', 'revoke']),
      appName: z.string().min(1).max(100).optional().describe('create: name shown in Dashboard -> API Keys. revoke: pick the key by app name'),
      key: z.string().optional().describe('revoke: the full key or its masked form from list_api_keys ("abcd…wxyz")'),
      confirm: confirmInput,
    },
    async run(args, ctx) {
      const keys = await listKeys(ctx);
      const mcpToken = ctx.client.currentToken();

      if (args.action === 'create') {
        const appName = args.appName?.trim();
        if (!appName) throw new Error('create needs appName, e.g. "Home Assistant"');
        const before = new Set(keys.map((key) => key.AccessToken));
        await ctx.post('/Auth/Keys', undefined, { query: { app: appName } });
        const created = (await listKeys(ctx)).filter((key) => !before.has(key.AccessToken) && key.AppName === appName).at(-1);
        if (!created?.AccessToken) throw new Error('Jellyfin created the key but it is not in the key list; list_api_keys shows it.');
        return {
          created: appName,
          apiKey: created.AccessToken,
          note: 'This is the only time the full key is shown here. Clients send it as: Authorization: MediaBrowser Token="<key>".',
        };
      }

      const key = resolveKey(keys, args.key, args.appName);
      if (mcpToken !== undefined && key.AccessToken === mcpToken) {
        throw new Error('That is the key the MCP server uses. Revoking it would disconnect the MCP server; revoke it in the dashboard if you really mean to.');
      }
      if (!args.confirm) {
        return { wouldRevoke: keySummary(key, mcpToken), note: 'Apps using this key stop working. Call again with confirm: true.' };
      }
      await ctx.del(`/Auth/Keys/${encodeURIComponent(key.AccessToken ?? '')}`);
      return { revoked: keySummary(key, mcpToken) };
    },
  }),
];
