// Tool plumbing: definitions, registration, result formatting, error hints and the
// waiting helpers (restarts, scheduled tasks) several tools share.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import { GENERIC_ERROR_BODY, JellyfinHttpError, JellyfinUnreachableError } from '../jellyfin-client.ts';
import { findRequestError, newestServerLog } from '../jellyfin-log.ts';
import type { LogFile, TaskInfo, TaskResult } from '../jellyfin-types.ts';
import { errorMessage, log } from '../log.ts';
import { compact, isPlainObject, maskSecret, redactSecrets, sleep, toJsonText, truncateText } from '../util.ts';

export interface ToolExtra {
  signal: AbortSignal;
}

export interface ToolDefinition<Shape extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: Shape;
  /** Only reads from Jellyfin. */
  readOnly?: boolean;
  /** May delete or overwrite data in a way a snapshot cannot undo. */
  destructive?: boolean;
  /** Calling twice with the same arguments has no extra effect. */
  idempotent?: boolean;
  run(args: z.output<z.ZodObject<Shape>>, ctx: JellyfinContext, extra: ToolExtra): Promise<unknown>;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  input: z.ZodRawShape;
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  run(args: Record<string, unknown>, ctx: JellyfinContext, extra: ToolExtra): Promise<unknown>;
}

export function defineTool<Shape extends z.ZodRawShape>(definition: ToolDefinition<Shape>): Tool {
  return {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    input: definition.input,
    readOnly: definition.readOnly ?? false,
    destructive: definition.destructive ?? false,
    idempotent: definition.idempotent ?? definition.readOnly ?? false,
    run: definition.run as Tool['run'],
  };
}

const RAW = Symbol('raw-tool-result');

export interface RawResult {
  [RAW]: true;
  result: CallToolResult;
}

/** Returns MCP content as-is (for example an image) instead of JSON text. */
export function rawResult(result: CallToolResult): RawResult {
  return { [RAW]: true, result };
}

function isRawResult(value: unknown): value is RawResult {
  return typeof value === 'object' && value !== null && RAW in value;
}

/** Masks access tokens anywhere in tool output so they do not end up in transcripts. */
export function redactTokens(value: unknown, depth = 0): unknown {
  if (depth > 40) return value;
  if (Array.isArray(value)) return value.map((item) => redactTokens(item, depth + 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = /^(AccessToken|access_token)$/i.test(key) && typeof item === 'string' ? maskSecret(item) : redactTokens(item, depth + 1);
    }
    return out;
  }
  return value;
}

const STATUS_HINTS: Record<number, string> = {
  400: 'Jellyfin rejected the request as invalid; api_describe shows the expected parameters and body.',
  401: "Jellyfin rejected the MCP server's credentials; server_status shows the connection state.",
  403: "The MCP server's API key may not do this (some endpoints need a user session or a request from the local network).",
  404: 'Not found: check the id or path. search_items finds items, api_search finds endpoints.',
  405: 'Wrong HTTP method for this path; api_describe lists the methods.',
  415: 'Unsupported content type; set contentType (images are sent as base64 text with contentType image/png or image/jpeg).',
  500: 'Jellyfin hit an internal error; read_log with minLevel "error" shows the details.',
  503: 'Jellyfin is starting up or busy; try again in a few seconds.',
};

const MAX_LOG_BYTES = 16 * 1024 * 1024;

/**
 * For an "Error processing request." response, the exception Jellyfin logged for that
 * request (the response itself never says what went wrong). Undefined when not found.
 */
export async function loggedCause(ctx: JellyfinContext, error: unknown): Promise<string | undefined> {
  if (!(error instanceof JellyfinHttpError) || error.detail !== GENERIC_ERROR_BODY) return undefined;
  try {
    // The log is written asynchronously, so look once more after a moment.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await sleep(500);
      const files = await ctx.client.send<LogFile[]>('GET', '/System/Logs', { timeoutMs: 10_000 });
      const file = Array.isArray(files.data) ? newestServerLog(files.data) : undefined;
      if (!file || (file.Size ?? 0) > MAX_LOG_BYTES) return undefined;
      const response = await ctx.client.send<unknown>('GET', '/System/Logs/Log', {
        query: { name: file.Name },
        accept: 'text/plain',
        timeoutMs: 30_000,
      });
      if (response.status !== 200 || typeof response.data !== 'string') return undefined;
      // A minute of slack for clock differences between the containers.
      const found = findRequestError(response.data, error.method, error.path, { since: error.at - 60_000 });
      if (found) return redactSecrets(found);
    }
  } catch (lookupError) {
    log.debug(`Could not read the Jellyfin log for an error: ${errorMessage(lookupError)}`);
  }
  return undefined;
}

export function formatError(error: unknown, loggedDetail?: string): CallToolResult {
  let message = errorMessage(error);
  if (error instanceof JellyfinHttpError) {
    if (loggedDetail) message += `\nJellyfin logged: ${loggedDetail}`;
    const hint = loggedDetail && error.status >= 500 ? undefined : (STATUS_HINTS[error.status] ?? (error.status >= 500 ? STATUS_HINTS[500] : undefined));
    if (hint) message += `\nHint: ${hint}`;
  } else if (error instanceof JellyfinUnreachableError) {
    message += '\nHint: Jellyfin may be restarting or stopped; server_status shows the connection state.';
  }
  return { isError: true, content: [{ type: 'text', text: message }] };
}

export function formatResult(value: unknown, maxChars: number): CallToolResult {
  if (isRawResult(value)) return value.result;
  const text = truncateText(toJsonText(redactTokens(value === undefined ? { ok: true } : value)), maxChars);
  return { content: [{ type: 'text', text }] };
}

export function registerTools(server: McpServer, ctx: JellyfinContext, tools: Tool[]): void {
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: {
          title: tool.title,
          readOnlyHint: tool.readOnly,
          destructiveHint: tool.destructive,
          idempotentHint: tool.idempotent,
          openWorldHint: false,
        },
      },
      async (args: Record<string, unknown>, extra: { signal: AbortSignal }): Promise<CallToolResult> => {
        const started = Date.now();
        try {
          const value = await tool.run(args, ctx, { signal: extra.signal });
          const maxChars = typeof args.maxChars === 'number' ? args.maxChars : ctx.config.maxOutputChars;
          log.info(`tool ${tool.name} ok`, { ms: Date.now() - started });
          return formatResult(value, maxChars);
        } catch (error) {
          log.info(`tool ${tool.name} failed`, { ms: Date.now() - started, error: errorMessage(error).slice(0, 300) });
          return formatError(error, await loggedCause(ctx, error));
        }
      },
    );
  }
}

// ---------------------------------------------------------------------------------------
// Shared inputs

export const maxCharsInput = z
  .number()
  .int()
  .min(1000)
  .max(2_000_000)
  .optional()
  .describe('Cut the output at this many characters (default 40000).');

export const selectInput = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .describe(
    'Return only part of the JSON result: a dot path such as "Items.*.Name" (* maps over arrays, keys match case-insensitively), or a list of paths.',
  );

const queryScalar = z.union([z.string(), z.number(), z.boolean()]);

export const queryInput = z
  .record(z.string(), z.union([queryScalar, z.array(queryScalar)]))
  .optional()
  .describe('Query string parameters, e.g. {"recursive": true, "includeItemTypes": ["Movie", "Series"]}. Arrays repeat the parameter.');

export const patchInput = z
  .record(z.string(), z.unknown())
  .describe(
    'Only the keys to change, using the PascalCase names Jellyfin returns. Objects merge key by key; arrays and other values replace the old value.',
  );

export const dryRunInput = z.boolean().optional().default(false).describe('Show the diff without writing anything.');

export const confirmInput = z
  .boolean()
  .optional()
  .default(false)
  .describe('Must be true to perform the action. Without it the tool only describes what would happen.');

// ---------------------------------------------------------------------------------------
// Waiting helpers

async function isUp(ctx: JellyfinContext): Promise<boolean> {
  try {
    const response = await ctx.client.send('GET', '/System/Info/Public', { token: null, timeoutMs: 5000 });
    return response.status === 200;
  } catch {
    return false;
  }
}

/**
 * Waits for Jellyfin to go down and come back up after a restart. Returns how long it took;
 * throws if it does not come back in time.
 */
export async function waitForRestart(
  ctx: JellyfinContext,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ wentDown: boolean; seconds: number }> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let wentDown = false;
  const downDeadline = Math.min(deadline, started + 30_000);
  while (Date.now() < downDeadline && !signal?.aborted) {
    if (!(await isUp(ctx))) {
      wentDown = true;
      break;
    }
    await sleep(250);
  }
  while (Date.now() < deadline && !signal?.aborted) {
    if (await isUp(ctx)) {
      ctx.invalidateCaches();
      return { wentDown, seconds: Math.round((Date.now() - started) / 1000) };
    }
    await sleep(1000);
  }
  throw new Error(`Jellyfin did not come back within ${Math.round(timeoutMs / 1000)}s; server_status and read_log show what it is doing.`);
}

export function summarizeTaskResult(result: TaskResult | null | undefined): Record<string, unknown> | undefined {
  if (!result) return undefined;
  const start = result.StartTimeUtc ? Date.parse(result.StartTimeUtc) : NaN;
  const end = result.EndTimeUtc ? Date.parse(result.EndTimeUtc) : NaN;
  return compact({
    status: result.Status,
    started: result.StartTimeUtc,
    ended: result.EndTimeUtc,
    durationSeconds: Number.isFinite(start) && Number.isFinite(end) ? Math.round((end - start) / 1000) : undefined,
    error: result.ErrorMessage,
    details: result.LongErrorMessage ? result.LongErrorMessage.slice(0, 2000) : undefined,
  });
}

/** Starts a scheduled task and, if asked, waits until it finishes. */
export async function runTaskAndWait(
  ctx: JellyfinContext,
  task: TaskInfo,
  options: { wait: boolean; timeoutMs: number; signal?: AbortSignal },
): Promise<Record<string, unknown>> {
  if (!task.Id) throw new Error(`Task ${task.Name ?? '?'} has no id`);
  const before = task.LastExecutionResult?.EndTimeUtc;
  // Jellyfin refuses to start a task that is already running; wait for that run instead.
  const alreadyRunning = task.State === 'Running' || task.State === 'Cancelling';
  if (!alreadyRunning) await ctx.post(`/ScheduledTasks/Running/${encodeURIComponent(task.Id)}`);
  if (!options.wait) {
    return {
      task: task.Name,
      started: !alreadyRunning,
      ...(alreadyRunning ? { alreadyRunning: true } : {}),
      note: 'Running in the background; list_tasks shows progress.',
    };
  }
  const started = Date.now();
  let current: TaskInfo = task;
  while (Date.now() - started < options.timeoutMs && !options.signal?.aborted) {
    await sleep(1000);
    current = await ctx.get<TaskInfo>(`/ScheduledTasks/${encodeURIComponent(task.Id)}`);
    if (current.State === 'Running' || current.State === 'Cancelling') continue;
    const end = current.LastExecutionResult?.EndTimeUtc;
    if (end && end !== before) {
      return { task: task.Name, finished: true, result: summarizeTaskResult(current.LastExecutionResult) };
    }
  }
  return {
    task: task.Name,
    finished: false,
    state: current.State,
    progressPercent: current.CurrentProgressPercentage ?? undefined,
    note: `Still running after ${Math.round((Date.now() - started) / 1000)}s; list_tasks shows progress.`,
  };
}
