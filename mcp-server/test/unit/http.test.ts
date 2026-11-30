import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadConfig } from '../../src/config.ts';
import { authorize, bearerMatches, isLoopback, originAllowed } from '../../src/http.ts';

const TOKEN = 'secret-token-1234567';

type Request = Parameters<typeof authorize>[1];

function request(remoteAddress: string | undefined, headers: Record<string, string>): Request {
  return { headers, socket: { remoteAddress } } as unknown as Request;
}

test('isLoopback', () => {
  for (const address of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopback(address), true, address);
  for (const address of ['10.0.0.1', '::ffff:10.0.0.1', '172.17.0.1', '', undefined]) assert.equal(isLoopback(address), false, String(address));
});

test('bearerMatches', () => {
  assert.equal(bearerMatches(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(bearerMatches(`bearer   ${TOKEN}  `, TOKEN), true);
  assert.equal(bearerMatches('Bearer wrong-token-1234567', TOKEN), false);
  assert.equal(bearerMatches(`Bearer ${TOKEN}x`, TOKEN), false);
  assert.equal(bearerMatches(`Basic ${TOKEN}`, TOKEN), false);
  assert.equal(bearerMatches(`Bearer ${TOKEN} extra`, TOKEN), false);
  assert.equal(bearerMatches('Bearer ', TOKEN), false);
  assert.equal(bearerMatches(undefined, TOKEN), false);
});

describe('authorize', () => {
  test('with a token, every client needs it', () => {
    const config = loadConfig({ MCP_AUTH_TOKEN: TOKEN }, []);
    assert.deepEqual(authorize(config, request('192.168.1.5', { authorization: `Bearer ${TOKEN}`, host: 'nas:8097' })), { ok: true });
    const refused = authorize(config, request('127.0.0.1', { host: 'localhost:8097' }));
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? '' : refused.message, /Missing or wrong bearer token/);
    assert.equal(authorize(config, request('127.0.0.1', { authorization: 'Bearer nope', host: 'localhost' })).ok, false);
  });

  test('without a token, only local clients that use a local host name', () => {
    const config = loadConfig({}, []);
    for (const host of ['localhost:8097', '127.0.0.1:8097', '[::1]:8097', 'LOCALHOST']) {
      assert.deepEqual(authorize(config, request('127.0.0.1', { host })), { ok: true }, host);
    }
    // A web page that rebinds its own name to 127.0.0.1 still sends its name as Host.
    assert.equal(authorize(config, request('127.0.0.1', { host: 'evil.example:8097' })).ok, false);
    assert.equal(authorize(config, request('127.0.0.1', {})).ok, false);
    const remote = authorize(config, request('192.168.1.5', { host: 'localhost:8097' }));
    assert.equal(remote.ok, false);
    assert.match(remote.ok ? '' : remote.message, /MCP_AUTH_TOKEN is not set/);
  });

  test('MCP_ALLOW_UNAUTHENTICATED lets everyone in', () => {
    const config = loadConfig({ MCP_ALLOW_UNAUTHENTICATED: 'true' }, []);
    assert.deepEqual(authorize(config, request('192.168.1.5', { host: 'nas:8097' })), { ok: true });
  });
});

test('originAllowed', () => {
  const none = loadConfig({}, []);
  assert.equal(originAllowed(none, undefined), true, 'clients that are not browsers send no Origin');
  assert.equal(originAllowed(none, 'https://evil.example'), false);
  const listed = loadConfig({ MCP_ALLOWED_ORIGINS: 'https://app.example' }, []);
  assert.equal(originAllowed(listed, 'https://app.example/'), true);
  assert.equal(originAllowed(listed, 'https://other.example'), false);
  const any = loadConfig({ MCP_ALLOWED_ORIGINS: '*' }, []);
  assert.equal(originAllowed(any, 'https://anything.example'), true);
});
