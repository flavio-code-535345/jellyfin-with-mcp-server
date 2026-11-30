import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { byNewest, findRequestError, newestServerLog, parseLogEntries } from '../../src/jellyfin-log.ts';

const MIDDLEWARE = 'Jellyfin.Api.Middleware.ExceptionMiddleware';

describe('parseLogEntries', () => {
  test('keeps continuation lines with their entry', () => {
    const text = [
      '[2026-11-30 10:00:00.123 +01:00] [INF] [1] Main: Jellyfin started',
      '[2026-11-30 10:00:01.000 +01:00] [ERR] [42] Some.Source: Boom',
      'System.Exception: Boom',
      '   at Foo.Bar()',
      '',
      '[2026-11-30 10:00:02.000 +01:00] [WRN] [7] Other: Careful',
      '',
    ].join('\n');
    const { entries, structured } = parseLogEntries(text);
    assert.equal(structured, true);
    assert.deepEqual(
      entries.map((entry) => entry.level),
      ['INF', 'ERR', 'WRN'],
    );
    assert.equal(entries[1]?.text, '[2026-11-30 10:00:01.000 +01:00] [ERR] [42] Some.Source: Boom\nSystem.Exception: Boom\n   at Foo.Bar()');
    assert.equal(entries[2]?.text, '[2026-11-30 10:00:02.000 +01:00] [WRN] [7] Other: Careful');
  });

  test('handles Windows line endings', () => {
    const { entries } = parseLogEntries('[2026-11-30 10:00:00.000 +00:00] [ERR] [1] X: a\r\nmore\r\n');
    assert.deepEqual(entries, [{ level: 'ERR', text: '[2026-11-30 10:00:00.000 +00:00] [ERR] [1] X: a\nmore' }]);
  });

  test('returns unstructured text line by line', () => {
    const { entries, structured } = parseLogEntries('plain line\n\nanother\n');
    assert.equal(structured, false);
    assert.deepEqual(entries, [
      { level: undefined, text: 'plain line' },
      { level: undefined, text: 'another' },
    ]);
  });
});

test('newestServerLog picks the newest log_ file, not FFmpeg or upgrade logs', () => {
  const files = [
    { Name: 'FFmpeg.Transcode-2026-11-30_12-00-00.log', DateModified: '2026-11-30T12:00:00Z' },
    { Name: 'log_20261129.log', DateModified: '2026-11-29T23:59:00Z' },
    { Name: 'log_20261130.log', DateModified: '2026-11-30T11:00:00Z' },
    { Name: 'upgrade-12.4.0.log', DateModified: '2026-11-30T13:00:00Z' },
  ];
  assert.equal(newestServerLog(files)?.Name, 'log_20261130.log');
  assert.equal(newestServerLog([]), undefined);
  assert.deepEqual(
    [{ Name: 'log_a' }, { Name: 'log_b' }].sort(byNewest).map((file) => file.Name),
    ['log_b', 'log_a'],
    'without dates the later name comes first',
  );
});

describe('findRequestError', () => {
  const log = [
    `[2026-11-30 10:00:03.000 +01:00] [ERR] [12] ${MIDDLEWARE}: Error processing request: "The media collection X does not exist". URL "DELETE" "/Library/VirtualFolders/Paths".`,
    `[2026-11-30 10:00:04.000 +01:00] [ERR] [12] ${MIDDLEWARE}: Error processing request. URL "POST" "/System/Configuration/branding".`,
    'System.InvalidOperationException: Something broke',
    ' ---> System.IO.IOException: Disk full',
    '   at Foo.Bar() in /src/Foo.cs:line 10',
    '   --- End of inner exception stack trace ---',
    '   at Baz.Qux()',
    `[2026-11-30 10:00:05.000 +01:00] [ERR] [12] ${MIDDLEWARE}: Error processing request. URL "POST" "/System/Configuration/My Key".`,
    'System.ArgumentException: Bad key',
    '[2026-11-30 10:00:06.000 +01:00] [INF] [3] Other: Unrelated',
  ].join('\n');

  test('returns the message of the quiet form', () => {
    assert.equal(findRequestError(log, 'DELETE', '/Library/VirtualFolders/Paths'), 'The media collection X does not exist');
  });

  test('returns the exception lines without the stack trace', () => {
    assert.equal(
      findRequestError(log, 'POST', '/System/Configuration/branding'),
      'System.InvalidOperationException: Something broke ---> System.IO.IOException: Disk full',
    );
  });

  test('matches the path loosely: case, query, trailing slash and percent-encoding', () => {
    assert.match(findRequestError(log, 'post', '/system/configuration/Branding/?x=1') ?? '', /Something broke/);
    assert.equal(findRequestError(log, 'POST', '/System/Configuration/My%20Key'), 'System.ArgumentException: Bad key');
  });

  test('needs the same method', () => {
    assert.equal(findRequestError(log, 'GET', '/System/Configuration/branding'), undefined);
    assert.equal(findRequestError(log, 'POST', '/System/Configuration'), undefined);
  });

  test('ignores entries older than since', () => {
    // 10:00:04 +01:00 is 09:00:04 UTC.
    assert.equal(findRequestError(log, 'POST', '/System/Configuration/branding', { since: Date.parse('2026-11-30T09:30:00Z') }), undefined);
    assert.match(findRequestError(log, 'POST', '/System/Configuration/branding', { since: Date.parse('2026-11-30T08:59:00Z') }) ?? '', /Something broke/);
    const compactOffset = `[2026-11-30 10:00:04.000 +0100] [ERR] [1] ${MIDDLEWARE}: Error processing request: "Old". URL "GET" "/x".`;
    assert.equal(findRequestError(compactOffset, 'GET', '/x', { since: Date.parse('2026-11-30T09:30:00Z') }), undefined);
    assert.equal(findRequestError(compactOffset, 'GET', '/x', { since: Date.parse('2026-11-30T08:30:00Z') }), 'Old');
  });

  test('takes the newest matching entry and shortens long details', () => {
    const twice = [
      `[2026-11-30 10:00:00.000 +00:00] [ERR] [1] ${MIDDLEWARE}: Error processing request: "First". URL "GET" "/x".`,
      `[2026-11-30 10:00:01.000 +00:00] [ERR] [1] ${MIDDLEWARE}: Error processing request: "Second". URL "GET" "/x".`,
    ].join('\n');
    assert.equal(findRequestError(twice, 'GET', '/x'), 'Second');
    assert.equal(findRequestError(twice, 'GET', '/x', { maxChars: 3 }), 'Sec…');
  });

  test('reads the unquoted console format and gives up on empty details', () => {
    const unquoted = `[2026-11-30 10:00:00.000 +00:00] [ERR] [1] ${MIDDLEWARE}: Error processing request. URL POST /Items/abc.\nSystem.Exception: Nope`;
    assert.equal(findRequestError(unquoted, 'POST', '/Items/abc'), 'System.Exception: Nope');
    const bare = `[2026-11-30 10:00:00.000 +00:00] [ERR] [1] ${MIDDLEWARE}: Error processing request. URL "GET" "/y".`;
    assert.equal(findRequestError(bare, 'GET', '/y'), undefined);
  });
});
