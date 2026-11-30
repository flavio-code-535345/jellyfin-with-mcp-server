// Records the fake Jellyfin stores, the errors its handlers throw, and small helpers. The
// errors reproduce how Jellyfin 12.4 answers: ExceptionMiddleware for thrown .NET exceptions,
// MVC results for BadRequest("…") / NotFound() / Forbid(), and ModelState validation errors.

import { createHash, randomBytes } from 'node:crypto';
import type { Obj } from './schema.ts';

export interface FakeUser {
  Id: string;
  Name: string;
  /** Plain text; '' means the user has no password. */
  Password: string;
  Policy: Obj;
  Configuration: Obj;
  DateCreated: string;
  LastLoginDate?: string;
  LastActivityDate?: string;
}

/** A signed-in session: Jellyfin stores user tokens as devices. */
export interface FakeDevice {
  AccessToken: string;
  UserId: string;
  DeviceId: string;
  DeviceName: string;
  AppName: string;
  AppVersion: string;
  DateCreated: string;
  DateLastActivity: string;
}

export interface FakeApiKey {
  AccessToken: string;
  Name: string;
  DateCreated: string;
  DateLastActivity: string;
}

export interface FakeLibrary {
  Name: string;
  /** A CollectionTypeOptions value; absent for libraries without a type. */
  CollectionType?: string;
  /** The .mblink shortcuts, in creation order (duplicates allowed, as in Jellyfin). */
  Locations: string[];
  LibraryOptions: Obj;
  /** Id of the CollectionFolder item, set when Jellyfin validates the library folders. */
  ItemId?: string;
  DateCreated: string;
}

/** A media item found by a scan. Metadata fields use BaseItemDto names. */
export type FakeItem = Obj & {
  Id: string;
  Type: string;
  Name: string;
  Path: string;
  ParentId: string;
  DateCreated: string;
};

export interface FakeTask {
  Id: string;
  Key: string;
  Name: string;
  Category: string;
  Description: string;
  IsHidden: boolean;
  Triggers: Obj[];
  LastExecutionResult?: Obj;
}

export interface FakePlugin {
  Id: string;
  Name: string;
  Version: string;
  Description: string;
  /** Compiled into Jellyfin: cannot be disabled, enabled or uninstalled. */
  Bundled: boolean;
  CanUninstall: boolean;
  HasImage: boolean;
  Status: string;
  /** Whether the running server has the plugin's assembly loaded. */
  Loaded: boolean;
  ConfigurationFileName?: string;
  Configuration?: Obj;
  Defaults?: Obj;
}

export interface FakeActivity {
  Id: number;
  Name: string;
  Overview?: string;
  ShortOverview?: string;
  Type: string;
  ItemId?: string;
  Date: string;
  UserId: string;
  Severity: string;
}

/** Everything a backup restores; runtime state (tasks running, logs, files) lives elsewhere. */
export interface FakeDb {
  config: Obj;
  named: Record<string, Obj>;
  users: FakeUser[];
  devices: FakeDevice[];
  apiKeys: FakeApiKey[];
  libraries: FakeLibrary[];
  items: FakeItem[];
  plugins: FakePlugin[];
  tasks: FakeTask[];
  activity: FakeActivity[];
  nextActivityId: number;
}

// ---------------------------------------------------------------------------------------------
// Errors

/** .NET exceptions and how Jellyfin's ExceptionMiddleware answers them. */
export const EXCEPTIONS = {
  ArgumentException: { status: 400, type: 'System.ArgumentException', quiet: false },
  ArgumentNullException: { status: 400, type: 'System.ArgumentNullException', quiet: false },
  FormatException: { status: 500, type: 'System.FormatException', quiet: false },
  FileNotFoundException: { status: 404, type: 'System.IO.FileNotFoundException', quiet: true },
  DirectoryNotFoundException: { status: 404, type: 'System.IO.DirectoryNotFoundException', quiet: true },
  IOException: { status: 500, type: 'System.IO.IOException', quiet: true },
  ResourceNotFoundException: { status: 404, type: 'MediaBrowser.Common.Extensions.ResourceNotFoundException', quiet: false },
  AuthenticationException: { status: 401, type: 'System.Security.Authentication.AuthenticationException', quiet: true },
  SecurityException: { status: 403, type: 'System.Security.SecurityException', quiet: true },
  InvalidOperationException: { status: 500, type: 'System.InvalidOperationException', quiet: false },
  NullReferenceException: { status: 500, type: 'System.NullReferenceException', quiet: false },
  JsonException: { status: 500, type: 'System.Text.Json.JsonException', quiet: false },
} as const;

export type ExceptionName = keyof typeof EXCEPTIONS;

/**
 * How the response looks:
 * - exception: text/plain "Error processing request." plus a log entry (ExceptionMiddleware);
 * - json: a JSON string body, from BadRequest("…"), NotFound("…"), Conflict("…") or StatusCode(n, "…");
 * - problem: ProblemDetails, from NotFound() and friends;
 * - validation: ValidationProblemDetails with `errors`;
 * - empty: no body, from Forbid() or the authorization handlers.
 */
export type ErrorKind = 'exception' | 'json' | 'problem' | 'validation' | 'empty';

export class FakeError extends Error {
  readonly status: number;
  readonly kind: ErrorKind;
  readonly exception: ExceptionName | undefined;
  readonly errors: Record<string, string[]> | undefined;

  constructor(
    status: number,
    kind: ErrorKind,
    message: string,
    extra: { exception?: ExceptionName; errors?: Record<string, string[]> } = {},
  ) {
    super(message);
    this.name = 'FakeError';
    this.status = status;
    this.kind = kind;
    this.exception = extra.exception;
    this.errors = extra.errors;
  }
}

export function thrown(name: ExceptionName, message: string): FakeError {
  return new FakeError(EXCEPTIONS[name].status, 'exception', message, { exception: name });
}

/** ArgumentNullException as .NET words it. */
export function argNull(parameter: string): FakeError {
  return thrown('ArgumentNullException', `Value cannot be null. (Parameter '${parameter}')`);
}

/** ArgumentException.ThrowIfNullOrWhiteSpace. */
export function requireText(value: unknown, parameter: string): string {
  if (value === undefined || value === null) throw argNull(parameter);
  const text = String(value);
  if (text.trim() === '') {
    throw thrown(
      'ArgumentException',
      `The value cannot be an empty string or composed entirely of whitespace. (Parameter '${parameter}')`,
    );
  }
  return text;
}

export function jsonError(status: number, message: string): FakeError {
  return new FakeError(status, 'json', message);
}

export function notFound(): FakeError {
  return new FakeError(404, 'problem', 'Not Found');
}

export function forbid(): FakeError {
  return new FakeError(403, 'empty', 'Forbidden');
}

export function validationError(errors: Record<string, string[]>): FakeError {
  return new FakeError(400, 'validation', 'One or more validation errors occurred.', { errors });
}

/** A handler result sent as is (status, body and content type). */
export class Raw {
  readonly status: number;
  readonly body: string;
  readonly type: string;

  constructor(status: number, body: string, type: string) {
    this.status = status;
    this.body = body;
    this.type = type;
  }
}

// ---------------------------------------------------------------------------------------------
// Helpers

export function md5(text: string): string {
  return createHash('md5').update(text).digest('hex');
}

export function newHex(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}

export function nowIso(): string {
  return new Date().toISOString();
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** Serilog's {Timestamp:yyyy-MM-dd HH:mm:ss.fff zzz} for a UTC clock. */
export function logStamp(date: Date): string {
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)} +00:00`
  );
}

/** Jellyfin's daily log file name. */
export function logName(date: Date): string {
  return `log_${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}.log`;
}

/** yyyyMMddHHmmss, as in backup archive names. */
export function compactStamp(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

export function byName<T extends { Name: string }>(a: T, b: T): number {
  return a.Name.localeCompare(b.Name, 'en', { sensitivity: 'base' }) || a.Name.localeCompare(b.Name);
}
