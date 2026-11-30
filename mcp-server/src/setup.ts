// Connecting to Jellyfin: finds working credentials and, on a fresh install, runs the
// setup wizard (creates the admin account and finishes the wizard) so the stack works
// with no manual steps.
//
// Order: JELLYFIN_API_KEY → the API key saved in the state volume → admin login, which
// reuses or creates an API key named MCP_API_KEY_NAME and saves it.

import type { Config } from './config.ts';
import {
  describeErrorBody,
  JellyfinHttpError,
  type JellyfinClient,
  type JellyfinResponse,
} from './jellyfin-client.ts';
import type {
  AuthenticationInfo,
  AuthenticationResult,
  PublicSystemInfo,
  QueryResult,
  SystemInfo,
  UserDto,
} from './jellyfin-types.ts';
import { log } from './log.ts';
import type { StateStore } from './state-store.ts';
import { maskSecret } from './util.ts';

export const API_KEY_FILE = 'api-key';

export class SetupError extends Error {
  /** False when retrying cannot help (wrong credentials) or could lock the account. */
  readonly retryable: boolean;

  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'SetupError';
    this.retryable = retryable;
  }
}

export type AuthMode = 'env-api-key' | 'saved-api-key' | 'admin-login';

export interface AuthInfo {
  mode: AuthMode;
  keyHint: string;
  userId: string;
  userName: string;
  serverId: string | undefined;
  serverName: string | undefined;
  version: string | undefined;
}

export interface BootstrapResult {
  auth: AuthInfo;
  token: string;
}

function fail(method: string, path: string, response: JellyfinResponse): never {
  throw new JellyfinHttpError(method, path, response.status, response.statusText, describeErrorBody(response.data));
}

async function publicInfo(client: JellyfinClient): Promise<PublicSystemInfo> {
  const response = await client.send<PublicSystemInfo>('GET', '/System/Info/Public', { token: null, timeoutMs: 15_000 });
  if (response.status !== 200) {
    throw new SetupError(`Jellyfin is not ready yet (GET /System/Info/Public returned ${response.status})`, true);
  }
  return response.data ?? {};
}

interface TokenCheck {
  info: SystemInfo;
  users: UserDto[];
}

/**
 * Returns the server info and users when the token works with administrator rights,
 * undefined when Jellyfin rejects it. GET /System/Info alone is not enough: while the setup
 * wizard is pending (after a reset), Jellyfin lets any request through, stale keys included.
 */
async function checkToken(client: JellyfinClient, token: string): Promise<TokenCheck | undefined> {
  const users = await client.send<UserDto[]>('GET', '/Users', { token });
  if (users.status === 401 || users.status === 403) return undefined;
  if (users.status >= 400) fail('GET', '/Users', users);
  const info = await client.send<SystemInfo>('GET', '/System/Info', { token });
  if (info.status === 401 || info.status === 403) return undefined;
  if (info.status >= 400) fail('GET', '/System/Info', info);
  return { info: info.data ?? {}, users: Array.isArray(users.data) ? users.data : [] };
}

function sameName(a: string | undefined, b: string): boolean {
  return a !== undefined && a.toLowerCase() === b.toLowerCase();
}

/** API keys have admin rights but no user; user-scoped endpoints need an admin user's id. */
function pickAdmin(users: UserDto[], preferredName: string): UserDto {
  const admins = users.filter((user) => user.Policy?.IsAdministrator && !user.Policy?.IsDisabled);
  const admin = admins.find((user) => sameName(user.Name, preferredName)) ?? admins[0];
  if (!admin) throw new SetupError('Jellyfin has no enabled administrator account', true);
  return admin;
}

function authInfo(mode: AuthMode, token: string, admin: UserDto, info: SystemInfo): AuthInfo {
  return {
    mode,
    keyHint: maskSecret(token),
    userId: admin.Id,
    userName: admin.Name ?? '',
    serverId: info.Id,
    serverName: info.ServerName,
    version: info.Version,
  };
}

async function createStartupUser(client: JellyfinClient, config: Config): Promise<void> {
  // GET /Startup/User creates the initial user if Jellyfin has not yet (it does so at start-up);
  // the POST then names it and sets its password.
  await client.send('GET', '/Startup/User', { token: null });
  const response = await client.send('POST', '/Startup/User', {
    token: null,
    body: { Name: config.adminUser, Password: config.adminPassword },
  });
  if (response.status === 403) {
    log.info('The setup wizard already created an admin user; signing in with the configured credentials');
    return;
  }
  if (response.status >= 400) fail('POST', '/Startup/User', response);
  log.info(`Created the Jellyfin administrator "${config.adminUser}"`);
}

async function login(client: JellyfinClient, user: string, password: string): Promise<AuthenticationResult> {
  const response = await client.send<AuthenticationResult>('POST', '/Users/AuthenticateByName', {
    token: null,
    body: { Username: user, Pw: password },
  });
  if (response.status === 401 || response.status === 403) {
    throw new SetupError(
      `Jellyfin rejected the login for "${user}". Check JELLYFIN_ADMIN_USER and JELLYFIN_ADMIN_PASSWORD, then restart the MCP container (it does not retry, so the account is not locked out).`,
    );
  }
  if (response.status >= 400) fail('POST', '/Users/AuthenticateByName', response);
  if (!response.data?.AccessToken || !response.data.User?.Id) {
    throw new SetupError('Jellyfin accepted the login but returned no access token', true);
  }
  return response.data;
}

async function finishWizard(client: JellyfinClient, token: string, config: Config): Promise<void> {
  const current = (await client.request<Record<string, unknown>>('GET', '/System/Configuration', { token })).data ?? {};
  const settings: Record<string, unknown> = {
    UICulture: config.firstRun.uiCulture,
    PreferredMetadataLanguage: config.firstRun.metadataLanguage,
    MetadataCountryCode: config.firstRun.metadataCountry,
  };
  if (config.firstRun.serverName) settings.ServerName = config.firstRun.serverName;
  await client.request('POST', '/System/Configuration', { token, body: { ...current, ...settings } });
  await client.request('POST', '/Startup/Complete', { token });
  log.info('Finished the Jellyfin setup wizard', settings);
}

async function obtainApiKey(client: JellyfinClient, token: string, appName: string): Promise<string> {
  const find = async (): Promise<string | undefined> => {
    const keys = (await client.request<QueryResult<AuthenticationInfo>>('GET', '/Auth/Keys', { token })).data?.Items ?? [];
    return keys
      .filter((key) => key.AppName === appName && !key.DateRevoked && key.AccessToken)
      .sort((a, b) => (b.DateCreated ?? '').localeCompare(a.DateCreated ?? ''))[0]?.AccessToken;
  };
  const existing = await find();
  if (existing) {
    log.info(`Reusing the existing Jellyfin API key "${appName}"`);
    return existing;
  }
  await client.request('POST', '/Auth/Keys', { token, query: { app: appName } });
  const created = await find();
  if (!created) throw new SetupError('Jellyfin did not list the API key it just created', true);
  log.info(`Created the Jellyfin API key "${appName}"`);
  return created;
}

export async function bootstrap(
  config: Config,
  client: JellyfinClient,
  state: StateStore,
  options: { ignoreSavedKey?: boolean } = {},
): Promise<BootstrapResult> {
  const pub = await publicInfo(client);

  if (config.apiKey) {
    const check = await checkToken(client, config.apiKey);
    if (!check) {
      throw new SetupError(
        'Jellyfin rejected JELLYFIN_API_KEY (or it lacks administrator rights). Create a key under Dashboard → API Keys, or unset JELLYFIN_API_KEY so the MCP server signs in with JELLYFIN_ADMIN_USER/JELLYFIN_ADMIN_PASSWORD and creates its own.',
        true,
      );
    }
    const admin = pickAdmin(check.users, config.adminUser);
    return { auth: authInfo('env-api-key', config.apiKey, admin, check.info), token: config.apiKey };
  }

  if (!options.ignoreSavedKey) {
    const saved = await state.read(API_KEY_FILE);
    if (saved) {
      const check = await checkToken(client, saved);
      if (check) {
        const admin = pickAdmin(check.users, config.adminUser);
        return { auth: authInfo('saved-api-key', saved, admin, check.info), token: saved };
      }
      log.warn('Jellyfin rejected the saved API key (it was probably revoked or the server was reset); signing in again');
      await state.remove(API_KEY_FILE);
    }
  }

  const wizardPending = pub.StartupWizardCompleted === false;
  if (!config.adminPassword) {
    throw new SetupError(
      wizardPending
        ? 'Jellyfin is not set up yet. Set JELLYFIN_ADMIN_PASSWORD (and optionally JELLYFIN_ADMIN_USER) and restart the MCP container: it then creates the admin account and finishes the setup wizard.'
        : 'No Jellyfin credentials. Set JELLYFIN_ADMIN_USER and JELLYFIN_ADMIN_PASSWORD for an administrator (the MCP server then creates and saves its own API key), or set JELLYFIN_API_KEY, and restart the MCP container.',
    );
  }

  if (wizardPending) await createStartupUser(client, config);

  const session = await login(client, config.adminUser, config.adminPassword);
  const sessionToken = session.AccessToken as string;
  try {
    if (!session.User?.Policy?.IsAdministrator) {
      throw new SetupError(`Jellyfin user "${config.adminUser}" is not an administrator. JELLYFIN_ADMIN_USER must name an admin account.`);
    }
    if (wizardPending) await finishWizard(client, sessionToken, config);
    const key = await obtainApiKey(client, sessionToken, config.apiKeyName);
    const check = await checkToken(client, key);
    if (!check) throw new SetupError('Jellyfin created an API key but then rejected it', true);
    await state.write(API_KEY_FILE, key);
    const admin = session.User as UserDto;
    return { auth: authInfo('admin-login', key, admin, check.info), token: key };
  } finally {
    await client.send('POST', '/Sessions/Logout', { token: sessionToken }).catch(() => undefined);
  }
}
