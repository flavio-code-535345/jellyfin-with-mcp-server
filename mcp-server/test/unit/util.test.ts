import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  applySelect,
  compact,
  deepEqual,
  diff,
  formatBytes,
  getByKeys,
  getPath,
  maskSecret,
  mergePatch,
  normalizeId,
  redactSecrets,
  selectPath,
  slugify,
  summarizeChanges,
  summarizeValue,
  TICKS_PER_SECOND,
  ticksToMinutes,
  toJsonText,
  truncateString,
  truncateText,
} from '../../src/util.ts';

const TOKEN = '0123456789abcdef0123456789abcdef';

describe('mergePatch', () => {
  test('merges objects key by key and replaces arrays', () => {
    const base = { A: 1, B: { C: [1, 2], D: 'x' } };
    const result = mergePatch(base, { a: 2, B: { d: 'y', E: true, C: [3] } });
    assert.deepEqual(result.value, { A: 2, B: { C: [3], D: 'y', E: true } });
    assert.deepEqual(result.renamedKeys, [
      { from: 'a', to: 'A' },
      { from: 'B.d', to: 'B.D' },
    ]);
    assert.deepEqual(result.newKeys, ['B.E']);
    assert.deepEqual(base, { A: 1, B: { C: [1, 2], D: 'x' } }, 'the base is not changed');
  });

  test('copies values out of the patch', () => {
    const patch = { List: [1] };
    const result = mergePatch({}, patch);
    (result.value as { List: number[] }).List.push(2);
    assert.deepEqual(patch.List, [1]);
  });

  test('ignores __proto__ keys', () => {
    const result = mergePatch({}, JSON.parse('{"__proto__": {"polluted": true}, "x": 1}'));
    assert.deepEqual(result.value, { x: 1 });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  test('replaces values that are not objects', () => {
    assert.deepEqual(mergePatch({ a: 1 }, [1, 2]).value, [1, 2]);
    assert.deepEqual(mergePatch('old', { a: 1 }).value, { a: 1 });
    assert.deepEqual(mergePatch({ a: { b: 1 } }, { a: null }).value, { a: null });
  });
});

describe('diff', () => {
  test('lists the changed leaf paths and compares arrays as a whole', () => {
    const changes = diff(
      { a: { b: 1, 'c.d': 2 }, list: [1, 2], same: 'x' },
      { a: { b: 1, 'c.d': 3 }, list: [1, 2, 3], same: 'x', added: true },
    );
    assert.deepEqual(changes, [
      { path: 'a.c.d', keys: ['a', 'c.d'], from: 2, to: 3 },
      { path: 'list', keys: ['list'], from: [1, 2], to: [1, 2, 3] },
      { path: 'added', keys: ['added'], from: undefined, to: true },
    ]);
  });

  test('reports a changed value at the root', () => {
    assert.deepEqual(diff(1, 2), [{ path: '(root)', keys: [], from: 1, to: 2 }]);
    assert.deepEqual(diff({ a: 1 }, { a: 1 }), []);
    assert.deepEqual(diff({ a: undefined }, {}), [], 'an undefined key counts as missing');
  });

  test('getByKeys reads the keys a change recorded', () => {
    assert.equal(getByKeys({ a: { 'c.d': 3 } }, ['a', 'c.d']), 3);
    assert.equal(getByKeys({ a: 1 }, ['a', 'b']), undefined);
    assert.deepEqual(getByKeys({ a: 1 }, []), { a: 1 });
  });
});

test('deepEqual ignores undefined keys and compares structure', () => {
  assert.equal(deepEqual({ a: 1, b: undefined }, { a: 1 }), true);
  assert.equal(deepEqual([1, { x: [2] }], [1, { x: [2] }]), true);
  assert.equal(deepEqual({ a: 1 }, { a: '1' }), false);
  assert.equal(deepEqual([1], { 0: 1 }), false);
  assert.equal(deepEqual([1, 2], [1]), false);
  assert.equal(deepEqual(Number.NaN, Number.NaN), true);
});

test('summarizeValue and summarizeChanges shorten what they show', () => {
  assert.equal(summarizeValue('x'.repeat(301)), `${'x'.repeat(300)}… (301 chars)`);
  assert.equal(summarizeValue('short'), 'short');
  assert.match(String(summarizeValue({ css: 'y'.repeat(400) })), /^\{"css":"y+… \(\d+ chars of JSON\)$/);
  assert.deepEqual(summarizeValue({ a: 1 }), { a: 1 });

  const changes = diff({ a: 1, b: 1, c: 1 }, { a: 2, b: 2, c: 2 });
  assert.deepEqual(summarizeChanges(changes, 2), [
    { path: 'a', from: 1, to: 2 },
    { path: 'b', from: 1, to: 2 },
    { path: '… 1 more changes not shown' },
  ]);
});

describe('selecting parts of a value', () => {
  const value = { Items: [{ Name: 'A', Id: 1 }, { Name: 'B', Id: 2 }], TotalRecordCount: 2 };

  test('getPath follows dotted paths case-insensitively', () => {
    assert.equal(getPath(value, 'items.0.name'), 'A');
    assert.equal(getPath(value, 'Items.5.Name'), undefined);
    assert.equal(getPath(value, 'TotalRecordCount.x'), undefined);
    assert.equal(getPath(value, ''), value);
  });

  test('selectPath maps * over arrays and objects and counts negative indexes from the end', () => {
    assert.deepEqual(selectPath(value, 'items.*.name'), ['A', 'B']);
    assert.equal(selectPath(value, 'Items.-1.Id'), 2);
    assert.deepEqual(selectPath({ a: { x: 1 }, b: { x: 2 } }, '*.x'), { a: 1, b: 2 });
    assert.equal(selectPath(value, 'Items.Name'), undefined);
    assert.equal(selectPath(value, 'Missing.Key'), undefined);
  });

  test('applySelect takes one path or a list of paths', () => {
    assert.equal(applySelect(value, undefined), value);
    assert.equal(applySelect(value, []), value);
    assert.equal(applySelect(value, 'Items.0.Name'), 'A');
    assert.deepEqual(applySelect(value, ['Items.0.Name', 'totalRecordCount']), { 'Items.0.Name': 'A', totalRecordCount: 2 });
  });
});

test('truncateText says how much it left out', () => {
  assert.equal(truncateText('abcdef', 10), 'abcdef');
  const text = truncateText('abcdefghij', 4);
  assert.ok(text.startsWith('abcd\n… [output truncated: showing 4 of 10 characters.'), text);
  assert.match(text, /raise maxChars/);
});

test('toJsonText leaves strings alone and indents JSON', () => {
  assert.equal(toJsonText('plain'), 'plain');
  assert.equal(toJsonText({ a: 1 }), '{\n  "a": 1\n}');
  assert.equal(toJsonText(undefined), 'null');
});

test('compact drops empty values but keeps 0 and false', () => {
  assert.deepEqual(compact({ a: 0, b: false, c: '', d: null, e: undefined, f: [], g: [1], h: {} }), { a: 0, b: false, g: [1], h: {} });
});

describe('secrets', () => {
  test('maskSecret keeps the first and last four characters of long values', () => {
    assert.equal(maskSecret('abcdefghijk'), 'abcd…hijk');
    assert.equal(maskSecret('abcdefghij'), '****');
    assert.equal(maskSecret(''), '****');
  });

  test('redactSecrets masks tokens in URLs, headers, JSON and log lines', () => {
    assert.equal(redactSecrets(`GET /Items?api_key=${TOKEN}&limit=1`), 'GET /Items?api_key=0123…cdef&limit=1');
    assert.equal(redactSecrets(`/Videos/1/stream?ApiKey=${TOKEN}`), '/Videos/1/stream?ApiKey=0123…cdef');
    assert.equal(redactSecrets(`?access_token=${TOKEN} next`), '?access_token=0123…cdef next');
    assert.equal(redactSecrets('?token=abc&x=1'), '?token=****&x=1');
    assert.equal(
      redactSecrets(`Authorization: MediaBrowser Client="Jellyfin MCP", Token="${TOKEN}"`),
      'Authorization: MediaBrowser Client="Jellyfin MCP", Token="0123…cdef"',
    );
    assert.equal(redactSecrets(`{"AccessToken":"${TOKEN}","Name":"x"}`), '{"AccessToken":"0123…cdef","Name":"x"}');
    assert.equal(redactSecrets(`Logging out access token "${TOKEN}"`), 'Logging out access token "0123…cdef"');
    assert.equal(redactSecrets(`Revoking api key ${TOKEN}`), 'Revoking api key 0123…cdef');
  });

  test('redactSecrets leaves ids that are not tokens alone', () => {
    const line = `Creating new access token for user ${TOKEN}`;
    assert.equal(redactSecrets(line), line);
    assert.equal(redactSecrets(`GET /Items/${TOKEN}`), `GET /Items/${TOKEN}`);
  });
});

test('slugify makes short, clean ids', () => {
  assert.equal(slugify('Update Config: ServerName!'), 'update-config-servername');
  assert.equal(slugify(''), 'change');
  assert.equal(slugify('!!!'), 'change');
  assert.equal(slugify(`${'a'.repeat(39)} b`), 'a'.repeat(39), 'no dash left at the end after cutting');
});

test('formatBytes picks a unit', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(150 * 1024 * 1024), '150 MB');
  assert.equal(formatBytes(undefined), undefined);
  assert.equal(formatBytes(-1), undefined);
  assert.equal(formatBytes(Number.NaN), undefined);
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), undefined);
});

test('small conversions', () => {
  assert.equal(ticksToMinutes(TICKS_PER_SECOND * 60 * 90), 90);
  assert.equal(ticksToMinutes(0), undefined);
  assert.equal(ticksToMinutes(undefined), undefined);
  assert.equal(normalizeId('{ABCDEF01-2345-6789-ABCD-EF0123456789}'), 'abcdef0123456789abcdef0123456789');
  assert.equal(truncateString('hello', 3), 'hel…');
  assert.equal(truncateString('hi', 3), 'hi');
  assert.equal(truncateString(undefined, 3), undefined);
});
