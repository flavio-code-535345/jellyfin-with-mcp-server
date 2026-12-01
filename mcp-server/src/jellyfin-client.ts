// Thin HTTP client for the Jellyfin REST API (12.x).
//
// Authentication uses the MediaBrowser scheme in the Authorization header. Jellyfin 12
// disabled the legacy query-string/X-Emby-* methods, and URL-decodes header values,
// so every value is percent-encoded.

import { isPlainObject, redactDeep, redactSecrets } from './util.ts';

export type QueryPrimitive = string | number | boolean;
export type QueryValue = QueryPrimitive | null | undefined | readonly QueryPrimitive[];
export type Query = Record<string, QueryValue>;

export interface ClientIdentity {
  client: string;
  device: string;
  deviceId: string;
  version: string;
}

export interface RequestOptions {
  query?: Query | undefined;
  /** JSON body. */
  body?: unknown;
  /** Raw text body (for example base64 image data); takes precedence over `body`. */
  rawBody?: string | undefined;
  contentType?: string | undefined;
  accept?: string | undefined;
  timeoutMs?: number | undefined;
  /** Token to send. Defaults to the client's token; `null` sends none. */
  token?: string | null | undefined;
}

export interface JellyfinResponse<T = unknown> {
  status: number;
  statusText: string;
  contentType: string;
  headers: Record<string, string>;
  /** Parsed JSON, text, or undefined for empty and binary responses. */
  data: T;
  /** Body bytes for binary responses (images, archives). */
  bytes: Uint8Array | undefined;
}

export class JellyfinHttpError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly detail: string;
  /** When the response arrived (ms since the epoch), to find the matching server log entry. */
  readonly at = Date.now();

  constructor(method: string, path: string, status: number, statusText: string, detail: string) {
    super(`Jellyfin returned ${status}${statusText ? ` ${statusText}` : ''} for ${method} ${path}${detail ? `: ${detail}` : ''}`);
    this.name = 'JellyfinHttpError';
    this.status = status;
    this.method = method;
    this.path = path;
    this.detail = detail;
  }
}

/** The whole body Jellyfin sends for an unhandled exception; the details only go to its log. */
export const GENERIC_ERROR_BODY = 'Error processing request.';

export class JellyfinUnreachableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'JellyfinUnreachableError';
  }
}

export function describeErrorBody(data: unknown): string {
  // Secrets are masked before cutting: a cut could leave part of one that no longer looks like one.
  if (typeof data === 'string') return redactSecrets(data.trim().replace(/\s+/g, ' ')).slice(0, 600);
  if (isPlainObject(data)) {
    const parts: string[] = [];
    for (const key of ['title', 'Title', 'detail', 'Detail', 'message', 'Message']) {
      const value = data[key];
      if (typeof value === 'string' && value && !parts.includes(value)) parts.push(value);
    }
    const errors = data.errors ?? data.Errors;
    if (isPlainObject(errors)) {
      for (const [field, messages] of Object.entries(errors)) {
        parts.push(`${field}: ${Array.isArray(messages) ? messages.join('; ') : String(messages)}`);
      }
    }
    if (parts.length > 0) return redactSecrets(parts.join(' — ')).slice(0, 1000);
    return JSON.stringify(redactDeep(data)).slice(0, 600);
  }
  return '';
}

function parseMaybeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function unreachable(error: unknown, method: string, path: string, baseUrl: string, timeoutMs: number): Error {
  const err = error as { name?: string; cause?: { code?: string; message?: string } } | undefined;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return new JellyfinUnreachableError(
      `Jellyfin did not answer ${method} ${path} within ${Math.round(timeoutMs / 1000)}s`,
      { cause: error },
    );
  }
  const reason = err?.cause?.code ?? err?.cause?.message ?? (error instanceof Error ? error.message : String(error));
  return new JellyfinUnreachableError(`Cannot reach Jellyfin at ${baseUrl} (${reason})`, { cause: error });
}

export class JellyfinClient {
  readonly baseUrl: string;
  private identity: ClientIdentity;
  private readonly defaultTimeoutMs: number;
  private token: string | undefined;

  constructor(options: { baseUrl: string; identity: ClientIdentity; timeoutMs?: number; token?: string }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.identity = options.identity;
    this.defaultTimeoutMs = options.timeoutMs ?? 60_000;
    this.token = options.token;
  }

  setToken(token: string | undefined): void {
    this.token = token;
  }

  currentToken(): string | undefined {
    return this.token;
  }

  setDeviceId(deviceId: string): void {
    this.identity = { ...this.identity, deviceId };
  }

  authorizationHeader(token: string | null | undefined): string {
    const fields: Array<[string, string]> = [
      ['Client', this.identity.client],
      ['Device', this.identity.device],
      ['DeviceId', this.identity.deviceId],
      ['Version', this.identity.version],
    ];
    if (token) fields.push(['Token', token]);
    return `MediaBrowser ${fields.map(([key, value]) => `${key}="${encodeURIComponent(value)}"`).join(', ')}`;
  }

  url(path: string, query?: Query): URL {
    if (!path.startsWith('/')) throw new Error(`API paths must start with "/" (got "${path}")`);
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value as readonly QueryPrimitive[]) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.append(key, String(value));
      }
    }
    return url;
  }

  /** Sends a request and returns the response whatever its status. Throws only when Jellyfin is unreachable. */
  async send<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<JellyfinResponse<T>> {
    const url = this.url(path, options.query);
    const headers: Record<string, string> = {
      Authorization: this.authorizationHeader(options.token === undefined ? this.token : options.token),
      Accept: options.accept ?? 'application/json, text/plain;q=0.9, */*;q=0.8',
    };
    let body: string | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody;
      headers['Content-Type'] = options.contentType ?? 'application/octet-stream';
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers['Content-Type'] = options.contentType ?? 'application/json';
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    let response: Response;
    try {
      response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    } catch (error) {
      throw unreachable(error, method, path, this.baseUrl, timeoutMs);
    }

    const contentType = response.headers.get('content-type') ?? '';
    let data: unknown;
    let bytes: Uint8Array | undefined;
    try {
      if (response.status === 204 || response.status === 304 || method === 'HEAD') {
        await response.body?.cancel();
      } else if (/json/i.test(contentType)) {
        const text = await response.text();
        data = text.length > 0 ? parseMaybeJson(text) : undefined;
      } else if (contentType === '' || /^text\/|xml|javascript|css|html|x-www-form-urlencoded/i.test(contentType)) {
        const text = await response.text();
        data = text.length === 0 ? undefined : /^\s*[[{]/.test(text) ? parseMaybeJson(text) : text;
      } else {
        bytes = new Uint8Array(await response.arrayBuffer());
      }
    } catch (error) {
      throw unreachable(error, method, path, this.baseUrl, timeoutMs);
    }

    return {
      status: response.status,
      statusText: response.statusText,
      contentType,
      headers: Object.fromEntries(response.headers.entries()),
      data: data as T,
      bytes,
    };
  }

  /** Like send(), but throws JellyfinHttpError for 4xx/5xx responses. */
  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<JellyfinResponse<T>> {
    const response = await this.send<T>(method, path, options);
    if (response.status >= 400) {
      throw new JellyfinHttpError(method, path, response.status, response.statusText, describeErrorBody(response.data));
    }
    return response;
  }
}
