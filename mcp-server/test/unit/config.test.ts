import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { ConfigError, loadConfig } from '../../src/config.ts';

const TOKEN = 'a-long-enough-token-1234';

function configError(pattern: RegExp): (error: unknown) => boolean {
  return (error) => error instanceof ConfigError && pattern.test(error.message);
}

test('defaults', () => {
  const config = loadConfig({}, []);
  assert.match(config.version, /^\d+\.\d+\.\d+/);
  assert.deepEqual({ ...config, version: undefined }, {
    version: undefined,
    transport: 'http',
    jellyfinUrl: 'http://localhost:8096',
    jellyfinPublicUrl: undefined,
    apiKey: undefined,
    adminUser: 'admin',
    adminPassword: undefined,
    apiKeyName: 'Jellyfin MCP',
    firstRun: { serverName: undefined, uiCulture: 'en-US', metadataLanguage: 'en', metadataCountry: 'US' },
    host: '0.0.0.0',
    port: 8097,
    authToken: undefined,
    allowUnauthenticated: false,
    allowedOrigins: [],
    stateDir: path.resolve('.jellyfin-mcp-state'),
    snapshotLimit: 200,
    readyTimeoutMs: 25_000,
    requestTimeoutMs: 60_000,
    maxOutputChars: 40_000,
    maxBodyBytes: 8 * 1024 * 1024,
    logLevel: 'info',
  });
});

test('transport', () => {
  assert.equal(loadConfig({}, ['--stdio']).transport, 'stdio');
  assert.equal(loadConfig({ MCP_TRANSPORT: 'STDIO' }, []).transport, 'stdio');
  assert.equal(loadConfig({ MCP_TRANSPORT: 'http' }, []).transport, 'http');
});

test('the auth token must be at least 16 characters', () => {
  assert.throws(() => loadConfig({ MCP_AUTH_TOKEN: 'short' }, []), configError(/at least 16 characters/));
  assert.equal(loadConfig({ MCP_AUTH_TOKEN: `  ${TOKEN}  ` }, []).authToken, TOKEN);
  assert.equal(loadConfig({ MCP_AUTH_TOKEN: '   ' }, []).authToken, undefined, 'blank counts as unset');
});

describe('URLs', () => {
  test('are normalized', () => {
    assert.equal(loadConfig({ JELLYFIN_URL: 'http://jellyfin:8096/' }, []).jellyfinUrl, 'http://jellyfin:8096');
    assert.equal(
      loadConfig({ JELLYFIN_PUBLIC_URL: 'https://media.example.com/jellyfin/?x=1#y' }, []).jellyfinPublicUrl,
      'https://media.example.com/jellyfin',
    );
  });

  test('must be http or https', () => {
    assert.throws(() => loadConfig({ JELLYFIN_URL: 'not a url' }, []), configError(/JELLYFIN_URL must be a URL such as/));
    assert.throws(() => loadConfig({ JELLYFIN_URL: 'ftp://jellyfin' }, []), configError(/must use http or https/));
    assert.throws(() => loadConfig({ JELLYFIN_URL: 'jellyfin:8096' }, []), configError(/must use http or https/));
  });
});

test('numbers must be integers in range', () => {
  assert.equal(loadConfig({ MCP_PORT: '8080' }, []).port, 8080);
  for (const port of ['0', '65536', 'abc', '80.5']) {
    assert.throws(() => loadConfig({ MCP_PORT: port }, []), configError(/MCP_PORT must be an integer between 1 and 65535/), port);
  }
  assert.equal(loadConfig({ MCP_READY_TIMEOUT_SECONDS: '5' }, []).readyTimeoutMs, 5000);
  assert.equal(loadConfig({ JELLYFIN_TIMEOUT_SECONDS: '120' }, []).requestTimeoutMs, 120_000);
  assert.throws(() => loadConfig({ MCP_MAX_OUTPUT_CHARS: '999' }, []), configError(/MCP_MAX_OUTPUT_CHARS/));
});

test('booleans', () => {
  assert.equal(loadConfig({ MCP_ALLOW_UNAUTHENTICATED: 'YES' }, []).allowUnauthenticated, true);
  assert.equal(loadConfig({ MCP_ALLOW_UNAUTHENTICATED: '1' }, []).allowUnauthenticated, true);
  assert.equal(loadConfig({ MCP_ALLOW_UNAUTHENTICATED: 'off' }, []).allowUnauthenticated, false);
  assert.throws(() => loadConfig({ MCP_ALLOW_UNAUTHENTICATED: 'maybe' }, []), configError(/must be true or false/));
});

test('allowed origins are split and trimmed', () => {
  assert.deepEqual(loadConfig({ MCP_ALLOWED_ORIGINS: 'https://a.example/, http://b.example:3000 ,,' }, []).allowedOrigins, [
    'https://a.example',
    'http://b.example:3000',
  ]);
});

test('other settings', () => {
  const config = loadConfig(
    {
      JELLYFIN_ADMIN_USER: '   ',
      JELLYFIN_SERVER_NAME: 'Home',
      JELLYFIN_METADATA_LANGUAGE: 'de',
      JELLYFIN_METADATA_COUNTRY: 'DE',
      MCP_STATE_DIR: 'state-here',
      MCP_LOG_LEVEL: 'debug',
    },
    [],
  );
  assert.equal(config.adminUser, 'admin', 'blank counts as unset');
  assert.deepEqual(config.firstRun, { serverName: 'Home', uiCulture: 'en-US', metadataLanguage: 'de', metadataCountry: 'DE' });
  assert.equal(config.stateDir, path.resolve('state-here'));
  assert.equal(config.logLevel, 'debug');
});

test('variables docker-compose.yml passes through empty count as unset', () => {
  // The compose file forwards optional settings as ${NAME:-}, so unset stack variables arrive as "".
  const empty = Object.fromEntries(
    [
      'JELLYFIN_ADMIN_PASSWORD', 'JELLYFIN_API_KEY', 'JELLYFIN_SERVER_NAME', 'JELLYFIN_PUBLIC_URL', 'MCP_ALLOWED_ORIGINS',
      'MCP_API_KEY_NAME', 'MCP_SNAPSHOT_LIMIT', 'MCP_MAX_OUTPUT_CHARS', 'MCP_MAX_BODY_BYTES', 'MCP_READY_TIMEOUT_SECONDS',
      'JELLYFIN_TIMEOUT_SECONDS',
    ].map((name) => [name, '']),
  );
  assert.deepEqual(loadConfig(empty, []), loadConfig({}, []));
});

describe('_FILE secrets', () => {
  let dir = '';
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'jellyfin-mcp-config-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('are read from the file', async () => {
    const file = path.join(dir, 'password');
    await writeFile(file, 'from-file-secret\n');
    assert.equal(loadConfig({ JELLYFIN_ADMIN_PASSWORD_FILE: file }, []).adminPassword, 'from-file-secret');
    assert.equal(
      loadConfig({ JELLYFIN_ADMIN_PASSWORD: 'direct', JELLYFIN_ADMIN_PASSWORD_FILE: file }, []).adminPassword,
      'direct',
      'the variable itself wins',
    );
  });

  test('an empty file counts as unset, a missing one is an error', async () => {
    const empty = path.join(dir, 'empty');
    await writeFile(empty, '\n');
    assert.equal(loadConfig({ JELLYFIN_API_KEY_FILE: empty }, []).apiKey, undefined);
    assert.throws(
      () => loadConfig({ JELLYFIN_API_KEY_FILE: path.join(dir, 'missing') }, []),
      configError(/Cannot read JELLYFIN_API_KEY_FILE/),
    );
  });

  test('the token minimum applies to tokens from files too', async () => {
    const file = path.join(dir, 'token');
    await writeFile(file, 'short');
    assert.throws(() => loadConfig({ MCP_AUTH_TOKEN_FILE: file }, []), configError(/at least 16 characters/));
  });
});
