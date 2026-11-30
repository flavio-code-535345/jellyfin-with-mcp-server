import { readFileSync } from 'node:fs';
import path from 'node:path';

export type Transport = 'http' | 'stdio';

export interface FirstRunSettings {
  serverName: string | undefined;
  uiCulture: string;
  metadataLanguage: string;
  metadataCountry: string;
}

export interface Config {
  version: string;
  transport: Transport;
  /** Base URL the MCP server uses to reach Jellyfin, e.g. http://jellyfin:8096 */
  jellyfinUrl: string;
  /** URL people use to open Jellyfin, used only for links in tool output. */
  jellyfinPublicUrl: string | undefined;
  apiKey: string | undefined;
  adminUser: string;
  adminPassword: string | undefined;
  /** App name of the API key the MCP server creates for itself. */
  apiKeyName: string;
  firstRun: FirstRunSettings;
  host: string;
  port: number;
  authToken: string | undefined;
  allowUnauthenticated: boolean;
  allowedOrigins: string[];
  stateDir: string;
  snapshotLimit: number;
  readyTimeoutMs: number;
  requestTimeoutMs: number;
  maxOutputChars: number;
  maxBodyBytes: number;
  logLevel: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function packageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Reads NAME, or the contents of the file named by NAME_FILE (Docker secrets). */
function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  if (value) return value;
  const file = env[`${name}_FILE`]?.trim();
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim() || undefined;
    } catch (error) {
      throw new ConfigError(`Cannot read ${name}_FILE (${file}): ${(error as Error).message}`);
    }
  }
  return undefined;
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = readEnv(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return value;
}

function readBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = readEnv(env, name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new ConfigError(`${name} must be true or false (got "${raw}")`);
}

function readUrl(env: NodeJS.ProcessEnv, name: string, fallback?: string): string | undefined {
  const raw = readEnv(env, name) ?? fallback;
  if (raw === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be a URL such as http://jellyfin:8096 (got "${raw}")`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${name} must use http or https (got "${raw}")`);
  }
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/+$/, '');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): Config {
  const read = (name: string): string | undefined => readEnv(env, name);
  const transport: Transport =
    argv.includes('--stdio') || read('MCP_TRANSPORT')?.toLowerCase() === 'stdio' ? 'stdio' : 'http';
  const authToken = read('MCP_AUTH_TOKEN');
  // The token grants full control of Jellyfin, so refuse ones that are easy to guess.
  if (authToken !== undefined && authToken.length < 16) {
    throw new ConfigError('MCP_AUTH_TOKEN must be at least 16 characters; generate one with: openssl rand -hex 32');
  }

  return {
    version: packageVersion(),
    transport,
    jellyfinUrl: readUrl(env, 'JELLYFIN_URL', 'http://localhost:8096') as string,
    jellyfinPublicUrl: readUrl(env, 'JELLYFIN_PUBLIC_URL'),
    apiKey: read('JELLYFIN_API_KEY'),
    adminUser: read('JELLYFIN_ADMIN_USER') ?? 'admin',
    adminPassword: read('JELLYFIN_ADMIN_PASSWORD'),
    apiKeyName: read('MCP_API_KEY_NAME') ?? 'Jellyfin MCP',
    firstRun: {
      serverName: read('JELLYFIN_SERVER_NAME'),
      uiCulture: read('JELLYFIN_UI_CULTURE') ?? 'en-US',
      metadataLanguage: read('JELLYFIN_METADATA_LANGUAGE') ?? 'en',
      metadataCountry: read('JELLYFIN_METADATA_COUNTRY') ?? 'US',
    },
    host: read('MCP_HOST') ?? '0.0.0.0',
    port: readInt(env, 'MCP_PORT', 8097, 1, 65535),
    authToken,
    allowUnauthenticated: readBool(env, 'MCP_ALLOW_UNAUTHENTICATED', false),
    allowedOrigins: (read('MCP_ALLOWED_ORIGINS') ?? '')
      .split(',')
      .map((origin) => origin.trim().replace(/\/+$/, ''))
      .filter(Boolean),
    stateDir: path.resolve(read('MCP_STATE_DIR') ?? '.jellyfin-mcp-state'),
    snapshotLimit: readInt(env, 'MCP_SNAPSHOT_LIMIT', 200, 1, 100_000),
    readyTimeoutMs: readInt(env, 'MCP_READY_TIMEOUT_SECONDS', 25, 1, 3600) * 1000,
    requestTimeoutMs: readInt(env, 'JELLYFIN_TIMEOUT_SECONDS', 60, 1, 3600) * 1000,
    maxOutputChars: readInt(env, 'MCP_MAX_OUTPUT_CHARS', 40_000, 1000, 2_000_000),
    maxBodyBytes: readInt(env, 'MCP_MAX_BODY_BYTES', 8 * 1024 * 1024, 1024, 256 * 1024 * 1024),
    logLevel: read('MCP_LOG_LEVEL') ?? 'info',
  };
}
