// Credentials inside addresses: what is masked in tool output, and how a masked value finds
// its way back to the real one before anything is written. Every secret here is made up.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { describeErrorBody, JellyfinHttpError } from '../../src/jellyfin-client.ts';
import { findRequestError } from '../../src/jellyfin-log.ts';
import { formatError, formatResult, summarizeTaskResult } from '../../src/tools/common.ts';
import { MaskedSecretError, restoreMasked } from '../../src/unmask.ts';
import { hasMaskedPart, isMaskPlaceholder } from '../../src/url-secrets.ts';
import { redactDeep, redactSecrets, summarizeChanges, summarizeValue, truncateString } from '../../src/util.ts';

const API_KEY = '5f0e2c9a-1b7d-4e3a-9c46-8a2d0f6b1e77';
const ENCRYPTED = 'E2xK9mQ7vR4tY8wZ1aB5cD0fG3hJ6kL2nP9sT4uV7xW1yA8bC5dE0';
const SETTINGS = Buffer.from('{"debridApiKey":"not-a-real-key"}').toString('base64url');
const INFO_HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const ADDON = `https://aio.example.test/stremio/${API_KEY}/${ENCRYPTED}/manifest.json`;
const MASKED_ADDON = 'https://aio.example.test/stremio/5f0e…1e77/E2xK…5dE0/manifest.json';
const SECRETS = [API_KEY, ENCRYPTED, SETTINGS];

function assertNoSecret(text: string, where = text): void {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${where} shows ${secret.slice(0, 4)}…`);
}

function text(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

/** Checks the masked form, and that masking it again changes nothing. */
function assertMasks(cases: Array<[string, string]>): void {
  for (const [input, expected] of cases) {
    assert.equal(redactSecrets(input), expected, input);
    assert.equal(redactSecrets(expected), expected, `masking twice: ${expected}`);
  }
}

describe('debrid links', () => {
  test('mask the API key and keep the host, the service, the hash and the file', () => {
    assertMasks([
      [
        `torrentio.strem.fun/resolve/torbox/${API_KEY}/${INFO_HASH}/null/0/Some.Movie.2020.mkv`,
        `torrentio.strem.fun/resolve/torbox/5f0e…1e77/${INFO_HASH}/null/0/Some.Movie.2020.mkv`,
      ],
      [
        `https://torrentio.strem.fun/resolve/realdebrid/MADEUPKEY123/${INFO_HASH}/x.mkv.`,
        `https://torrentio.strem.fun/resolve/realdebrid/****/${INFO_HASH}/x.mkv.`,
      ],
      // Any host that serves such links, and services the list does not know on Torrentio's own.
      [`http://192.168.1.5:7000/resolve/premiumize/${API_KEY}/${INFO_HASH}`, `http://192.168.1.5:7000/resolve/premiumize/5f0e…1e77/${INFO_HASH}`],
      [`torrentio.strem.fun/resolve/newservice/${API_KEY}/${INFO_HASH}`, `torrentio.strem.fun/resolve/newservice/5f0e…1e77/${INFO_HASH}`],
    ]);
  });

  test('are masked in log lines, quoted or percent-encoded', () => {
    const line = `[2026-11-30 10:00:00.000 +00:00] [ERR] ffmpeg -i "https://torrentio.strem.fun/resolve/torbox/${API_KEY}/${INFO_HASH}/null/0/Movie.mkv" failed`;
    assert.equal(
      redactSecrets(line),
      `[2026-11-30 10:00:00.000 +00:00] [ERR] ffmpeg -i "https://torrentio.strem.fun/resolve/torbox/5f0e…1e77/${INFO_HASH}/null/0/Movie.mkv" failed`,
    );
    assertMasks([
      [
        `GET /proxy?url=https%3A%2F%2Ftorrentio.strem.fun%2Fresolve%2Ftorbox%2F${API_KEY}%2F${INFO_HASH}`,
        `GET /proxy?url=https%3A%2F%2Ftorrentio.strem.fun%2Fresolve%2Ftorbox%2F5f0e…1e77%2F${INFO_HASH}`,
      ],
    ]);
  });
});

describe('Stremio addon addresses', () => {
  test('mask settings and keys in front of the route', () => {
    assertMasks([
      [ADDON, MASKED_ADDON],
      // A base address, without the manifest.
      [`https://aio.example.test/stremio/${API_KEY}/${ENCRYPTED}`, 'https://aio.example.test/stremio/5f0e…1e77/E2xK…5dE0'],
      [
        `https://aio.example.test/stremio/${API_KEY}/${ENCRYPTED}/stream/series/tt0903747:1:1.json`,
        'https://aio.example.test/stremio/5f0e…1e77/E2xK…5dE0/stream/series/tt0903747:1:1.json',
      ],
      [`/stremio/${API_KEY}/${ENCRYPTED}/manifest.json`, '/stremio/5f0e…1e77/E2xK…5dE0/manifest.json'],
      [`stremio://addon.example.test/${SETTINGS}/manifest.json`, `stremio://addon.example.test/${redactedPart(SETTINGS)}/manifest.json`],
      [`http://comet:8000/${SETTINGS}/catalog/movie/top.json`, `http://comet:8000/${redactedPart(SETTINGS)}/catalog/movie/top.json`],
      [`https://addon.example.test/${API_KEY}/manifest.json`, 'https://addon.example.test/5f0e…1e77/manifest.json'],
      [`https://addon.example.test/D-9fk3Lm2Qp7Zx4Vb8/manifest.json`, 'https://addon.example.test/****/manifest.json'],
    ]);
  });

  test('mask only the keys in Torrentio-style settings', () => {
    assertMasks([
      [
        `https://torrentio.strem.fun/providers=yts,eztv|sort=qualitysize|torbox=${API_KEY}/manifest.json`,
        'https://torrentio.strem.fun/providers=yts,eztv|sort=qualitysize|torbox=5f0e…1e77/manifest.json',
      ],
      [
        'https://torrentio.strem.fun/providers=yts%7Crealdebrid=MADEUPKEY123/stream/movie/tt0111161.json',
        'https://torrentio.strem.fun/providers=yts%7Crealdebrid=****/stream/movie/tt0111161.json',
      ],
    ]);
  });
});

/** The mask of a part of 20 characters or more. */
function redactedPart(part: string): string {
  return `${part.slice(0, 4)}…${part.slice(-4)}`;
}

describe('other addresses with credentials', () => {
  test('passwords, stream logins, webhooks and tokens', () => {
    assertMasks([
      ['https://admin:hunter2hunter2@nas.example.test:8443/dav/x', 'https://admin:****@nas.example.test:8443/dav/x'],
      [
        'http://iptv.example.test:80/get.php?username=bob&password=swordfish&type=m3u',
        'http://iptv.example.test:80/get.php?username=bob&password=****&type=m3u',
      ],
      ['http://iptv.example.test:8080/live/bob/swordfish/12345.ts', 'http://iptv.example.test:8080/live/****/****/12345.ts'],
      [
        'https://discord.com/api/webhooks/123456789012345678/MadeUpWebhookToken_abc123',
        'https://discord.com/api/webhooks/123456789012345678/Made…c123',
      ],
      ['https://api.telegram.org/bot123456:MADEUPtelegramTOKEN123456/sendMessage', 'https://api.telegram.org/bot1…3456/sendMessage'],
      ['https://hooks.slack.com/services/T000MADE/B000UP/abcdefMADEUP1234', 'https://hooks.slack.com/services/****/****/****'],
      [`https://cdn.example.test/play/${ENCRYPTED}/video`, 'https://cdn.example.test/play/E2xK…5dE0/video'],
    ]);
  });

  test('inside JSON text and CSS', () => {
    assert.equal(redactSecrets(JSON.stringify({ Url: ADDON, Other: 1 })), JSON.stringify({ Url: MASKED_ADDON, Other: 1 }));
    assert.equal(redactSecrets(`@import url(${ADDON});`), `@import url(${MASKED_ADDON});`);
  });

  test('ordinary addresses, ids and file paths stay as they are', () => {
    const guid = '0123456789abcdef0123456789abcdef';
    for (const plain of [
      `GET /Items/${guid}/Images/Primary?tag=${guid}`,
      `/Users/01234567-89ab-cdef-0123-456789abcdef/Policy`,
      `http://192.168.1.10:8096/web/#/details?id=${guid}&serverId=abc`,
      'https://repo.jellyfin.org/files/plugin/manifest.json',
      'https://raw.githubusercontent.com/some-user/jellyfin-plugin-media-bar/main/10.11/manifest.json',
      'https://raw.githubusercontent.com/some-user/Addon/refs/heads/gh-pages/repository.json',
      'https://v3-cinemeta.strem.io/stream/movie/tt0111161.json',
      'torrentio.strem.fun/stream/movie/tt0111161.json',
      'https://image.tmdb.org/t/p/original/kXfqcdQKsToO0OUXHcrrNCHDBzO.jpg',
      'https://api.themoviedb.org/3/tv/1396/season/1/episode/2',
      'https://github.com/Stremio/stremio-addon-sdk/blob/master/README.md',
      'https://example.test/Marvels-Agents-Of-SHIELD-Season-2-Complete',
      'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap',
      '/media/movies/The Matrix (1999)/The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv',
      '/media/shows/Marvels-Agents-Of-SHIELD-Season-2-Complete/S02E01.mkv',
      `url(data:image/svg+xml;base64,${ENCRYPTED}/${ENCRYPTED})`,
      '/**** banner ****/',
      'Creating a password for user bob',
    ]) {
      assert.equal(redactSecrets(plain), plain);
    }
  });

  test('hasMaskedPart tells a copied mask from a real address', () => {
    for (const masked of [MASKED_ADDON, 'https://u:****@host.test/x', 'https://host.test/a?token=abcd%E2%80%A6wxyz']) {
      assert.equal(hasMaskedPart(masked), true, masked);
    }
    for (const real of [ADDON, 'https://host.test/The…End', '/**** banner ****/', 'Loading…']) {
      assert.equal(hasMaskedPart(real), false, real);
    }
    assert.equal(isMaskPlaceholder('****'), true);
    assert.equal(isMaskPlaceholder('abcd…wxyz'), true);
    assert.equal(isMaskPlaceholder('Wait… what'), false);
  });
});

describe('tool output', () => {
  test('masks addresses at any depth, and in plain text and errors', () => {
    const config = { Url: ADDON, Servers: [{ Streams: [`torrentio.strem.fun/resolve/torbox/${API_KEY}/${INFO_HASH}`] }] };
    for (const output of [
      text(formatResult({ configuration: config }, 40_000)),
      text(formatResult(`Fetching ${ADDON}`, 40_000)),
      text(formatError(new Error(`Could not fetch ${ADDON}`))),
      text(formatError(new JellyfinHttpError('GET', '/Items', 500, 'Internal Server Error', ''), `Could not fetch ${ADDON}`)),
    ]) {
      assertNoSecret(output);
      assert.match(output, /5f0e…1e77/);
    }
    assert.equal(config.Url, ADDON, 'the input is not changed');
  });

  test('masks before cutting text, so no part of a secret is left over', () => {
    // Cut in the middle of the key, the address would no longer look like one with a secret.
    const padded = `${'x '.repeat(140)}${ADDON}`;
    for (const maxChars of [300, 320, 330, 340]) {
      const outputs = [
        String(summarizeValue(padded, maxChars)),
        String(summarizeValue({ Url: padded }, maxChars)),
        truncateString(padded, maxChars) ?? '',
        text(formatResult(padded, maxChars)),
        text(formatResult({ Url: padded }, maxChars)),
      ];
      for (const output of outputs) assert.doesNotMatch(output, /5f0e2c9a|E2xK9mQ7/);
    }
    for (let length = 150; length < 190; length += 1) {
      const body = `${'x '.repeat(length)}${ADDON} ${'y '.repeat(400)}`;
      for (const cut of [describeErrorBody(body), describeErrorBody(JSON.stringify({ title: body }))]) {
        assert.doesNotMatch(cut ?? '', /5f0e2c9a|E2xK9mQ7/);
      }
    }
    const task = summarizeTaskResult({ Status: 'Failed', ErrorMessage: `${'x '.repeat(990)}${ADDON}` });
    assert.doesNotMatch(text(formatResult(task, 40_000)), /5f0e2c9a|E2xK9mQ7/);
  });

  test('masks the error Jellyfin logged before cutting it', () => {
    const log = [
      '[2026-11-30 10:00:00.000 +00:00] [ERR] [12] Jellyfin.Api.Middleware.ExceptionMiddleware: Error processing request. URL "GET" "/Items".',
      `System.Exception: ${'x '.repeat(20)}${ADDON}`,
    ].join('\n');
    for (const maxChars of [60, 80, 100, 500]) {
      const found = findRequestError(log, 'GET', '/Items', { since: Date.parse('2026-11-30T09:59:00Z'), maxChars });
      assert.ok(found, 'the error is found');
      assert.doesNotMatch(found, /5f0e2c9a|E2xK9mQ7/);
    }
  });

  test('diffs show that a secret changed without showing it', () => {
    const other = ADDON.replace(API_KEY, 'ffffffff-1b7d-4e3a-9c46-8a2d0f6b1e77');
    const [change] = summarizeChanges([{ path: 'Url', keys: ['Url'], from: ADDON, to: other }]);
    assert.deepEqual(change, {
      path: 'Url',
      from: MASKED_ADDON,
      to: MASKED_ADDON.replace('5f0e…1e77', 'ffff…1e77'),
    });
    // Two keys that look the same when masked.
    const twin = ADDON.replace(API_KEY, '5f0e0000-0000-4000-8000-00000000' + '1e77');
    assert.deepEqual(summarizeChanges([{ path: 'Url', keys: ['Url'], from: ADDON, to: twin }]), [
      { path: 'Url', from: MASKED_ADDON, to: MASKED_ADDON, note: 'differs only in a masked secret' },
    ]);
  });
});

describe('restoreMasked', () => {
  const current = { Url: ADDON, Name: 'Add-on', Enabled: true };

  test('puts the real value back for a mask sent back as it was shown', () => {
    assert.deepEqual(restoreMasked(redactDeep(current), current), current);
    assert.deepEqual(restoreMasked({ url: MASKED_ADDON, Enabled: false }, current), { url: ADDON, Enabled: false });
    assert.equal(restoreMasked(MASKED_ADDON, current), ADDON);
  });

  test('keeps real values, new ones included', () => {
    const replacement = ADDON.replace(API_KEY, 'ffffffff-1b7d-4e3a-9c46-8a2d0f6b1e77');
    assert.deepEqual(restoreMasked({ Url: replacement }, current), { Url: replacement });
    assert.deepEqual(restoreMasked(current, current), current);
    assert.deepEqual(restoreMasked({ Url: ADDON }, undefined), { Url: ADDON });
    assert.equal(restoreMasked('Loading… ****', current), 'Loading… ****');
  });

  test('restores an address inside an edited longer text', () => {
    const css = { CustomCss: `@import url(${ADDON});\nbody { color: red; }` };
    const edited = { CustomCss: `@import url(${MASKED_ADDON});\nbody { color: blue; }` };
    assert.deepEqual(restoreMasked(edited, css), { CustomCss: `@import url(${ADDON});\nbody { color: blue; }` });
  });

  test('matches list entries by content, not by position', () => {
    const first = ADDON.replace('aio.', 'one.');
    const second = ADDON.replace('aio.', 'two.').replace(API_KEY, 'ffffffff-1b7d-4e3a-9c46-8a2d0f6b1e77');
    const list = { Addons: [{ Url: first }, { Url: second }] };
    const shown = redactDeep(list) as { Addons: unknown[] };
    assert.deepEqual(restoreMasked({ Addons: [shown.Addons[1], shown.Addons[0]] }, list), { Addons: [{ Url: second }, { Url: first }] });
    assert.deepEqual(restoreMasked({ Addons: [shown.Addons[1]] }, list), { Addons: [{ Url: second }] });
  });

  test('restores access tokens under their own key', () => {
    const keys = { AccessToken: '0123456789abcdef0123456789abcdef' };
    assert.deepEqual(restoreMasked({ AccessToken: '0123…cdef' }, keys), keys);
    assert.throws(() => restoreMasked({ AccessToken: 'ffff…ffff' }, keys), MaskedSecretError);
  });

  test('refuses a mask it cannot resolve, without naming any secret', () => {
    const refused: Array<[string, unknown, unknown]> = [
      ['a mask for another host would send the secret elsewhere', { Url: MASKED_ADDON.replace('aio.example.test', 'evil.example.test') }, current],
      ['a changed path', { Url: MASKED_ADDON.replace('manifest.json', 'configure') }, current],
      ['another mask', { Url: MASKED_ADDON.replace('5f0e…1e77', 'aaaa…bbbb') }, current],
      ['nothing to restore from', { Url: MASKED_ADDON }, undefined],
      ['a masked password', 'https://admin:****@nas.example.test/dav', current],
      ['a masked token in a header', 'Authorization: MediaBrowser Token="0123…cdef"', current],
    ];
    for (const [why, value, from] of refused) {
      assert.throws(
        () => restoreMasked(value, from),
        (error) => {
          assert.ok(error instanceof MaskedSecretError, why);
          assert.match(error.message, /Nothing was written\.$/);
          assertNoSecret(error.message);
          return true;
        },
        why,
      );
    }
  });

  test('refuses a mask that fits two different secrets', () => {
    const twin = ADDON.replace(API_KEY, '5f0e0000-0000-4000-8000-00000000' + '1e77');
    const both = { A: ADDON, B: twin };
    assert.throws(() => restoreMasked({ C: MASKED_ADDON }, both), /look the same when masked/);
    // Under its own key, sent back as shown, each one is clear.
    assert.deepEqual(restoreMasked(redactDeep(both), both), both);
  });
});
