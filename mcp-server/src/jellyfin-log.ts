// Reading Jellyfin's server log: splitting it into entries, and finding the exception behind
// an "Error processing request." response, whose details Jellyfin only writes to the log.

import type { LogFile } from './jellyfin-types.ts';
import { truncateString } from './util.ts';

/** "[2026-11-30 10:00:00.123 +01:00] [ERR] [42] Source: message" */
const ENTRY_HEADER = /^\[(\d{4}-\d{2}-\d{2}[^\]]*)\]\s*\[([A-Z]{3})\]/;
const ENTRY_TIME = /^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?: ?([+-]\d{2}:?\d{2}|Z))?\]/;

export interface LogEntry {
  level: string | undefined;
  text: string;
}

/** Splits a Jellyfin log into entries; continuation lines (stack traces) stay with their entry. */
export function parseLogEntries(text: string): { entries: LogEntry[]; structured: boolean } {
  const entries: LogEntry[] = [];
  let structured = false;
  for (const line of text.split(/\r?\n/)) {
    const match = ENTRY_HEADER.exec(line);
    if (match) {
      structured = true;
      entries.push({ level: match[2], text: line });
      continue;
    }
    const last = entries.at(-1);
    if (last?.level !== undefined) last.text += `\n${line}`;
    else if (line.trim()) entries.push({ level: undefined, text: line });
  }
  for (const entry of entries) entry.text = entry.text.replace(/\s+$/, '');
  return { entries, structured };
}

export function byNewest(a: LogFile, b: LogFile): number {
  return (b.DateModified ?? '').localeCompare(a.DateModified ?? '') || b.Name.localeCompare(a.Name);
}

/** The newest server log (log_YYYYMMDD.log), not FFmpeg or upgrade logs. */
export function newestServerLog(files: readonly LogFile[]): LogFile | undefined {
  return [...files].filter((file) => /^log_/i.test(file.Name)).sort(byNewest)[0];
}

function entryTime(header: string): number | undefined {
  const match = ENTRY_TIME.exec(header);
  if (!match) return undefined;
  const zone = match[3] ? (match[3] === 'Z' ? 'Z' : match[3].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')) : '';
  const time = Date.parse(`${match[1]}T${match[2]}${zone}`);
  return Number.isNaN(time) ? undefined : time;
}

function comparablePath(value: string): string {
  const withoutQuery = value.split('?')[0] ?? value;
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    // Keep it as it is.
  }
  return decoded.replace(/\/+$/, '').toLowerCase();
}

function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

// ExceptionMiddleware logs "Error processing request. URL {Method} {Url}." followed by the
// exception and its stack trace, or, for expected errors (missing files, …), "Error processing
// request: {ExceptionMessage}. URL {Method} {Url}." The file log quotes string values.
const REQUEST_ERROR = /Error processing request(?:: (.*))?\. URL "?([A-Za-z]+)"? (?:"([^"]*)"|(\S+?))\.?\s*$/;
const STACK_LINE = /^\s*(at |--- End of)/;

/**
 * Finds what Jellyfin logged for the failed request `method path`: the newest matching
 * ExceptionMiddleware entry, ignoring entries older than `since` (ms since the epoch).
 */
export function findRequestError(
  logText: string,
  method: string,
  path: string,
  options: { since?: number; maxChars?: number } = {},
): string | undefined {
  const { entries } = parseLogEntries(logText);
  const wantedPath = comparablePath(path);
  const maxChars = options.maxChars ?? 600;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry?.text.includes('Error processing request')) continue;
    const [header = '', ...rest] = entry.text.split('\n');
    const match = REQUEST_ERROR.exec(header);
    if (!match || match[2]?.toUpperCase() !== method.toUpperCase()) continue;
    if (comparablePath(match[3] ?? match[4] ?? '') !== wantedPath) continue;
    const time = entryTime(header);
    if (options.since !== undefined && time !== undefined && time < options.since) return undefined;
    const detail =
      match[1] !== undefined
        ? unquote(match[1].trim())
        : rest
            .filter((line) => line.trim() && !STACK_LINE.test(line))
            .map((line) => line.trim())
            .join(' ');
    if (!detail) return undefined;
    return truncateString(detail, maxChars);
  }
  return undefined;
}
