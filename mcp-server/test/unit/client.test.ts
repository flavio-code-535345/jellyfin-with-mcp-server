import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { JellyfinClient, JellyfinHttpError, JellyfinUnreachableError } from '../../src/jellyfin-client.ts';

const identity = { client: 'Jellyfin MCP', device: 'mcp server', deviceId: 'device-1', version: '0.1.0' };

test('authorizationHeader percent-encodes every value', () => {
  const client = new JellyfinClient({ baseUrl: 'http://jellyfin:8096', identity });
  assert.equal(
    client.authorizationHeader(undefined),
    'MediaBrowser Client="Jellyfin%20MCP", Device="mcp%20server", DeviceId="device-1", Version="0.1.0"',
  );
  assert.match(client.authorizationHeader('to"ken'), /, Version="0\.1\.0", Token="to%22ken"$/);
  client.setDeviceId('device-2');
  assert.match(client.authorizationHeader(null), /DeviceId="device-2"/);
});

test('url joins the base URL, path and query', () => {
  const client = new JellyfinClient({ baseUrl: 'http://jellyfin:8096/jf//', identity });
  assert.equal(client.baseUrl, 'http://jellyfin:8096/jf');
  assert.equal(
    client.url('/Items', { limit: 2, types: ['Movie', 'Series'], skip: undefined, none: null, recursive: false, term: 'a b' }).href,
    'http://jellyfin:8096/jf/Items?limit=2&types=Movie&types=Series&recursive=false&term=a+b',
  );
  assert.throws(() => client.url('Items'), /API paths must start with "\/"/);
});

describe('requests', () => {
  let server: Server;
  let baseUrl = '';
  const seen: Array<{ method: string; url: string; headers: IncomingHttpHeaders; body: string }> = [];
  const last = (): (typeof seen)[number] | undefined => seen[seen.length - 1];

  before(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        body += chunk;
      });
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        switch ((req.url ?? '').split('?')[0]) {
          case '/json':
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end('{"Name":"Jelly"}');
            break;
          case '/empty-json':
            res.writeHead(200, { 'content-type': 'application/json' }).end();
            break;
          case '/broken-json':
            res.writeHead(200, { 'content-type': 'application/json' }).end('{nope');
            break;
          case '/text':
            res.writeHead(200, { 'content-type': 'text/plain' }).end('hello');
            break;
          case '/text-json':
            res.writeHead(200, { 'content-type': 'text/plain' }).end(' [1,2]');
            break;
          case '/no-content':
            res.writeHead(204).end();
            break;
          case '/image':
            res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from([1, 2, 3]));
            break;
          case '/bad':
            res
              .writeHead(400, { 'content-type': 'application/problem+json' })
              .end(JSON.stringify({ title: 'Invalid', status: 400, errors: { Name: ['Required'] } }));
            break;
          case '/boom':
            res.writeHead(500, { 'content-type': 'text/plain' }).end('Error processing request.');
            break;
          case '/redirect':
            res.writeHead(302, { location: 'http://elsewhere.example/' }).end();
            break;
          case '/slow': {
            const timer = setTimeout(() => res.writeHead(200).end('late'), 5000);
            res.on('close', () => clearTimeout(timer));
            break;
          }
          default:
            res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('sends the token, the query and the body', async () => {
    const client = new JellyfinClient({ baseUrl, identity, token: 'secret' });
    const response = await client.send('POST', '/json', { query: { limit: 2 }, body: { a: 1 } });
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { Name: 'Jelly' });
    assert.equal(last()?.url, '/json?limit=2');
    assert.equal(last()?.body, '{"a":1}');
    assert.equal(last()?.headers['content-type'], 'application/json');
    assert.match(last()?.headers.authorization ?? '', /, Token="secret"$/);

    await client.send('GET', '/json', { token: null });
    assert.doesNotMatch(last()?.headers.authorization ?? '', /Token=/);
    await client.send('GET', '/json', { token: 'other' });
    assert.match(last()?.headers.authorization ?? '', /Token="other"/);

    await client.send('POST', '/json', { rawBody: 'aGVsbG8=', contentType: 'image/png', body: { ignored: true } });
    assert.equal(last()?.body, 'aGVsbG8=');
    assert.equal(last()?.headers['content-type'], 'image/png');
  });

  test('reads JSON, text, empty and binary responses', async () => {
    const client = new JellyfinClient({ baseUrl, identity });
    assert.equal((await client.send('GET', '/empty-json')).data, undefined);
    assert.equal((await client.send('GET', '/broken-json')).data, '{nope');
    assert.equal((await client.send('GET', '/text')).data, 'hello');
    assert.deepEqual((await client.send('GET', '/text-json')).data, [1, 2]);
    const empty = await client.send('DELETE', '/no-content');
    assert.equal(empty.status, 204);
    assert.equal(empty.data, undefined);
    const image = await client.send('GET', '/image');
    assert.equal(image.data, undefined);
    assert.equal(image.contentType, 'image/png');
    assert.deepEqual([...(image.bytes ?? [])], [1, 2, 3]);
  });

  test('does not follow redirects', async () => {
    const response = await new JellyfinClient({ baseUrl, identity }).send('GET', '/redirect');
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, 'http://elsewhere.example/');
  });

  test('request() throws JellyfinHttpError for error statuses', async () => {
    const client = new JellyfinClient({ baseUrl, identity });
    await assert.rejects(client.request('POST', '/bad'), (error: unknown) => {
      assert.ok(error instanceof JellyfinHttpError);
      assert.equal(error.status, 400);
      assert.equal(error.message, 'Jellyfin returned 400 Bad Request for POST /bad: Invalid — Name: Required');
      return true;
    });
    await assert.rejects(client.request('GET', '/boom'), { name: 'JellyfinHttpError', status: 500, detail: 'Error processing request.' });
    await assert.rejects(client.request('GET', '/missing'), { status: 404, message: 'Jellyfin returned 404 Not Found for GET /missing' });
    assert.equal((await client.request('GET', '/json')).status, 200);
  });

  test('timeouts and closed ports are JellyfinUnreachableError', async () => {
    const client = new JellyfinClient({ baseUrl, identity });
    await assert.rejects(client.send('GET', '/slow', { timeoutMs: 500 }), (error: unknown) => {
      assert.ok(error instanceof JellyfinUnreachableError);
      assert.equal(error.message, 'Jellyfin did not answer GET /slow within 1s');
      return true;
    });

    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const unreachable = new JellyfinClient({ baseUrl: `http://127.0.0.1:${port}`, identity });
    await assert.rejects(unreachable.send('GET', '/System/Info'), (error: unknown) => {
      assert.ok(error instanceof JellyfinUnreachableError);
      assert.equal(error.message, `Cannot reach Jellyfin at http://127.0.0.1:${port} (ECONNREFUSED)`);
      return true;
    });
  });
});
