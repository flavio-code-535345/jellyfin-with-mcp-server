// Full access to the Jellyfin REST API: search and read the server's own OpenAPI
// document, then call any endpoint. Writes to known configuration endpoints are
// snapshotted first, so they can be undone like the purpose-built tools.

import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import type { JellyfinResponse } from '../jellyfin-client.ts';
import { readTarget, targetForRequest, describeTarget } from '../targets.ts';
import { restoreMasked } from '../unmask.ts';
import { applySelect, formatBytes } from '../util.ts';
import { defineTool, maxCharsInput, queryInput, rawResult, selectInput, type Tool } from './common.ts';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/** Rejects paths that could leave the Jellyfin API (other hosts, traversal). */
export function checkApiPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed.startsWith('/')) throw new Error('path must start with "/", for example /System/Info');
  if (trimmed.startsWith('//') || trimmed.includes('://') || trimmed.includes('\\') || trimmed.includes('#')) {
    throw new Error('path must be a plain API path such as /Items/{id}, without a host, backslashes or #');
  }
  const pathOnly = trimmed.split('?')[0] ?? '';
  for (const segment of pathOnly.split('/')) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error(`path has invalid percent-encoding: ${segment}`);
    }
    if (decoded === '.' || decoded === '..') throw new Error('path must not contain "." or ".." segments');
  }
  return trimmed;
}

function shapeResponse(response: JellyfinResponse, select: string | string[] | undefined): unknown {
  if (response.bytes) {
    return {
      status: response.status,
      contentType: response.contentType,
      size: formatBytes(response.bytes.byteLength),
      note: 'Binary response; not shown.',
    };
  }
  if (response.data === undefined) return { status: response.status, ok: true, note: 'No content' };
  return applySelect(response.data, select);
}

function imageResult(response: JellyfinResponse): ReturnType<typeof rawResult> | undefined {
  const mimeType = response.contentType.split(';')[0]?.trim() ?? '';
  if (!response.bytes || !/^image\/(png|jpeg|jpg|gif|webp)$/i.test(mimeType)) return undefined;
  if (response.bytes.byteLength > MAX_IMAGE_BYTES) return undefined;
  return rawResult({
    content: [
      { type: 'text', text: `${mimeType}, ${formatBytes(response.bytes.byteLength)}` },
      { type: 'image', data: Buffer.from(response.bytes).toString('base64'), mimeType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType },
    ],
  });
}

export const apiTools: Tool[] = [
  defineTool({
    name: 'api_search',
    title: 'Search the Jellyfin API',
    description:
      "Searches the server's own OpenAPI document (every endpoint, including ones added by plugins) by words or a path prefix. " +
      'Examples: "subtitle download", "display preferences", "/Plugins". With no query, lists the API tags. ' +
      'Follow up with api_describe for parameters and body, then api_get or api_request to call it.',
    readOnly: true,
    input: {
      query: z.string().optional().default('').describe('Words to look for, or a path prefix starting with "/"'),
      tag: z.string().optional().describe('Only endpoints with this tag, e.g. "Library", "Plugin" (api_search with no query lists them)'),
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
      limit: z.number().int().min(1).max(100).optional().default(20),
      includeDeprecated: z.boolean().optional().default(false),
    },
    async run(args, ctx) {
      const index = await ctx.openApi();
      if (!args.query.trim() && !args.tag && !args.method) {
        return { apiVersion: index.version, operations: index.operations.length, tags: index.tags() };
      }
      const hits = index.search(args.query, {
        ...(args.tag ? { tag: args.tag } : {}),
        ...(args.method ? { method: args.method } : {}),
        limit: args.limit,
        includeDeprecated: args.includeDeprecated,
      });
      return {
        apiVersion: index.version,
        results: hits.map(({ score: _score, policies, ...hit }) => ({ ...hit, auth: policies.length ? policies.join(',') : 'anonymous' })),
        ...(hits.length === 0 ? { hint: 'No match. Try fewer or different words, a tag (api_search with no query lists them) or a path prefix like "/Items".' } : {}),
      };
    },
  }),

  defineTool({
    name: 'api_describe',
    title: 'Describe an API endpoint or schema',
    description:
      'Shows one endpoint (parameters, request body schema, responses) by operationId (from api_search) or by method + path, ' +
      'or one schema by name (e.g. "ServerConfiguration", "LibraryOptions", "UserPolicy"). ' +
      'Schemas render compactly: "Name*" is required, "→Type" is a nested schema you can describe in turn, "?" means nullable.',
    readOnly: true,
    input: {
      operationId: z.string().optional().describe('e.g. "GetItems"'),
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
      path: z.string().optional().describe('e.g. "/Items/{itemId}" or a concrete path like "/Items/5f0c…"'),
      schema: z.string().optional().describe('Schema name, e.g. "EncodingOptions"'),
      depth: z.number().int().min(0).max(5).optional().default(2).describe('How many levels of nested schemas to expand'),
      maxChars: maxCharsInput,
    },
    async run(args, ctx) {
      const index = await ctx.openApi();
      if (args.schema) {
        const described = index.describeSchema(args.schema, args.depth);
        if (described !== undefined) return { schema: args.schema, definition: described };
        const needle = args.schema.toLowerCase();
        const similar = index.schemaNames().filter((name) => name.toLowerCase().includes(needle)).slice(0, 30);
        throw new Error(`No schema named "${args.schema}".${similar.length ? ` Similar: ${similar.join(', ')}` : ''}`);
      }
      if (!args.operationId && !args.path) throw new Error('Give operationId, or path (with method), or schema');
      const op = index.find({
        ...(args.operationId ? { operationId: args.operationId } : {}),
        ...(args.method ? { method: args.method } : {}),
        ...(args.path ? { path: args.path } : {}),
      });
      if (!op) {
        const suggestions = index.search(args.operationId ?? args.path ?? '', { limit: 8 }).map((hit) => `${hit.method} ${hit.path} (${hit.operationId})`);
        throw new Error(`No such endpoint.${suggestions.length ? ` Closest: ${suggestions.join('; ')}` : ''}`);
      }
      return index.describeOperation(op, args.depth);
    },
  }),

  defineTool({
    name: 'api_get',
    title: 'GET any Jellyfin endpoint',
    description:
      'Calls GET on any Jellyfin API path with the MCP server\'s admin API key, e.g. "/System/Info", "/Items" with ' +
      '{"recursive": true, "includeItemTypes": "Movie"}, or "/Items/{id}/Images/Primary" (images are returned as images). ' +
      'User-scoped endpoints need a userId query parameter: server_status shows the admin user id. ' +
      'Use select to keep large results small.',
    readOnly: true,
    input: {
      path: z.string().describe('API path starting with "/"'),
      query: queryInput,
      select: selectInput,
      maxChars: maxCharsInput,
    },
    async run(args, ctx) {
      const path = checkApiPath(args.path);
      const response = await ctx.request('GET', path, { query: args.query });
      return imageResult(response) ?? shapeResponse(response, args.select);
    },
  }),

  defineTool({
    name: 'api_request',
    title: 'Call any Jellyfin endpoint',
    description:
      'Sends any request (POST, DELETE, …) to the Jellyfin API with the admin API key: the escape hatch for everything the ' +
      'other tools do not cover. Look the endpoint up with api_search/api_describe first. Bodies are JSON; for image ' +
      'uploads pass the base64 data as rawBody with contentType "image/png" or "image/jpeg". Writes to configuration ' +
      'endpoints (server/named/plugin configuration, library options, item metadata, user policy, task triggers, ' +
      'repositories, library deletion) save a snapshot first, so restore_change_snapshot can undo them. ' +
      'Prefer update_config, update_item and the other purpose-built tools when they fit: they merge and verify.',
    destructive: true,
    input: {
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']),
      path: z.string().describe('API path starting with "/"'),
      query: queryInput,
      body: z.unknown().optional().describe('JSON request body'),
      rawBody: z.string().optional().describe('Raw text body instead of JSON, e.g. base64 image data'),
      contentType: z.string().optional().describe('Content-Type for rawBody (default application/octet-stream) or body (default application/json)'),
      snapshot: z.boolean().optional().default(true).describe('Save a snapshot before writing to a known configuration endpoint'),
      select: selectInput,
      maxChars: maxCharsInput,
    },
    async run(args, ctx: JellyfinContext) {
      const path = checkApiPath(args.path);
      let snapshotId: string | undefined;
      let snapshotOf: string | undefined;
      let { body, rawBody } = args;
      if (args.method !== 'GET' && args.method !== 'HEAD') {
        // Masked secrets copied from tool output must not reach the server: bodies get the
        // real values back from the configuration they overwrite, anything else is refused.
        restoreMasked([path, args.query], undefined);
        const target = targetForRequest(args.method, path, args.query ?? {}, body);
        let current: unknown;
        if (target && args.snapshot) {
          current = await readTarget(ctx, target);
          const record = await ctx.snapshots.save(`api_request ${args.method} ${path}`, target, current);
          snapshotId = record.id;
          snapshotOf = describeTarget(target);
        } else if (target) {
          current = await readTarget(ctx, target).catch(() => undefined);
        }
        body = restoreMasked(body, current);
        rawBody = restoreMasked(rawBody, current) as string | undefined;
      }
      const response = await ctx.request(args.method, path, {
        query: args.query,
        ...(body !== undefined ? { body } : {}),
        ...(rawBody !== undefined ? { rawBody } : {}),
        ...(args.contentType ? { contentType: args.contentType } : {}),
      });
      const image = imageResult(response);
      if (image) return image;
      const data = shapeResponse(response, args.select);
      if (!snapshotId) return { status: response.status, data };
      return { status: response.status, data, snapshotId, note: `Saved the previous ${snapshotOf} as snapshot ${snapshotId}.` };
    },
  }),
];
