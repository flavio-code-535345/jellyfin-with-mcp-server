// Small helpers for JSON manipulation, output shaping and secret masking.

import { isMaskPlaceholder, maskAddresses } from './url-secrets.ts';

export type JsonObject = Record<string, unknown>;

export function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a).filter((key) => a[key] !== undefined);
    const keysB = Object.keys(b).filter((key) => b[key] !== undefined);
    return keysA.length === keysB.length && keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

export function joinPath(parent: string, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

export interface MergeResult {
  value: unknown;
  /** Patch keys whose casing was corrected to match an existing key. */
  renamedKeys: Array<{ from: string; to: string }>;
  /** Patch keys that do not exist in the current object. */
  newKeys: string[];
}

/**
 * Deep-merges `patch` into `base`. Objects are merged key by key, everything else
 * (including arrays) replaces the old value. Keys are matched case-insensitively
 * so `enableRealtimeMonitor` updates an existing `EnableRealtimeMonitor`.
 */
export function mergePatch(base: unknown, patch: unknown): MergeResult {
  const renamedKeys: MergeResult['renamedKeys'] = [];
  const newKeys: string[] = [];

  const walk = (current: unknown, change: unknown, at: string): unknown => {
    if (!isPlainObject(change) || !isPlainObject(current)) return clone(change);
    const out: JsonObject = { ...current };
    const byLowerCase = new Map(Object.keys(current).map((key) => [key.toLowerCase(), key]));
    for (const [rawKey, value] of Object.entries(change)) {
      if (rawKey === '__proto__') continue;
      let key = rawKey;
      if (!Object.hasOwn(current, rawKey)) {
        const existing = byLowerCase.get(rawKey.toLowerCase());
        if (existing !== undefined) {
          renamedKeys.push({ from: joinPath(at, rawKey), to: joinPath(at, existing) });
          key = existing;
        } else {
          newKeys.push(joinPath(at, rawKey));
        }
      }
      out[key] = walk(current[key], value, joinPath(at, key));
    }
    return out;
  };

  return { value: walk(base, patch, ''), renamedKeys, newKeys };
}

export interface Change {
  path: string;
  /** The same path as separate keys (keys may contain dots). */
  keys: string[];
  from: unknown;
  to: unknown;
}

/** Lists the leaf paths whose values differ. Arrays are compared as a whole. */
export function diff(before: unknown, after: unknown): Change[] {
  const changes: Change[] = [];
  const walk = (a: unknown, b: unknown, keys: string[]): void => {
    if (isPlainObject(a) && isPlainObject(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[key], b[key], [...keys, key]);
      return;
    }
    if (!deepEqual(a, b)) changes.push({ path: keys.join('.') || '(root)', keys, from: a, to: b });
  };
  walk(before, after, []);
  return changes;
}

/** Reads a value by exact keys, as recorded in Change.keys. */
export function getByKeys(value: unknown, keys: string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (!isPlainObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

/** Shortens long strings and large objects so diffs stay readable. Secrets are masked first. */
export function summarizeValue(raw: unknown, maxChars = 300): unknown {
  // Cutting first could leave part of a secret that no longer looks like one.
  const value = redactDeep(raw);
  if (typeof value === 'string') {
    return value.length > maxChars ? `${value.slice(0, maxChars)}… (${value.length} chars)` : value;
  }
  if (value !== null && typeof value === 'object') {
    const text = JSON.stringify(value);
    if (text.length > maxChars) return `${text.slice(0, maxChars)}… (${text.length} chars of JSON)`;
  }
  return value;
}

export function summarizeChanges(changes: Change[], limit = 100): Array<Record<string, unknown>> {
  const shown: Array<Record<string, unknown>> = changes.slice(0, limit).map((change) => ({
    path: change.path,
    from: summarizeValue(change.from),
    to: summarizeValue(change.to),
    // Without this, a change of only a secret would look like no change.
    ...(deepEqual(redactDeep(change.from), redactDeep(change.to)) ? { note: 'differs only in a masked secret' } : {}),
  }));
  if (changes.length > limit) shown.push({ path: `… ${changes.length - limit} more changes not shown` });
  return shown;
}

/** Reads a dot-separated path ("Items.0.Name"); keys match case-insensitively. */
export function getPath(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split('.').filter(Boolean)) {
    if (Array.isArray(current) && /^\d+$/.test(part)) current = current[Number(part)];
    else if (isPlainObject(current)) current = current[findKey(current, part) ?? part];
    else return undefined;
  }
  return current;
}

function findKey(object: JsonObject, key: string): string | undefined {
  if (Object.hasOwn(object, key)) return key;
  const lower = key.toLowerCase();
  return Object.keys(object).find((candidate) => candidate.toLowerCase() === lower);
}

/**
 * Selects part of a JSON value. Paths are dot-separated, `*` maps over every element
 * of an array (or every value of an object): "Items.*.Name".
 */
export function selectPath(value: unknown, path: string): unknown {
  const parts = path.split('.').filter(Boolean);
  const walk = (current: unknown, index: number): unknown => {
    if (index >= parts.length) return current;
    const part = parts[index] as string;
    if (part === '*') {
      if (Array.isArray(current)) return current.map((item) => walk(item, index + 1));
      if (isPlainObject(current)) {
        return Object.fromEntries(Object.entries(current).map(([key, item]) => [key, walk(item, index + 1)]));
      }
      return undefined;
    }
    if (Array.isArray(current)) {
      return /^-?\d+$/.test(part) ? walk(current.at(Number(part)), index + 1) : undefined;
    }
    if (isPlainObject(current)) {
      const key = findKey(current, part);
      return key === undefined ? undefined : walk(current[key], index + 1);
    }
    return undefined;
  };
  return walk(value, 0);
}

export function applySelect(value: unknown, select: string | string[] | undefined): unknown {
  if (select === undefined || (Array.isArray(select) && select.length === 0)) return value;
  if (typeof select === 'string') return selectPath(value, select);
  return Object.fromEntries(select.map((path) => [path, selectPath(value, path)]));
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return (
    `${text.slice(0, maxChars)}\n… [output truncated: showing ${maxChars} of ${text.length} characters. ` +
    'Narrow it with select, fields, limit or a filter, or raise maxChars.]'
  );
}

export function toJsonText(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2) ?? 'null';
}

/** Removes undefined, null, empty strings and empty arrays from a flat object. */
export function compact<T extends JsonObject>(object: T): Partial<T> {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(object)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out as Partial<T>;
}

export function maskSecret(secret: string): string {
  if (secret.length <= 10) return '****';
  return `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}

/**
 * Masks secrets in free text such as log lines, settings and errors: credentials inside
 * addresses, request URLs (…?api_key=…) and authorization headers (Token="…").
 * Masking text that is already masked changes nothing.
 */
export function redactSecrets(text: string): string {
  const mask = (value: string): string => (isMaskPlaceholder(value) ? value : maskSecret(value));
  return maskAddresses(text)
    .replace(/\b(api_?key|access_?token|token)=([^&\s"',;)|]+)/gi, (_match, key: string, value: string) => `${key}=${mask(value)}`)
    .replace(/(\b(?:Token|api_?key|access_?token)"?\s*[=:]\s*")([^"\r\n]+)"/gi, (_match, prefix: string, value: string) => `${prefix}${mask(value)}"`)
    // Jellyfin logs "Logging out access token "…"" when a session ends.
    .replace(/(\b(?:access token|token|api key)\s+"?)([0-9a-f]{32})\b/gi, (_match, prefix: string, value: string) => `${prefix}${mask(value)}`);
}

/** Whether the value of this JSON key is a secret in itself. */
export function isSecretKey(key: string): boolean {
  return /^(AccessToken|access_token)$/i.test(key);
}

/** A copy of a JSON value with secrets masked in every string and under secret keys. */
export function redactDeep(value: unknown, key = '', depth = 0): unknown {
  if (typeof value === 'string') {
    if (!isSecretKey(key)) return redactSecrets(value);
    return isMaskPlaceholder(value) ? value : maskSecret(value);
  }
  if (depth > 40) return '[too deeply nested]';
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, '', depth + 1));
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactDeep(item, name, depth + 1)]));
  }
  return value;
}

export function slugify(text: string, maxLength = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/, '');
  return slug || 'change';
}

export function formatBytes(bytes: number | undefined): string | undefined {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) return undefined;
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export const TICKS_PER_SECOND = 10_000_000;

export function ticksToMinutes(ticks: number | undefined): number | undefined {
  if (typeof ticks !== 'number' || ticks <= 0) return undefined;
  return Math.round(ticks / TICKS_PER_SECOND / 60);
}

/** Jellyfin GUIDs appear with and without dashes; compare them in one form. */
export function normalizeId(id: string): string {
  return id.replace(/[-{}]/g, '').toLowerCase();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Shortens text that is shown to the model. Secrets are masked before cutting. */
export function truncateString(value: string | undefined, maxChars: number): string | undefined {
  if (value === undefined) return undefined;
  const text = redactSecrets(value);
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}
