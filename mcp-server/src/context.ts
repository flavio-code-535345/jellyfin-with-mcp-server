// Shared state for all tools: the Jellyfin client, credentials, snapshots and the
// connection lifecycle. The MCP endpoint is up before Jellyfin is reachable; tools wait
// (up to MCP_READY_TIMEOUT_SECONDS) for the connection, then fail with the reason.

import path from 'node:path';
import type { Config } from './config.ts';
import {
  describeErrorBody,
  JellyfinClient,
  JellyfinHttpError,
  type JellyfinResponse,
  type RequestOptions,
} from './jellyfin-client.ts';
import { errorMessage, log } from './log.ts';
import { OpenApiIndex } from './openapi.ts';
import { type AuthInfo, bootstrap, SetupError } from './setup.ts';
import { SnapshotStore } from './snapshots.ts';
import { StateStore } from './state-store.ts';
import { sleep } from './util.ts';

/** The request surface tools and helpers use; JellyfinContext implements it. */
export interface Api {
  /** Sends a request with the MCP server's credentials; throws JellyfinHttpError for 4xx/5xx. */
  request<T = unknown>(method: string, path: string, options?: RequestOptions): Promise<JellyfinResponse<T>>;
  get<T = unknown>(path: string, options?: RequestOptions): Promise<T>;
  post<T = unknown>(path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  del<T = unknown>(path: string, options?: RequestOptions): Promise<T>;
  /** Id of the administrator used for user-scoped endpoints. */
  adminUserId(): Promise<string>;
}

export type ConnectionState = 'connecting' | 'ready' | 'failed';

export class NotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotReadyError';
  }
}

const OPENAPI_TTL_MS = 5 * 60_000;
const SLOW_RETRY_MS = 5 * 60_000;

export class JellyfinContext implements Api {
  readonly config: Config;
  readonly client: JellyfinClient;
  readonly state: StateStore;
  readonly snapshots: SnapshotStore;
  private auth: AuthInfo | undefined;
  private connection: ConnectionState = 'connecting';
  private lastError: string | undefined;
  private readonly waiters = new Set<(error?: Error) => void>();
  private reauth: Promise<boolean> | undefined;
  private openApiCache: { index: OpenApiIndex; at: number } | undefined;
  private stopped = false;
  private readonly startedAt = Date.now();
  private connectedAt: number | undefined;

  constructor(config: Config) {
    this.config = config;
    this.client = new JellyfinClient({
      baseUrl: config.jellyfinUrl,
      timeoutMs: config.requestTimeoutMs,
      identity: { client: 'Jellyfin MCP', device: 'jellyfin-mcp', deviceId: 'jellyfin-mcp', version: config.version },
    });
    this.state = new StateStore(config.stateDir);
    this.snapshots = new SnapshotStore(path.join(config.stateDir, 'snapshots'), config.snapshotLimit);
  }

  async init(): Promise<void> {
    await this.state.init();
    await this.snapshots.init();
    this.client.setDeviceId(await this.state.deviceId());
  }

  /** Connects in the background, retrying with backoff until it succeeds or hits a permanent error. */
  start(): void {
    void this.connectLoop();
  }

  stop(): void {
    this.stopped = true;
  }

  private async connectLoop(): Promise<void> {
    let delay = 1000;
    while (!this.stopped) {
      try {
        await this.connect({ ignoreSavedKey: false });
        return;
      } catch (error) {
        const message = errorMessage(error);
        const retryable = !(error instanceof SetupError) || error.retryable;
        if (message !== this.lastError) {
          if (retryable) log.warn(`Waiting for Jellyfin: ${message}`);
          else log.error(`Cannot connect to Jellyfin: ${message}`);
        }
        this.lastError = message;
        if (!retryable) {
          this.connection = 'failed';
          this.wake(new NotReadyError(`Not connected to Jellyfin: ${message}`));
          // Credentials problems need a config change; still re-check rarely in case the
          // server changed (never for logins, which could lock the account).
          if (error instanceof SetupError && /JELLYFIN_API_KEY|saved API key/.test(message)) {
            await sleep(SLOW_RETRY_MS);
            continue;
          }
          return;
        }
        this.connection = 'connecting';
        await sleep(delay);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  private async connect(options: { ignoreSavedKey: boolean }): Promise<void> {
    const result = await bootstrap(this.config, this.client, this.state, options);
    this.client.setToken(result.token);
    this.auth = result.auth;
    this.connection = 'ready';
    this.lastError = undefined;
    this.connectedAt = Date.now();
    this.openApiCache = undefined;
    log.info(
      `Connected to Jellyfin "${result.auth.serverName ?? '?'}" ${result.auth.version ?? ''} as ${result.auth.userName} (${result.auth.mode}, key ${result.auth.keyHint})`,
    );
    this.wake();
  }

  private wake(error?: Error): void {
    for (const waiter of [...this.waiters]) waiter(error);
    this.waiters.clear();
  }

  /** Resolves once connected; rejects after the timeout or on a permanent failure. */
  async ready(timeoutMs = this.config.readyTimeoutMs): Promise<void> {
    if (this.connection === 'ready') return;
    if (this.connection === 'failed') throw new NotReadyError(`Not connected to Jellyfin: ${this.lastError ?? 'unknown error'}`);
    await new Promise<void>((resolve, reject) => {
      const waiter = (error?: Error): void => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new NotReadyError(`Not connected to Jellyfin yet (${this.lastError ?? 'still connecting'}). Try again shortly.`));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  get isReady(): boolean {
    return this.connection === 'ready';
  }

  get authInfo(): AuthInfo | undefined {
    return this.auth;
  }

  status(): Record<string, unknown> {
    return {
      connection: this.connection,
      jellyfinUrl: this.config.jellyfinUrl,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.auth
        ? {
            auth: {
              mode: this.auth.mode,
              apiKey: this.auth.keyHint,
              adminUser: this.auth.userName,
              adminUserId: this.auth.userId,
            },
          }
        : {}),
      mcpServerVersion: this.config.version,
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      ...(this.connectedAt ? { connectedSince: new Date(this.connectedAt).toISOString() } : {}),
      stateDir: this.config.stateDir,
      statePersistent: this.state.isPersistent && this.snapshots.isPersistent,
    };
  }

  /**
   * After a 401, finds out whether the credentials are really gone (the key was revoked or
   * the server was reset) and, if so, signs in again. Concurrent callers share one attempt.
   */
  private async recoverFromUnauthorized(): Promise<boolean> {
    this.reauth ??= (async () => {
      const token = this.client.currentToken();
      if (token) {
        // An endpoint that needs an administrator: while the setup wizard is pending (after a
        // reset), most others accept any request, a stale key included.
        const probe = await this.client.send('GET', '/Users', { token });
        if (probe.status !== 401 && probe.status !== 403) return false;
      }
      if (this.auth?.mode === 'env-api-key') return false;
      log.warn('Jellyfin no longer accepts the API key; signing in again');
      try {
        await this.connect({ ignoreSavedKey: true });
        return true;
      } catch (error) {
        this.lastError = errorMessage(error);
        log.error(`Signing in again failed: ${this.lastError}`);
        // Do not try again on the next 401: repeated failed logins lock the account.
        if (error instanceof SetupError && !error.retryable) this.connection = 'failed';
        return false;
      }
    })().finally(() => {
      this.reauth = undefined;
    });
    return this.reauth;
  }

  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<JellyfinResponse<T>> {
    await this.ready();
    let response = await this.client.send<T>(method, path, options);
    if (response.status === 401 && options.token === undefined && (await this.recoverFromUnauthorized())) {
      response = await this.client.send<T>(method, path, options);
    }
    if (response.status >= 400) {
      throw new JellyfinHttpError(method, path, response.status, response.statusText, describeErrorBody(response.data));
    }
    return response;
  }

  /** Like request(), but returns non-2xx responses instead of throwing. */
  async send<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<JellyfinResponse<T>> {
    await this.ready();
    let response = await this.client.send<T>(method, path, options);
    if (response.status === 401 && options.token === undefined && (await this.recoverFromUnauthorized())) {
      response = await this.client.send<T>(method, path, options);
    }
    return response;
  }

  async get<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
    return (await this.request<T>('GET', path, options)).data;
  }

  async post<T = unknown>(path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    return (await this.request<T>('POST', path, { ...options, ...(body === undefined ? {} : { body }) })).data;
  }

  async del<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
    return (await this.request<T>('DELETE', path, options)).data;
  }

  async adminUserId(): Promise<string> {
    await this.ready();
    if (!this.auth) throw new NotReadyError('Not connected to Jellyfin yet');
    return this.auth.userId;
  }

  /** The server's OpenAPI document, indexed for search. Cached for a few minutes. */
  async openApi(): Promise<OpenApiIndex> {
    if (this.openApiCache && Date.now() - this.openApiCache.at < OPENAPI_TTL_MS) return this.openApiCache.index;
    const spec = await this.get<unknown>('/api-docs/openapi.json', { timeoutMs: Math.max(this.config.requestTimeoutMs, 60_000) });
    const index = new OpenApiIndex(spec);
    this.openApiCache = { index, at: Date.now() };
    return index;
  }

  /** Forget cached server facts after a restart (plugins may add or remove endpoints). */
  invalidateCaches(): void {
    this.openApiCache = undefined;
  }
}
