// How tool results and errors reach the model: token masking, truncation and error hints.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { describeErrorBody, JellyfinHttpError, JellyfinUnreachableError } from '../../src/jellyfin-client.ts';
import { defineTool, formatError, formatResult, rawResult, summarizeTaskResult } from '../../src/tools/common.ts';
import { redactDeep } from '../../src/util.ts';

const TOKEN = '0123456789abcdef0123456789abcdef';

function text(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

test('redactDeep masks access tokens at any depth', () => {
  const input = {
    AccessToken: TOKEN,
    Sessions: [{ access_token: TOKEN, accesstoken: 'short' }],
    Nested: { Deeper: { ACCESSTOKEN: TOKEN, Token: TOKEN, AccessToken: 42 } },
    Name: 'kept',
  };
  assert.deepEqual(redactDeep(input), {
    AccessToken: '0123…cdef',
    Sessions: [{ access_token: '0123…cdef', accesstoken: '****' }],
    Nested: { Deeper: { ACCESSTOKEN: '0123…cdef', Token: TOKEN, AccessToken: 42 } },
    Name: 'kept',
  });
  assert.equal(input.AccessToken, TOKEN, 'the input is not changed');
  assert.equal(redactDeep('plain'), 'plain');
});

describe('formatResult', () => {
  test('shows JSON, plain text and "ok" for nothing', () => {
    assert.deepEqual(formatResult({ a: 1 }, 1000), { content: [{ type: 'text', text: '{\n  "a": 1\n}' }] });
    assert.equal(text(formatResult('plain text', 1000)), 'plain text');
    assert.equal(text(formatResult(undefined, 1000)), '{\n  "ok": true\n}');
    assert.equal(text(formatResult(null, 1000)), 'null');
  });

  test('masks tokens and cuts long output', () => {
    assert.equal(text(formatResult([{ AccessToken: TOKEN }], 1000)).includes(TOKEN), false);
    const long = text(formatResult({ text: 'x'.repeat(5000) }, 1000));
    assert.ok(long.startsWith('{\n  "text": "xxx'));
    assert.match(long, /\n… \[output truncated: showing 1000 of 5\d{3} characters\. Narrow it with select/);
    assert.equal(long.indexOf('\n…'), 1000);
  });

  test('passes raw results through', () => {
    const image: CallToolResult = { content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }] };
    assert.equal(formatResult(rawResult(image), 10), image);
  });
});

describe('formatError', () => {
  const httpError = (status: number, statusText = '', detail = ''): JellyfinHttpError =>
    new JellyfinHttpError('GET', '/Items/abc', status, statusText, detail);

  test('explains HTTP errors with a hint', () => {
    const result = formatError(httpError(404, 'Not Found'));
    assert.equal(result.isError, true);
    assert.equal(
      text(result),
      'Jellyfin returned 404 Not Found for GET /Items/abc\nHint: Not found: check the id or path. search_items finds items, api_search finds endpoints.',
    );
    assert.match(text(formatError(httpError(400, 'Bad Request', 'Name is required'), 'Value cannot be null')), /: Name is required\nJellyfin logged: Value cannot be null\nHint: Jellyfin rejected the request as invalid/);
    assert.equal(text(formatError(httpError(418))), 'Jellyfin returned 418 for GET /Items/abc');
  });

  test('server errors show what Jellyfin logged, or point to the log', () => {
    const logged = text(formatError(httpError(500, 'Internal Server Error', 'Error processing request.'), 'System.IO.IOException: Disk full'));
    assert.equal(
      logged,
      'Jellyfin returned 500 Internal Server Error for GET /Items/abc: Error processing request.\nJellyfin logged: System.IO.IOException: Disk full',
    );
    for (const status of [500, 502]) {
      assert.match(text(formatError(httpError(status))), /\nHint: Jellyfin hit an internal error; read_log with minLevel "error" shows the details\.$/);
    }
    assert.match(text(formatError(httpError(503))), /\nHint: Jellyfin is starting up or busy/);
  });

  test('other errors', () => {
    assert.equal(
      text(formatError(new JellyfinUnreachableError('Cannot reach Jellyfin at http://jellyfin:8096 (ECONNREFUSED)'))),
      'Cannot reach Jellyfin at http://jellyfin:8096 (ECONNREFUSED)\nHint: Jellyfin may be restarting or stopped; server_status shows the connection state.',
    );
    assert.equal(text(formatError(new Error('Library "Films" not found'))), 'Library "Films" not found');
    assert.equal(text(formatError('plain failure')), 'plain failure');
  });
});

test('JellyfinHttpError messages', () => {
  const error = new JellyfinHttpError('POST', '/Library/VirtualFolders', 400, 'Bad Request', 'Name is required');
  assert.equal(error.message, 'Jellyfin returned 400 Bad Request for POST /Library/VirtualFolders: Name is required');
  assert.equal(error.name, 'JellyfinHttpError');
  assert.ok(Math.abs(error.at - Date.now()) < 5000);
  assert.equal(new JellyfinHttpError('GET', '/x', 500, '', '').message, 'Jellyfin returned 500 for GET /x');
});

test('describeErrorBody', () => {
  assert.equal(describeErrorBody('  Error processing\n  request.  '), 'Error processing request.');
  assert.equal(describeErrorBody('x'.repeat(700)).length, 600);
  assert.equal(
    describeErrorBody({
      type: 'https://tools.ietf.org/html/rfc9110#section-15.5.1',
      title: 'One or more validation errors occurred.',
      status: 400,
      errors: { Name: ['The Name field is required.'], Paths: ['Too short.', 'Not absolute.'] },
    }),
    'One or more validation errors occurred. — Name: The Name field is required. — Paths: Too short.; Not absolute.',
  );
  assert.equal(describeErrorBody({ Message: 'Same', message: 'Same' }), 'Same');
  assert.equal(describeErrorBody({ code: 7 }), '{"code":7}');
  assert.equal(describeErrorBody(undefined), '');
  assert.equal(describeErrorBody(42), '');
});

test('defineTool fills in the annotations', () => {
  const base = { name: 'x_tool', title: 'X', description: 'Does x.', input: {}, run: async (): Promise<unknown> => undefined };
  const plain = defineTool(base);
  assert.deepEqual([plain.readOnly, plain.destructive, plain.idempotent], [false, false, false]);
  const reader = defineTool({ ...base, readOnly: true });
  assert.deepEqual([reader.readOnly, reader.destructive, reader.idempotent], [true, false, true]);
  const setter = defineTool({ ...base, idempotent: true });
  assert.deepEqual([setter.readOnly, setter.destructive, setter.idempotent], [false, false, true]);
  const deleter = defineTool({ ...base, destructive: true });
  assert.deepEqual([deleter.readOnly, deleter.destructive, deleter.idempotent], [false, true, false]);
});

test('summarizeTaskResult', () => {
  assert.equal(summarizeTaskResult(undefined), undefined);
  assert.equal(summarizeTaskResult(null), undefined);
  assert.deepEqual(
    summarizeTaskResult({ Status: 'Completed', StartTimeUtc: '2026-11-30T10:00:00Z', EndTimeUtc: '2026-11-30T10:01:30Z', ErrorMessage: null }),
    { status: 'Completed', started: '2026-11-30T10:00:00Z', ended: '2026-11-30T10:01:30Z', durationSeconds: 90 },
  );
  const failed = summarizeTaskResult({ Status: 'Failed', ErrorMessage: 'Boom', LongErrorMessage: 'y'.repeat(3000) });
  assert.equal(failed?.error, 'Boom');
  assert.equal((failed?.details as string).length, 2000);
  assert.equal('durationSeconds' in (failed ?? {}), false);
});
