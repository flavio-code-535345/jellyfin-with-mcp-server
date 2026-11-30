// A fake Jellyfin 12.4 server for the tests. It serves the operations in
// test/fixtures/openapi-subset.json with the handlers in handlers.ts and copies how the real
// server routes, authenticates, authorizes and binds requests, how it fails them, how it runs
// scheduled tasks and library scans, restarts, and writes its logs. Whatever the real server
// would do differently, or silently ignore, goes into `problems`, which the tests expect to stay
// empty.

import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import {
  BUNDLED_PLUGINS,
  FAKE_VERSION,
  NAMED_DEFAULTS,
  NEW_USER_POLICY,
  SERVER_CONFIG_DEFAULTS,
  SERVER_ID,
  STABLE_REPO_NAME,
  STABLE_REPO_URL,
  TASK_DEFINITIONS,
  USER_VIEWS,
  defaultsToCheck,
} from './defaults.ts';
import { type Call, HANDLERS, newUserConfiguration } from './handlers.ts';
import {
  type Obj,
  SPEC,
  ZERO_ID,
  bindQuery,
  clone,
  defaultsFor,
  isPlainObject,
  newFindings,
  normalizePath,
  parentOf,
  parseGuid,
  resolveSchema,
  stripNulls,
  validate,
} from './schema.ts';
import {
  EXCEPTIONS,
  type FakeActivity,
  type FakeApiKey,
  type FakeDb,
  type FakeDevice,
  FakeError,
  type FakeItem,
  type FakeLibrary,
  type FakeTask,
  type FakeUser,
  Raw,
  logName,
  logStamp,
  md5,
  newHex,
  nowIso,
} from './state.ts';

export interface FakeJellyfinOptions {
  /** Milliseconds a restart keeps the server away: 40% refusing connections, then loading. Default 1500. */
  restartMs?: number;
  /** Milliseconds a scheduled task or a library scan runs. Default 1500. */
  taskMs?: number;
  /** Milliseconds the server answers 503 after it starts, like Jellyfin while it loads. Default 0. */
  startupMs?: number;
  /** Start with the startup wizard done and this administrator. */
  completedWizard?: { user: string; password: string };
  /** Port to listen on; 0, the default, picks a free one. */
  port?: number;
}

export type AuthKind = 'none' | 'user' | 'api-key' | 'invalid';

/** What Jellyfin's AuthorizationContext and AuthService make of a request. */
export interface AuthInfo {
  /** none: no token; invalid: an unknown token or a disabled user (AuthenticateResult.Fail). */
  kind: AuthKind;
  token: string | undefined;
  client: string | undefined;
  deviceName: string | undefined;
  deviceId: string | undefined;
  version: string | undefined;
  user: FakeUser | undefined;
  /** The device (session) a user token belongs to. */
  session: FakeDevice | undefined;
  apiKey: FakeApiKey | undefined;
  /** Administrator role: an admin user or any API key. */
  isAdmin: boolean;
}

export interface RequestRecord {
  method: string;
  path: string;
  /** The query string as sent, with its leading "?". */
  query: string;
  /** "METHOD /Template" of the matched operation. */
  endpoint: string | undefined;
  status: number;
  auth: AuthKind;
  client: string | undefined;
  at: string;
}

export interface LogFile {
  name: string;
  created: string;
  modified: string;
  size: number;
  lines: string[];
}

export interface ScanState {
  start: number;
  id: number;
}

export type LogLevel = 'VRB' | 'DBG' | 'INF' | 'WRN' | 'ERR' | 'FTL';

interface FsEntry {
  type: 'file' | 'directory';
  size: number;
}

interface TaskRun {
  id: number;
  start: number;
  startIso: string;
  cancelling: boolean;
}

interface Reply {
  status: number;
  body: Buffer;
  type?: string;
}

interface Route {
  template: string;
  segments: string[];
  operations: Map<string, Obj>;
}

type RouteMatch =
  | { kind: 'found'; route: Route; operation: Obj; params: Record<string, string> }
  | { kind: 'not-found' }
  | { kind: 'wrong-method'; route: Route };

const TASK_MANAGER = 'Emby.Server.Implementations.ScheduledTasks.TaskManager';
const SESSION_MANAGER = 'Emby.Server.Implementations.Session.SessionManager';
const EXCEPTION_MIDDLEWARE = 'Jellyfin.Api.Middleware.ExceptionMiddleware';
const JSON_TYPE = 'application/json; charset=utf-8';
const PROBLEM_TYPE = 'application/problem+json; charset=utf-8';
const LOADING_PAGE = 'Jellyfin Server is loading. Please try again shortly.';
const VIDEO_EXTENSIONS = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.webm', '.mov', '.ts']);
const HTTP_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);
/** Operations whose handler reads the body itself; the document declares none for them. */
const RAW_BODY = new Set(['POST /Plugins/{pluginId}/Configuration']);
export const SAMPLE_MOVIE = '/media/movies/Jellyfin MCP E2E Movie (2024)/Jellyfin MCP E2E Movie (2024).mkv';

/** RFC 9110 sections and titles ASP.NET Core puts in ProblemDetails. */
const PROBLEMS: Record<number, [string, string]> = {
  400: ['15.5.1', 'Bad Request'],
  401: ['15.5.2', 'Unauthorized'],
  403: ['15.5.4', 'Forbidden'],
  404: ['15.5.5', 'Not Found'],
  405: ['15.5.6', 'Method Not Allowed'],
  409: ['15.5.10', 'Conflict'],
  415: ['15.5.16', 'Unsupported Media Type'],
  500: ['15.6.1', 'An error occurred while processing your request.'],
};

const ROUTES: Route[] = Object.entries(SPEC.paths as Obj).map(([template, item]) => ({
  template,
  segments: template.split('/').filter((segment) => segment !== ''),
  operations: new Map(
    Object.entries(item as Obj)
      .filter(([method]) => HTTP_METHODS.has(method))
      .map(([method, operation]): [string, Obj] => [method.toUpperCase(), operation as Obj]),
  ),
}));

/** What the UserPolicy constructor plus UserManager give a new user. */
const NEW_POLICY: Obj = { ...(defaultsFor({ $ref: '#/components/schemas/UserPolicy' }) as Obj), ...clone(NEW_USER_POLICY) };

// ---------------------------------------------------------------------------------------------
// Request helpers

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Endpoint routing: literal segments match without case, a literal beats a parameter. */
function matchRoute(method: string, segments: string[]): RouteMatch {
  const candidates: Array<{ route: Route; params: Record<string, string>; rank: string }> = [];
  for (const route of ROUTES) {
    if (route.segments.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let rank = '';
    let matches = true;
    for (let index = 0; index < segments.length && matches; index++) {
      const pattern = route.segments[index] ?? '';
      const actual = segments[index] ?? '';
      const parameter = /^\{(.+)\}$/.exec(pattern)?.[1];
      if (parameter !== undefined) {
        params[parameter] = actual;
        rank += '1';
      } else if (pattern.toLowerCase() === actual.toLowerCase()) {
        rank += '0';
      } else {
        matches = false;
      }
    }
    if (matches) candidates.push({ route, params, rank });
  }
  if (candidates.length === 0) return { kind: 'not-found' };
  const allowed = candidates.filter((candidate) => candidate.route.operations.has(method)).sort((a, b) => a.rank.localeCompare(b.rank));
  const best = allowed[0];
  const operation = best?.route.operations.get(method);
  if (!best || !operation) return { kind: 'wrong-method', route: (candidates[0] as (typeof candidates)[number]).route };
  return { kind: 'found', route: best.route, operation, params: best.params };
}

/** WebUtility.UrlDecode: '+' is a space, %XX runs are UTF-8 bytes, malformed escapes stay. */
function urlDecode(value: string): string {
  return value
    .replaceAll('+', ' ')
    .replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'));
}

/** AuthorizationContext.GetParts: Key="Value" pairs separated by commas. Keys are matched without case. */
function authorizationParts(text: string): Map<string, string> {
  const result = new Map<string, string>();
  const value = (raw: string): string => urlDecode(raw.replace(/^"+|"+$/g, ''));
  let escaped = false;
  let start = 0;
  let key = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"' || char === ',') {
      // Opening or closing quote, or a comma inside or outside quotes.
      escaped = !escaped === (char === '"');
      if (char === ',' && !escaped) {
        if (start < index) {
          result.set(key.toLowerCase(), value(text.slice(start, index)));
          key = '';
        }
        start = index + 1;
      }
    } else if (!escaped && char === '=') {
      key = text.slice(start, index).trim();
      start = index + 1;
    }
  }
  if (start < text.length) result.set(key.toLowerCase(), value(text.slice(start)));
  return result;
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** IQueryCollection lookups ignore case. */
function queryValue(search: URLSearchParams, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of search) if (key.toLowerCase() === wanted && value !== '') return value;
  return undefined;
}

/** The authorization policy of an operation: the first one besides DefaultAuthorization. */
function policyOf(operation: Obj): string | undefined {
  if (!Array.isArray(operation.security) || operation.security.length === 0) return undefined;
  const names = (operation.security as Obj[]).flatMap((entry) => Object.values(entry).flat()).map(String);
  return names.find((name) => name !== 'DefaultAuthorization') ?? 'DefaultAuthorization';
}

/** 200 when the policy lets the request through, else the status ASP.NET answers (empty body). */
function authorize(policy: string, auth: AuthInfo, wizardPending: boolean): 200 | 401 | 403 {
  const authenticated = auth.kind === 'user' || auth.kind === 'api-key';
  switch (policy) {
    case 'FirstTimeSetupOrElevated':
      if (wizardPending) return 200;
      if (!authenticated) return 401;
      return auth.isAdmin ? 200 : 403;
    case 'FirstTimeSetupOrDefault':
    case 'FirstTimeSetupOrIgnoreParentalControl':
      if (wizardPending) return 200;
      return authenticated ? 200 : 401;
    case 'RequiresElevation':
    case 'LocalAccessOrRequiresElevation':
      if (!authenticated) return 401;
      return auth.isAdmin ? 200 : 403;
    default:
      return authenticated ? 200 : 401;
  }
}

/** The media types SystemTextJsonInputFormatter reads. */
function isJsonType(contentType: string): boolean {
  return contentType === 'application/json' || contentType === 'text/json' || /^application\/[^/\s]+\+json$/.test(contentType);
}

function addError(errors: Record<string, string[]>, key: string, message: string): void {
  (errors[key] ??= []).push(message);
}

function traceId(): string {
  return `00-${newHex(16)}-${newHex(8)}-00`;
}

function jsonReply(status: number, value: unknown, type = JSON_TYPE): Reply {
  return { status, body: Buffer.from(JSON.stringify(value), 'utf8'), type };
}

function emptyReply(status: number): Reply {
  return { status, body: Buffer.alloc(0) };
}

function problemReply(status: number): Reply {
  const [section, title] = PROBLEMS[status] ?? ['15.6.1', 'An error occurred while processing your request.'];
  return jsonReply(status, { type: `https://tools.ietf.org/html/rfc9110#section-${section}`, title, status, traceId: traceId() }, PROBLEM_TYPE);
}

function validationReply(errors: Record<string, string[]>): Reply {
  return jsonReply(
    400,
    {
      type: 'https://tools.ietf.org/html/rfc9110#section-15.5.1',
      title: 'One or more validation errors occurred.',
      status: 400,
      errors,
      traceId: traceId(),
    },
    PROBLEM_TYPE,
  );
}

/** System.Text.Json's message for a body that is not JSON. */
function jsonSyntaxError(text: string): string {
  const first = text.trim()[0] ?? '';
  return `'${first}' is an invalid start of a value. Path: $ | LineNumber: 0 | BytePositionInLine: 0.`;
}

function libraryItemId(name: string): string {
  return md5(`${USER_VIEWS}/${name}`.toLowerCase());
}

const TRIGGER_ORDER = ['DailyTrigger', 'WeeklyTrigger', 'IntervalTrigger', 'StartupTrigger'];
const DAY_ORDER = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** ScheduledTasksController.GetTaskInfo orders triggers by type, then day, then time. */
function sortTriggers(triggers: Obj[]): Obj[] {
  const rank = (list: string[], value: unknown): number => {
    const index = list.indexOf(String(value));
    return index === -1 ? list.length : index;
  };
  return triggers
    .slice()
    .sort(
      (a, b) =>
        rank(TRIGGER_ORDER, a.Type) - rank(TRIGGER_ORDER, b.Type) ||
        rank(DAY_ORDER, a.DayOfWeek) - rank(DAY_ORDER, b.DayOfWeek) ||
        (Number(a.TimeOfDayTicks) || 0) - (Number(b.TimeOfDayTicks) || 0),
    );
}

function errorText(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

// ---------------------------------------------------------------------------------------------

export class FakeServer {
  db: FakeDb;
  url = '';
  pendingRestart = false;
  completedInstallations: Obj[] = [];
  readonly scans = new Map<FakeLibrary, ScanState>();
  readonly logFiles = new Map<string, LogFile>();
  /** Backup archives live on disk, so a restore keeps them. */
  readonly backups: Array<{ manifest: Obj; db: FakeDb }> = [];
  /** Every request the fake answered, oldest first. */
  readonly requests: RequestRecord[] = [];
  /** Things the real server would do differently; the tests expect none. */
  readonly problems = new Set<string>();
  /** Every API key and session token the fake handed out, revoked ones included. */
  readonly issuedTokens = new Set<string>();
  /** Completed restarts. */
  restarts = 0;
  phase: 'up' | 'starting' | 'down' = 'up';

  private readonly restartMs: number;
  private readonly taskMs: number;
  private readonly server: http.Server;
  private readonly sockets = new Set<Socket>();
  private readonly fs = new Map<string, FsEntry>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly taskRuns = new Map<string, TaskRun>();
  private readonly queuedTasks = new Set<string>();
  private pendingRestore: FakeDb | undefined;
  private restarting = false;
  private closed = false;
  private counter = 0;
  private thread = 0;

  constructor(options: FakeJellyfinOptions = {}) {
    this.restartMs = options.restartMs ?? 1500;
    this.taskMs = options.taskMs ?? 1500;
    this.db = this.initialDb(options);
    this.server = http.createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        this.note(`the fake crashed answering ${request.method ?? '?'} ${request.url ?? '?'}: ${errorText(error)}`);
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    this.server.on('connection', (socket: Socket) => {
      if (this.phase === 'down' || this.closed) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    this.initialFiles();
    this.writeHistory();
    const startupMs = options.startupMs ?? 0;
    if (startupMs > 0) {
      this.phase = 'starting';
      this.later(startupMs, () => {
        this.writeStartupLog(startupMs);
        this.phase = 'up';
      });
    } else {
      this.writeStartupLog(2400);
    }
    this.selfCheck();
  }

  async listen(port = 0): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const address = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  // -------------------------------------------------------------------------------------------
  // Test controls

  /** Deletes the API keys an app created, like an admin revoking them in the dashboard. */
  revokeApiKeys(appName: string): number {
    const before = this.db.apiKeys.length;
    this.db.apiKeys = this.db.apiKeys.filter((key) => key.Name !== appName);
    return before - this.db.apiKeys.length;
  }

  /** Every log line, oldest file first. */
  logLines(): string[] {
    return [...this.logFiles.values()].sort((a, b) => a.created.localeCompare(b.created)).flatMap((file) => file.lines);
  }

  note(message: string): void {
    this.problems.add(message);
  }

  // -------------------------------------------------------------------------------------------
  // Logs and activity

  log(level: LogLevel, source: string, message: string, extraLines: string[] = []): void {
    this.appendLog(new Date(), level, source, message, extraLines);
  }

  private appendLog(date: Date, level: LogLevel, source: string, message: string, extraLines: string[] = []): void {
    const name = logName(date);
    let file = this.logFiles.get(name);
    if (!file) {
      file = { name, created: date.toISOString(), modified: date.toISOString(), size: 0, lines: [] };
      this.logFiles.set(name, file);
      this.addPath(`/config/log/${name}`, 'file');
    }
    this.thread = (this.thread % 37) + 1;
    const lines = [`[${logStamp(date)}] [${level}] [${this.thread + 9}] ${source}: ${message}`, ...extraLines];
    file.lines.push(...lines);
    file.size += lines.reduce((total, line) => total + Buffer.byteLength(line, 'utf8') + 1, 0);
    file.modified = date.toISOString();
    const entry = this.fs.get(`/config/log/${name}`);
    if (entry) entry.size = file.size;
  }

  addActivity(entry: {
    Name: string;
    Type: string;
    UserId?: string;
    Severity?: string;
    ShortOverview?: string;
    Overview?: string;
    ItemId?: string;
  }): void {
    const activity: FakeActivity = {
      Id: this.db.nextActivityId++,
      Name: entry.Name,
      Overview: entry.Overview,
      ShortOverview: entry.ShortOverview,
      Type: entry.Type,
      ItemId: entry.ItemId,
      Date: nowIso(),
      UserId: entry.UserId ?? ZERO_ID,
      Severity: entry.Severity ?? 'Information',
    };
    this.db.activity.push(activity);
  }

  // -------------------------------------------------------------------------------------------
  // Users and sessions

  userByName(name: string): FakeUser | undefined {
    const wanted = name.toLowerCase();
    return this.db.users.find((user) => user.Name.toLowerCase() === wanted);
  }

  userById(id: string): FakeUser | undefined {
    const wanted = parseGuid(id) ?? id.toLowerCase();
    return this.db.users.find((user) => user.Id === wanted);
  }

  createUser(name: string): FakeUser {
    const user: FakeUser = {
      Id: newHex(16),
      Name: name,
      Password: '',
      Policy: clone(NEW_POLICY),
      Configuration: newUserConfiguration(),
      DateCreated: nowIso(),
    };
    this.db.users.push(user);
    return user;
  }

  /** SessionManager.Logout: deletes the device and reports its session ended. */
  endSession(device: FakeDevice): void {
    this.log('INF', SESSION_MANAGER, `Logging out access token "${device.AccessToken}"`);
    this.db.devices = this.db.devices.filter((candidate) => candidate !== device);
    const user = this.userById(device.UserId);
    this.addActivity({
      Name: `${user?.Name ?? 'Unknown user'} has disconnected from ${device.DeviceName}`,
      Type: 'SessionEnded',
      UserId: device.UserId,
      ShortOverview: 'IP address: 127.0.0.1',
    });
  }

  /** SessionManager.RevokeUserTokens: logs out every device of the user but the current one. */
  revokeUserTokens(userId: string, exceptToken?: string): void {
    for (const device of this.db.devices.filter((candidate) => candidate.UserId === userId && candidate.AccessToken !== exceptToken)) {
      this.endSession(device);
    }
  }

  // -------------------------------------------------------------------------------------------
  // File system

  addPath(target: string, type: 'file' | 'directory', size = 0): void {
    const normalized = normalizePath(target);
    const parents: string[] = [];
    for (let dir = parentOf(normalized); !this.fs.has(dir); dir = parentOf(dir)) {
      parents.push(dir);
      if (dir === '/') break;
    }
    for (const dir of parents) this.fs.set(dir, { type: 'directory', size: 0 });
    this.fs.set(normalized, { type, size });
  }

  /** Removes a path and everything under it. */
  removePath(target: string): void {
    const normalized = normalizePath(target);
    for (const key of [...this.fs.keys()]) {
      if (key === normalized || key.startsWith(`${normalized}/`)) this.fs.delete(key);
    }
  }

  isDir(target: string): boolean {
    return this.fs.get(normalizePath(target))?.type === 'directory';
  }

  isFile(target: string): boolean {
    return this.fs.get(normalizePath(target))?.type === 'file';
  }

  /** Full paths of the entries directly inside a directory, in ordinal order. */
  children(dir: string): string[] {
    const base = normalizePath(dir);
    const prefix = base === '/' ? '/' : `${base}/`;
    return [...this.fs.keys()]
      .filter((key) => key !== '/' && key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  usedSpace(folderPath: string): number {
    const base = normalizePath(folderPath);
    let total = 0;
    for (const [key, entry] of this.fs) {
      if (entry.type === 'file' && (key === base || key.startsWith(base === '/' ? '/' : `${base}/`))) total += entry.size;
    }
    return total;
  }

  private files(dir: string): string[] {
    const out: string[] = [];
    for (const child of this.children(dir)) {
      if (this.isDir(child)) out.push(...this.files(child));
      else out.push(child);
    }
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // Libraries and scans

  libraryByName(name: string): FakeLibrary | undefined {
    // The library folders live on a case-sensitive Linux file system.
    return this.db.libraries.find((library) => library.Name === name);
  }

  /** Whether Jellyfin has a CollectionFolder for the library at its current path. */
  isLive(library: FakeLibrary): boolean {
    return library.ItemId !== undefined && library.ItemId === libraryItemId(library.Name);
  }

  liveLibraryById(id: string): FakeLibrary | undefined {
    const wanted = parseGuid(id) ?? id.toLowerCase();
    return this.db.libraries.find((library) => this.isLive(library) && library.ItemId === wanted);
  }

  addLibrary(name: string, collectionType: string | undefined, options: Obj): FakeLibrary {
    const library: FakeLibrary = { Name: name, CollectionType: collectionType, Locations: [], LibraryOptions: options, DateCreated: nowIso() };
    this.db.libraries.push(library);
    this.addPath(`${USER_VIEWS}/${name}`, 'directory');
    return library;
  }

  removeLibrary(library: FakeLibrary): void {
    this.db.libraries = this.db.libraries.filter((candidate) => candidate !== library);
    if (library.ItemId !== undefined) this.db.items = this.db.items.filter((item) => item.ParentId !== library.ItemId);
    this.scans.delete(library);
    this.removePath(`${USER_VIEWS}/${library.Name}`);
  }

  /**
   * Moves the library folder. LibraryStructureController.RenameVirtualFolder also rewrites the
   * library's id in every user's library preferences to the id of the folder's new path.
   */
  renameLibrary(library: FakeLibrary, newName: string): void {
    // The stored id when the folder is live, else the id of the current path: the same value here.
    const oldId = libraryItemId(library.Name);
    const newId = libraryItemId(newName);
    this.removePath(`${USER_VIEWS}/${library.Name}`);
    library.Name = newName;
    this.addPath(`${USER_VIEWS}/${newName}`, 'directory');
    if (oldId === newId) return;
    const lists: Array<[Obj, string[]]> = this.db.users.flatMap((user): Array<[Obj, string[]]> => [
      [user.Policy, ['EnabledFolders', 'BlockedMediaFolders', 'EnableContentDeletionFromFolders']],
      [user.Configuration, ['LatestItemsExcludes', 'MyMediaExcludes', 'GroupedFolders', 'OrderedViews']],
    ]);
    for (const [owner, keys] of lists) {
      for (const key of keys) {
        const values: unknown = owner[key];
        if (!Array.isArray(values)) continue;
        // ReplaceIds: compares parsed ids, drops duplicates, keeps the dashed or plain form.
        const seen = new Set<string>();
        owner[key] = values.flatMap((value: unknown) => {
          const parsed = typeof value === 'string' ? parseGuid(value) : undefined;
          if (parsed === undefined) return [value];
          const replaced = parsed === oldId ? newId : parsed;
          if (seen.has(replaced)) return [];
          seen.add(replaced);
          if (replaced === parsed) return [value];
          return [
            String(value).includes('-')
              ? `${replaced.slice(0, 8)}-${replaced.slice(8, 12)}-${replaced.slice(12, 16)}-${replaced.slice(16, 20)}-${replaced.slice(20)}`
              : replaced,
          ];
        });
      }
    }
  }

  /** LibraryManager.ValidateTopLibraryFolders: a CollectionFolder for every library folder. */
  validateLibraries(): void {
    for (const library of this.db.libraries) {
      const id = libraryItemId(library.Name);
      if (library.ItemId === id) continue;
      const old = library.ItemId;
      library.ItemId = id;
      if (old !== undefined) for (const item of this.db.items) if (item.ParentId === old) item.ParentId = id;
    }
  }

  /** LibraryManager.QueueLibraryScan: TaskManager.QueueScheduledTask<RefreshMediaLibraryTask>. */
  queueLibraryScan(): void {
    const task = this.libraryScanTask();
    if (task) this.queueTask(task);
  }

  /** LibraryManager.StartScanInBackground: dropped while a scan runs ("it handles the change"). */
  startScanInBackground(): void {
    const task = this.libraryScanTask();
    if (task && !this.taskRuns.has(task.Id)) this.queueTask(task);
  }

  /**
   * LibraryStructureController.RefreshAfterRenameAsync with refreshLibrary, which runs in the
   * background after the response: validate the folders, then refresh the renamed library directly.
   */
  refreshAfterRename(library: FakeLibrary): void {
    this.later(100, () => {
      if (!this.db.libraries.includes(library)) return;
      this.validateLibraries();
      if (this.isLive(library)) this.scanLibraries([library]);
      else this.queueLibraryScan();
    });
  }

  private libraryScanTask(): FakeTask | undefined {
    return this.db.tasks.find((candidate) => candidate.Key === 'RefreshLibrary');
  }

  /** Scans libraries outside the scheduled task, as refreshing a library item does. */
  scanLibraries(libraries: FakeLibrary[]): void {
    const scan: ScanState = { start: Date.now(), id: ++this.counter };
    for (const library of libraries) this.scans.set(library, scan);
    this.later(this.taskMs, () => this.finishScan(libraries, scan.id));
  }

  progress(start: number): number {
    return Math.min(99, Math.max(0, Math.round(((Date.now() - start) / this.taskMs) * 100)));
  }

  private finishScan(libraries: FakeLibrary[], scanId: number): void {
    for (const library of libraries) {
      if (this.scans.get(library)?.id !== scanId) continue;
      this.scans.delete(library);
      if (this.db.libraries.includes(library)) this.discover(library);
    }
  }

  /** What a scan finds: one item per video file under the library folders. */
  private discover(library: FakeLibrary): void {
    if (!this.isLive(library) || library.ItemId === undefined) return;
    const parentId = library.ItemId;
    const liveIds = new Set(this.db.libraries.filter((candidate) => this.isLive(candidate)).map((candidate) => candidate.ItemId));
    const found = new Set<string>();
    const now = nowIso();
    const type = library.CollectionType === 'movies' ? 'Movie' : 'Video';
    for (const location of library.Locations) {
      if (!this.isDir(location)) continue;
      const videos = this.files(location).filter(
        // MovieResolver.IsIgnored: files with the word "sample" in their name are skipped.
        (file) => VIDEO_EXTENSIONS.has(path.posix.extname(file).toLowerCase()) && !/\bsample\b/i.test(path.posix.basename(file)),
      );
      for (const file of videos) {
        const existing = this.db.items.find((item) => item.Path === file);
        if (existing && existing.ParentId !== parentId && liveIds.has(existing.ParentId)) continue;
        found.add(file);
        const size = this.fs.get(file)?.size ?? 0;
        if (existing) {
          existing.ParentId = parentId;
          existing.Size = size;
          existing.DateLastRefreshed = now;
          continue;
        }
        const base = path.posix.parse(file).name;
        const match = /^(.*?)\s*\((\d{4})\)$/.exec(base);
        // MovieResolver.FindMovie: a movie that is the only video in a folder of its own is named
        // after that folder, year included. The year itself comes from the file name.
        const folder = path.posix.dirname(file);
        const ownFolder =
          type === 'Movie' && folder !== normalizePath(location) && videos.filter((other) => path.posix.dirname(other) === folder).length === 1;
        const item: FakeItem = {
          Id: md5(`item:${file}`),
          Type: type,
          Name: ownFolder ? path.posix.basename(folder) : match?.[1] || base,
          Path: file,
          ParentId: parentId,
          DateCreated: now,
          DateLastSaved: now,
          DateLastRefreshed: now,
          Size: size,
          Genres: [],
          Tags: [],
          ProviderIds: {},
        };
        if (match?.[2]) item.ProductionYear = Number(match[2]);
        this.db.items.push(item);
      }
    }
    this.db.items = this.db.items.filter((item) => item.ParentId !== parentId || found.has(item.Path));
  }

  // -------------------------------------------------------------------------------------------
  // Scheduled tasks

  taskInfo(task: FakeTask): Obj {
    const run = this.taskRuns.get(task.Id);
    return {
      Name: task.Name,
      State: run ? (run.cancelling ? 'Cancelling' : 'Running') : 'Idle',
      CurrentProgressPercentage: run && !run.cancelling ? this.progress(run.start) : undefined,
      Id: task.Id,
      LastExecutionResult: task.LastExecutionResult ? clone(task.LastExecutionResult) : undefined,
      Triggers: sortTriggers(task.Triggers).map((trigger) => clone(trigger)),
      Description: task.Description,
      Category: task.Category,
      IsHidden: task.IsHidden,
      Key: task.Key,
    };
  }

  /** TaskManager.Execute: starts an idle task; for a running one the error goes unobserved. */
  executeTask(task: FakeTask): void {
    if (!this.taskRuns.has(task.Id)) this.startRun(task);
  }

  /** TaskManager.QueueScheduledTask: starts an idle task, else queues one more run. */
  queueTask(task: FakeTask): void {
    if (this.taskRuns.has(task.Id)) this.queuedTasks.add(task.Id);
    else this.startRun(task);
  }

  /** ScheduledTaskWorker.CancelIfRunning. */
  cancelTask(task: FakeTask): void {
    const run = this.taskRuns.get(task.Id);
    if (!run || run.cancelling) return;
    this.log('INF', TASK_MANAGER, `Attempting to cancel Scheduled Task "${task.Name}"`);
    run.cancelling = true;
    for (const [library, scan] of this.scans) if (scan.id === run.id) this.scans.delete(library);
    this.later(200, () => {
      if (this.taskRuns.get(task.Id) === run) this.finishTask(task, run, 'Cancelled');
    });
  }

  private startRun(task: FakeTask): void {
    const run: TaskRun = { id: ++this.counter, start: Date.now(), startIso: nowIso(), cancelling: false };
    this.taskRuns.set(task.Id, run);
    let libraries: FakeLibrary[] = [];
    if (task.Key === 'RefreshLibrary') {
      this.validateLibraries();
      libraries = this.db.libraries.filter((library) => this.isLive(library));
      for (const library of libraries) this.scans.set(library, { start: run.start, id: run.id });
    }
    this.later(this.taskMs, () => {
      if (this.taskRuns.get(task.Id) !== run || run.cancelling) return;
      this.finishScan(libraries, run.id);
      this.finishTask(task, run, 'Completed');
    });
  }

  private recordResult(task: FakeTask, run: TaskRun, status: string): void {
    const end = new Date();
    task.LastExecutionResult = {
      StartTimeUtc: run.startIso,
      EndTimeUtc: end.toISOString(),
      Status: status,
      Name: task.Name,
      Key: task.Key,
      Id: task.Id,
    };
    const seconds = Math.max(0, (end.getTime() - run.start) / 1000);
    this.log('INF', TASK_MANAGER, `"${task.Name}" ${status} after ${Math.trunc(seconds / 60)} minute(s) and ${Math.trunc(seconds % 60)} seconds`);
  }

  private finishTask(task: FakeTask, run: TaskRun, status: string): void {
    this.taskRuns.delete(task.Id);
    this.recordResult(task, run, status);
    // TaskManager.ExecuteQueuedTasks empties the queue: queued tasks that are idle start, the
    // others are dropped.
    const queued = [...this.queuedTasks];
    this.queuedTasks.clear();
    for (const id of queued) {
      const next = this.db.tasks.find((candidate) => candidate.Id === id);
      if (next && !this.taskRuns.has(id)) this.startRun(next);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Restart

  /** SystemController.Restart and BackupService.ScheduleRestoreAndRestartServer. */
  scheduleRestart(restoreDb?: FakeDb): void {
    if (restoreDb) this.pendingRestore = restoreDb;
    if (this.restarting) return;
    this.restarting = true;
    this.later(100, () => this.goDown());
  }

  private goDown(): void {
    this.phase = 'down';
    for (const socket of this.sockets) socket.destroy();
    for (const [taskId, run] of this.taskRuns) {
      const task = this.db.tasks.find((candidate) => candidate.Id === taskId);
      if (task) this.recordResult(task, run, 'Aborted');
    }
    this.taskRuns.clear();
    this.queuedTasks.clear();
    this.scans.clear();
    const downMs = Math.round(this.restartMs * 0.4);
    this.later(downMs, () => {
      this.phase = 'starting';
      if (this.pendingRestore) {
        this.db = this.pendingRestore;
        this.pendingRestore = undefined;
      }
      this.later(this.restartMs - downMs, () => this.finishStartup());
    });
  }

  private finishStartup(): void {
    this.pendingRestart = false;
    this.completedInstallations = [];
    for (const plugin of this.db.plugins) {
      if (plugin.Status === 'Restart') plugin.Status = 'Active';
      plugin.Loaded = plugin.Bundled || plugin.Status === 'Active';
    }
    this.validateLibraries();
    this.writeStartupLog(this.restartMs);
    this.restarting = false;
    this.restarts++;
    this.phase = 'up';
  }

  // -------------------------------------------------------------------------------------------
  // Requests

  operationParameters(endpoint: string): string[] {
    const space = endpoint.indexOf(' ');
    const operation: unknown = (SPEC.paths as Obj)[endpoint.slice(space + 1)]?.[endpoint.slice(0, space).toLowerCase()];
    const parameters: unknown[] = isPlainObject(operation) && Array.isArray(operation.parameters) ? operation.parameters : [];
    return parameters.filter((parameter): parameter is Obj => isPlainObject(parameter) && parameter.in === 'query').map((parameter) => String(parameter.name));
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    if (this.phase === 'down' || this.closed) {
      request.socket.destroy();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://fake-jellyfin.invalid');
    const method = (request.method ?? 'GET').toUpperCase();
    const record: RequestRecord = {
      method,
      path: url.pathname,
      query: url.search,
      endpoint: undefined,
      status: 0,
      auth: 'none',
      client: undefined,
      at: nowIso(),
    };
    const reply = this.process(method, url, request.headers, Buffer.concat(chunks), record);
    record.status = reply.status;
    this.requests.push(record);
    response.statusCode = reply.status;
    if (reply.type) response.setHeader('Content-Type', reply.type);
    if (reply.status !== 204 && reply.status !== 304) response.setHeader('Content-Length', reply.body.length);
    response.end(reply.body);
  }

  private process(method: string, url: URL, headers: http.IncomingHttpHeaders, rawBody: Buffer, record: RequestRecord): Reply {
    if (this.phase === 'starting') return { status: 503, body: Buffer.from(LOADING_PAGE, 'utf8'), type: 'text/html' };
    const segments = url.pathname
      .split('/')
      .filter((segment) => segment !== '')
      .map(safeDecode);
    const decodedPath = `/${segments.join('/')}`;
    if (method === 'GET' && decodedPath.toLowerCase() === '/api-docs/openapi.json') return jsonReply(200, SPEC);

    const match = matchRoute(method, segments);
    if (match.kind === 'not-found') {
      this.note(`no operation in the fixture matches ${method} ${url.pathname}`);
      return emptyReply(404);
    }
    if (match.kind === 'wrong-method') {
      this.note(`${match.route.template} has no ${method} operation`);
      return emptyReply(405);
    }
    const endpoint = `${method} ${match.route.template}`;
    record.endpoint = endpoint;

    // Authentication and authorization run before model binding.
    const auth = this.authenticate(headers, url.searchParams);
    record.auth = auth.kind;
    record.client = auth.client;
    const policy = policyOf(match.operation);
    if (policy !== undefined) {
      const verdict = authorize(policy, auth, this.db.config.IsStartupWizardCompleted !== true);
      if (verdict !== 200) return emptyReply(verdict);
    }

    const errors: Record<string, string[]> = {};
    const params = this.bindPath(match.operation, match.params, errors);
    const bound = bindQuery(endpoint, match.operation, url.searchParams);
    for (const [key, messages] of Object.entries(bound.errors)) for (const message of messages) addError(errors, key, message);
    for (const note of bound.notes) this.note(note);
    const body = this.bindBody(endpoint, match.operation, headers, rawBody, errors);
    if (body === 415) return problemReply(415);
    if (Object.keys(errors).length > 0) return validationReply(errors);

    const handler = HANDLERS[endpoint];
    if (!handler) {
      this.note(`the fake has no handler for ${endpoint}`);
      return emptyReply(501);
    }
    const call: Call = {
      fake: this,
      method,
      path: url.pathname,
      endpoint,
      params,
      query: bound.values,
      search: url.searchParams,
      body: body.value,
      rawBody,
      auth,
    };
    try {
      return this.resultReply(endpoint, match.operation, handler(call));
    } catch (error) {
      if (error instanceof FakeError) return this.errorReply(error, method, decodedPath);
      this.note(`the fake crashed on ${endpoint}: ${errorText(error)}`);
      return emptyReply(500);
    }
  }

  private authenticate(headers: http.IncomingHttpHeaders, search: URLSearchParams): AuthInfo {
    const legacy = this.db.config.EnableLegacyAuthorization === true;
    let authorization = headerValue(headers, 'authorization');
    const embyHeader = headerValue(headers, 'x-emby-authorization');
    if (!authorization && embyHeader !== undefined) {
      if (legacy) authorization = embyHeader;
      else this.note('Jellyfin reads X-Emby-Authorization only with EnableLegacyAuthorization on; send Authorization: MediaBrowser …');
    }
    let parts: Map<string, string> | undefined;
    if (authorization) {
      const space = authorization.indexOf(' ');
      const scheme = space === -1 ? authorization : authorization.slice(0, space);
      const lower = scheme.toLowerCase();
      if (space !== -1 && (lower === 'mediabrowser' || (legacy && lower === 'emby'))) {
        parts = authorizationParts(authorization.slice(space + 1));
      } else if (lower === 'emby') {
        this.note('Jellyfin reads the Emby authorization scheme only with EnableLegacyAuthorization on');
      } else {
        this.note(`Jellyfin does not read the "${scheme}" authorization scheme`);
      }
    }
    const auth: AuthInfo = {
      kind: 'none',
      token: undefined,
      client: parts?.get('client'),
      deviceName: parts?.get('device'),
      deviceId: parts?.get('deviceid'),
      version: parts?.get('version'),
      user: undefined,
      session: undefined,
      apiKey: undefined,
      isAdmin: false,
    };
    let token = parts?.get('token') || undefined;
    for (const name of ['x-emby-token', 'x-mediabrowser-token']) {
      const value = headerValue(headers, name);
      if (!value) continue;
      if (legacy) token ??= value;
      else this.note(`Jellyfin reads the ${name} header only with EnableLegacyAuthorization on`);
    }
    token ??= queryValue(search, 'ApiKey');
    const legacyKey = queryValue(search, 'api_key');
    if (legacyKey !== undefined) {
      if (legacy) token ??= legacyKey;
      else this.note('Jellyfin reads the api_key query parameter only with EnableLegacyAuthorization on; use ApiKey');
    }
    if (!token) return auth;
    auth.token = token;

    const device = this.db.devices.find((candidate) => candidate.AccessToken === token);
    if (device) {
      const client = auth.client?.trim() ? auth.client : device.AppName;
      auth.client = client;
      if (!auth.deviceId?.trim()) auth.deviceId = device.DeviceId;
      const mayUpdate = !client.toLowerCase().includes('chromecast');
      const deviceName = auth.deviceName;
      if (!deviceName?.trim()) auth.deviceName = device.DeviceName;
      else if (mayUpdate && deviceName.toLowerCase() !== device.DeviceName.toLowerCase()) device.DeviceName = deviceName;
      const version = auth.version;
      if (!version?.trim()) auth.version = device.AppVersion;
      else if (mayUpdate && version.toLowerCase() !== device.AppVersion.toLowerCase()) device.AppVersion = version;
      if (Date.now() - Date.parse(device.DateLastActivity) > 3 * 60_000) device.DateLastActivity = nowIso();
      const user = this.userById(device.UserId);
      // AuthService throws SecurityException("User account has been disabled.").
      if (!user || user.Policy.IsDisabled === true) {
        auth.kind = 'invalid';
        return auth;
      }
      auth.kind = 'user';
      auth.user = user;
      auth.session = device;
      auth.isAdmin = user.Policy.IsAdministrator === true;
      return auth;
    }
    const key = this.db.apiKeys.find((candidate) => candidate.AccessToken === token);
    if (key) {
      auth.kind = 'api-key';
      auth.apiKey = key;
      auth.client = key.Name;
      if (!auth.deviceId?.trim()) auth.deviceId = SERVER_ID;
      if (!auth.deviceName?.trim()) auth.deviceName = String(this.db.config.ServerName || 'fake-jellyfin');
      if (!auth.version?.trim()) auth.version = FAKE_VERSION;
      auth.isAdmin = true;
      return auth;
    }
    // AuthService throws SecurityException("Invalid token.").
    auth.kind = 'invalid';
    return auth;
  }

  private bindPath(operation: Obj, raw: Record<string, string>, errors: Record<string, string[]>): Record<string, string> {
    const declared: Obj[] = (Array.isArray(operation.parameters) ? operation.parameters : []).filter(
      (parameter: unknown): parameter is Obj => isPlainObject(parameter) && parameter.in === 'path',
    );
    const params: Record<string, string> = {};
    for (const [name, value] of Object.entries(raw)) {
      const schema: Obj = declared.find((parameter) => parameter.name === name)?.schema ?? {};
      if (resolveSchema(schema).schema.format === 'uuid') {
        const parsed = parseGuid(value);
        if (parsed === undefined) addError(errors, name, `The value '${value}' is not valid.`);
        else params[name] = parsed;
      } else {
        params[name] = value;
      }
    }
    return params;
  }

  /** [FromBody] binding: 415 for a body that is not JSON, ModelState errors otherwise. */
  private bindBody(
    endpoint: string,
    operation: Obj,
    headers: http.IncomingHttpHeaders,
    rawBody: Buffer,
    errors: Record<string, string[]>,
  ): { value: unknown } | 415 {
    const requestBody: unknown = operation.requestBody;
    if (!isPlainObject(requestBody)) {
      if (rawBody.length > 0 && !RAW_BODY.has(endpoint)) this.note(`${endpoint} takes no request body; Jellyfin ignores the one sent`);
      return { value: undefined };
    }
    const required = requestBody.required === true;
    if (rawBody.length === 0) {
      if (required) addError(errors, '', 'A non-empty request body is required.');
      return { value: undefined };
    }
    const contentType = (headerValue(headers, 'content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!isJsonType(contentType)) return 415;
    const text = rawBody.toString('utf8');
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      addError(errors, '$', jsonSyntaxError(text));
      return { value: undefined };
    }
    if (value === null) {
      if (required) addError(errors, '', 'A non-empty request body is required.');
      return { value: null };
    }
    const content: Obj = isPlainObject(requestBody.content) ? requestBody.content : {};
    const schema: unknown = (Object.values(content)[0] as Obj | undefined)?.schema;
    const findings = newFindings();
    validate(value, schema, '$', findings);
    for (const [key, messages] of Object.entries(findings.errors)) for (const message of messages) addError(errors, key, message);
    for (const note of findings.notes) this.note(`${endpoint}: ${note}`);
    return { value };
  }

  private resultReply(endpoint: string, operation: Obj, result: unknown): Reply {
    if (result instanceof Raw) return { status: result.status, body: Buffer.from(result.body, 'utf8'), ...(result.type ? { type: result.type } : {}) };
    if (result === undefined) {
      const responses: Obj = isPlainObject(operation.responses) ? operation.responses : {};
      return emptyReply('204' in responses ? 204 : 200);
    }
    const value = stripNulls(result);
    this.checkResponse(endpoint, operation, value);
    return jsonReply(200, value);
  }

  /** Checks a response of the fake against the document, so the fake cannot drift from Jellyfin. */
  private checkResponse(endpoint: string, operation: Obj, value: unknown): void {
    const schema: unknown = operation.responses?.['200']?.content?.['application/json']?.schema;
    if (schema === undefined) return;
    const resolved = resolveSchema(schema);
    if (resolved.schema.format === 'binary' || resolved.name === 'BasePluginConfiguration') return;
    const findings = newFindings();
    validate(value, schema, '$', findings);
    for (const [where, messages] of Object.entries(findings.errors)) {
      this.note(`fake response for ${endpoint} breaks the document at ${where}: ${messages.join(' ')}`);
    }
    for (const note of findings.notes) this.note(`fake response for ${endpoint}: ${note}`);
  }

  private errorReply(error: FakeError, method: string, requestPath: string): Reply {
    switch (error.kind) {
      case 'exception': {
        const name = error.exception ?? 'InvalidOperationException';
        const info = EXCEPTIONS[name];
        // The file log renders string values in quotes ({Message} without :lj).
        if (info.quiet) {
          this.log('ERR', EXCEPTION_MIDDLEWARE, `Error processing request: "${error.message.replace(/\.+$/, '')}". URL "${method}" "${requestPath}".`);
        } else {
          this.log('ERR', EXCEPTION_MIDDLEWARE, `Error processing request. URL "${method}" "${requestPath}".`, [
            `${info.type}: ${error.message}`,
            '   at Microsoft.AspNetCore.Mvc.Infrastructure.ActionMethodExecutor.TaskOfIActionResultExecutor.Execute(ActionContext actionContext, IActionResultTypeMapper mapper, ObjectMethodExecutor executor, Object controller, Object[] arguments)',
            '   at Microsoft.AspNetCore.Mvc.Infrastructure.ControllerActionInvoker.<InvokeActionMethodAsync>g__Awaited|12_0(ControllerActionInvoker invoker, ValueTask`1 actionResultValueTask)',
            '   at Jellyfin.Api.Middleware.ExceptionMiddleware.Invoke(HttpContext context)',
          ]);
        }
        return { status: info.status, body: Buffer.from('Error processing request.', 'utf8'), type: 'text/plain' };
      }
      case 'json':
        return jsonReply(error.status, error.message);
      case 'problem':
        return problemReply(error.status);
      case 'validation':
        return validationReply(error.errors ?? {});
      case 'empty':
        return emptyReply(error.status);
      default:
        return emptyReply(500);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Start-up state

  private later(ms: number, action: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.closed) return;
      try {
        action();
      } catch (error) {
        this.note(`a fake timer crashed: ${errorText(error)}`);
      }
    }, ms);
    this.timers.add(timer);
  }

  private initialDb(options: FakeJellyfinOptions): FakeDb {
    const now = nowIso();
    const admin: FakeUser = {
      Id: newHex(16),
      Name: options.completedWizard?.user ?? 'root',
      Password: options.completedWizard?.password ?? '',
      Policy: { ...clone(NEW_POLICY), IsAdministrator: true, EnableContentDeletion: true, EnableRemoteControlOfOtherUsers: true },
      Configuration: newUserConfiguration(),
      DateCreated: now,
    };
    const config = clone(SERVER_CONFIG_DEFAULTS);
    config.PluginRepositories = [{ Name: STABLE_REPO_NAME, Url: STABLE_REPO_URL, Enabled: true }];
    config.IsStartupWizardCompleted = options.completedWizard !== undefined;
    const tasks: FakeTask[] = TASK_DEFINITIONS.map((definition) => {
      const id = md5(definition.Key);
      const task: FakeTask = {
        Id: id,
        Key: definition.Key,
        Name: definition.Name,
        Category: definition.Category,
        Description: definition.Description,
        IsHidden: definition.IsHidden,
        Triggers: clone(definition.Triggers),
      };
      if (definition.Completed) {
        const end = new Date(Date.now() - 60_000);
        task.LastExecutionResult = {
          StartTimeUtc: new Date(end.getTime() - 1200).toISOString(),
          EndTimeUtc: end.toISOString(),
          Status: 'Completed',
          Name: definition.Name,
          Key: definition.Key,
          Id: id,
        };
      }
      return task;
    });
    return {
      config,
      named: clone(NAMED_DEFAULTS),
      users: [admin],
      devices: [],
      apiKeys: [],
      libraries: [],
      items: [],
      plugins: BUNDLED_PLUGINS.map((plugin) => ({
        Id: plugin.Id,
        Name: plugin.Name,
        Version: '12.4.0.0',
        Description: plugin.Description,
        Bundled: true,
        CanUninstall: false,
        HasImage: false,
        Status: 'Active',
        Loaded: true,
        ConfigurationFileName: `Jellyfin.Plugin.${plugin.Name.replace(/[^A-Za-z0-9]/g, '')}.xml`,
        Configuration: clone(plugin.Defaults),
        Defaults: clone(plugin.Defaults),
      })),
      tasks,
      activity: [],
      nextActivityId: 1,
    };
  }

  private initialFiles(): void {
    for (const dir of [
      '/config/log',
      '/config/data/backups',
      '/config/metadata',
      USER_VIEWS,
      '/cache/transcodes',
      '/cache/images',
      '/jellyfin/jellyfin-web',
      '/media/movies',
      '/media/extras',
    ]) {
      this.addPath(dir, 'directory');
    }
    this.addPath(SAMPLE_MOVIE, 'file', 78_336);
    this.addPath('/media/extras/notes.txt', 'file', 512);
  }

  /** Yesterday's log file, so log tools have more than one file and some errors to find. */
  private writeHistory(): void {
    const day = new Date(Date.now() - 86_400_000);
    const at = (hours: number, minutes: number): Date => {
      const date = new Date(day);
      date.setUTCHours(hours, minutes, 7, 120);
      return date;
    };
    this.appendLog(at(3, 0), 'INF', 'Main', `Jellyfin version: ${FAKE_VERSION}`);
    this.appendLog(at(3, 0), 'INF', 'Main', 'Startup complete 0:00:03.2160000');
    this.appendLog(at(9, 15), 'INF', TASK_MANAGER, '"Scan Media Library" Completed after 0 minute(s) and 2 seconds');
    this.appendLog(at(14, 2), 'ERR', 'MediaBrowser.Providers.Manager.ProviderManager', 'Error downloading image from https://image.tmdb.org/t/p/original/missing.jpg', [
      'System.Net.Http.HttpRequestException: Connection refused (image.tmdb.org:443)',
      '   at System.Net.Http.HttpConnectionPool.ConnectToTcpHostAsync(String host, Int32 port, HttpRequestMessage initialRequest, Boolean async, CancellationToken cancellationToken)',
    ]);
    this.appendLog(at(18, 40), 'WRN', 'Emby.Server.Implementations.Library.LibraryManager', 'Library folder /media/old is inaccessible or empty, skipping');
  }

  private writeStartupLog(elapsedMs: number): void {
    const seconds = (elapsedMs / 1000).toFixed(7).padStart(10, '0');
    for (const line of [
      `Jellyfin version: ${FAKE_VERSION}`,
      'Environment Variables: ["[JELLYFIN_CACHE_DIR, /cache]", "[JELLYFIN_CONFIG_DIR, /config]", "[JELLYFIN_DATA_DIR, /config]", "[JELLYFIN_LOG_DIR, /config/log]", "[JELLYFIN_WEB_DIR, /jellyfin/jellyfin-web]"]',
      'Arguments: ["/jellyfin/jellyfin.dll"]',
      'Operating system: Debian GNU/Linux 12 (bookworm)',
      'Architecture: X64',
      '64-Bit Process: True',
      'Processor count: 4',
      'Program data path: /config',
      'Log directory path: /config/log',
      'Config directory path: /config',
      'Cache path: /cache',
      'Web resources path: /jellyfin/jellyfin-web',
      'Application directory: /jellyfin/',
      `Startup complete 0:00:${seconds}`,
    ]) {
      this.log('INF', 'Main', line);
    }
  }

  /** Checks the fake against the fixture once, when it starts. */
  private selfCheck(): void {
    for (const [schema, label, value] of defaultsToCheck()) {
      const findings = newFindings();
      validate(value, { $ref: `#/components/schemas/${schema}` }, '$', findings);
      for (const [where, messages] of Object.entries(findings.errors)) {
        this.note(`fake defaults: ${label} breaks ${schema} at ${where}: ${messages.join(' ')}`);
      }
      for (const note of findings.notes) this.note(`fake defaults: ${label}: ${note}`);
    }
    const operations = new Set(ROUTES.flatMap((route) => [...route.operations.keys()].map((method) => `${method} ${route.template}`)));
    for (const endpoint of operations) if (!HANDLERS[endpoint]) this.note(`the fake has no handler for ${endpoint}`);
    for (const endpoint of Object.keys(HANDLERS)) if (!operations.has(endpoint)) this.note(`handler ${endpoint} is not an operation in the fixture`);
  }
}

export async function startFakeJellyfin(options: FakeJellyfinOptions = {}): Promise<FakeServer> {
  const fake = new FakeServer(options);
  await fake.listen(options.port ?? 0);
  return fake;
}
