// Helpers of individual tools: schedule triggers, versions, folders, API paths, API keys,
// search result pages and library defaults.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NotFoundError } from '../../src/lookup.ts';
import { checkApiPath } from '../../src/tools/api.ts';
import { searchPage } from '../../src/tools/items.ts';
import { resolveKey } from '../../src/tools/keys.ts';
import { cleanFolder, defaultLibraryOptions } from '../../src/tools/libraries.ts';
import { compareVersions } from '../../src/tools/plugins.ts';
import { buildTrigger, describeTrigger, formatDuration } from '../../src/tools/system.ts';

const HOUR = 3600 * 10_000_000;

describe('task triggers', () => {
  test('buildTrigger turns times and hours into ticks', () => {
    assert.deepEqual(buildTrigger({ type: 'daily', time: '03:30' }, 0), { Type: 'DailyTrigger', TimeOfDayTicks: 126_000_000_000 });
    assert.deepEqual(buildTrigger({ type: 'daily', time: '7:05' }, 0), { Type: 'DailyTrigger', TimeOfDayTicks: 255_000_000_000 });
    assert.deepEqual(buildTrigger({ type: 'weekly', time: '22:05', dayOfWeek: 'Sunday' }, 0), {
      Type: 'WeeklyTrigger',
      TimeOfDayTicks: 795_000_000_000,
      DayOfWeek: 'Sunday',
    });
    assert.deepEqual(buildTrigger({ type: 'interval', intervalHours: 0.25 }, 0), { Type: 'IntervalTrigger', IntervalTicks: 9_000_000_000 });
    assert.deepEqual(buildTrigger({ type: 'startup', maxRuntimeHours: 2 }, 0), { Type: 'StartupTrigger', MaxRuntimeTicks: 2 * HOUR });
    assert.deepEqual(buildTrigger({ type: 'DailyTrigger', time: '01:00' }, 0), { Type: 'DailyTrigger', TimeOfDayTicks: HOUR });
  });

  test('buildTrigger says which trigger is missing what', () => {
    assert.throws(() => buildTrigger({ type: 'weekly', time: '03:00' }, 1), /^Error: Trigger 2 \(weekly\) needs dayOfWeek$/);
    assert.throws(() => buildTrigger({ type: 'interval' }, 0), /Trigger 1 \(interval\) needs intervalHours/);
    for (const time of ['24:00', '12:60', '3:7', 'noon', undefined]) {
      assert.throws(() => buildTrigger({ type: 'daily', time }, 0), /needs time as HH:MM/, String(time));
    }
  });

  test('describeTrigger reads them back', () => {
    const describeBuilt = (trigger: Parameters<typeof buildTrigger>[0]): string => describeTrigger(buildTrigger(trigger, 0));
    assert.equal(describeBuilt({ type: 'daily', time: '03:30' }), 'daily at 03:30');
    assert.equal(describeBuilt({ type: 'weekly', time: '22:05', dayOfWeek: 'Sunday' }), 'weekly on Sunday at 22:05');
    assert.equal(describeBuilt({ type: 'interval', intervalHours: 0.25 }), 'every 15m');
    assert.equal(describeBuilt({ type: 'interval', intervalHours: 12 }), 'every 12h');
    assert.equal(describeBuilt({ type: 'startup', maxRuntimeHours: 2 }), 'at startup (stops after 2h)');
    assert.equal(describeTrigger({ Type: 'SomethingNew' }), 'SomethingNew');
    assert.equal(describeTrigger({}), 'unknown trigger');
  });

  test('formatDuration', () => {
    assert.equal(formatDuration(90), '1m 30s');
    assert.equal(formatDuration(43_200), '12h');
    assert.equal(formatDuration(90_061), '1d 1h 1m 1s');
    assert.equal(formatDuration(0), '0s');
    assert.equal(formatDuration(-5), '0s');
    assert.equal(formatDuration(Number.NaN), '0s');
  });
});

describe('searchPage', () => {
  test('always has items, also when nothing matched', () => {
    const empty = { total: 0, startIndex: 0, returned: 0, items: [] };
    assert.deepEqual(searchPage({ Items: [], TotalRecordCount: 0 }, 0), empty);
    assert.deepEqual(searchPage({}, 0), empty);
  });

  test('says how to get the next page', () => {
    const movie = { Id: 'a1', Name: 'Alien', Type: 'Movie' };
    assert.deepEqual(searchPage({ Items: [movie], TotalRecordCount: 3 }, 1), {
      total: 3,
      startIndex: 1,
      returned: 1,
      items: [{ id: 'a1', name: 'Alien', type: 'Movie' }],
      more: '1 more: call again with startIndex 2',
    });
    // Without a total (enableTotalRecordCount: false) this page is taken as the last one.
    assert.deepEqual(searchPage({ Items: [movie] }, 4, true), { total: 5, startIndex: 4, returned: 1, items: [movie] });
  });
});

test('compareVersions compares numbers part by part', () => {
  assert.equal(compareVersions('10.2.0.0', '10.10.0.0'), -1);
  assert.equal(compareVersions('10.10.0.0', '10.2.0.0'), 1);
  assert.equal(compareVersions('1.0', '1.0.0.0'), 0);
  assert.equal(compareVersions(undefined, '1.0'), -1);
  assert.deepEqual(['1.10', '1.2', '1.9'].sort(compareVersions), ['1.2', '1.9', '1.10']);
});

describe('cleanFolder', () => {
  test('normalizes container paths', () => {
    assert.equal(cleanFolder('/media//tv/../movies'), '/media/movies');
    assert.equal(cleanFolder('  /media/movies/  '), '/media/movies');
    assert.equal(cleanFolder('/'), '/');
  });

  test('refuses relative paths', () => {
    assert.throws(() => cleanFolder('media/tv'), /"media\/tv" is not an absolute folder path/);
    assert.throws(() => cleanFolder(''), /is not an absolute folder path/);
  });

  test('keeps Windows paths, including drive roots', () => {
    assert.equal(cleanFolder('D:\\Media\\Movies\\'), 'D:\\Media\\Movies');
    assert.equal(cleanFolder('D:\\'), 'D:\\');
    assert.equal(cleanFolder('D:/'), 'D:/');
    assert.equal(cleanFolder('\\\\nas\\media\\'), '\\\\nas\\media');
  });
});

describe('checkApiPath', () => {
  test('accepts API paths', () => {
    assert.equal(checkApiPath('/System/Info'), '/System/Info');
    assert.equal(checkApiPath('  /Items?limit=1  '), '/Items?limit=1');
    assert.equal(checkApiPath('/Items/..foo'), '/Items/..foo');
    assert.equal(checkApiPath('/Items?path=../x'), '/Items?path=../x', 'the query is not a path');
  });

  test('refuses anything that could leave the API', () => {
    const cases: Array<[string, RegExp]> = [
      ['System/Info', /must start with "\/"/],
      ['//evil.example/x', /plain API path/],
      ['/x?next=http://evil.example', /plain API path/],
      ['/Items\\..\\System', /plain API path/],
      ['/Items#fragment', /plain API path/],
      ['/Items/../System', /must not contain "\." or "\.\." segments/],
      ['/Items/./x', /must not contain/],
      ['/Items/%2e%2e/System', /must not contain/],
      ['/Items/%zz', /invalid percent-encoding/],
    ];
    for (const [path, message] of cases) assert.throws(() => checkApiPath(path), message, path);
  });
});

describe('resolveKey', () => {
  const keys = [
    { AccessToken: '0123456789abcdef0123456789abcdef', AppName: 'Jellyfin MCP' },
    { AccessToken: 'fedcba9876543210fedcba9876543210', AppName: 'Sonarr' },
    { AccessToken: 'aaaa1111bbbb2222cccc3333dddd4444', AppName: ' sonarr ' },
  ];

  test('finds a key by its value, its masked form or its app', () => {
    assert.equal(resolveKey(keys, '0123456789abcdef0123456789abcdef', undefined), keys[0]);
    assert.equal(resolveKey(keys, '0123…cdef', undefined), keys[0]);
    assert.equal(resolveKey(keys, '0123...cdef', undefined), keys[0]);
    assert.equal(resolveKey(keys, ' fedc…3210 ', undefined), keys[1]);
    assert.equal(resolveKey(keys, undefined, 'jellyfin mcp'), keys[0]);
    assert.equal(resolveKey(keys, '0123…cdef', 'Sonarr'), keys[0], 'the key wins over the app name');
  });

  test('refuses ambiguous or unknown keys', () => {
    assert.throws(() => resolveKey(keys, 'nope', undefined), (error) => error instanceof NotFoundError);
    assert.throws(() => resolveKey(keys, undefined, 'Sonarr'), /2 keys belong to "Sonarr"/);
    assert.throws(() => resolveKey(keys, undefined, 'Radarr'), (error) => error instanceof NotFoundError);
    assert.throws(() => resolveKey(keys, undefined, undefined), /Pass key/);
    const lookalikes = [
      { AccessToken: '0123aaaaaaaaaaaaaaaaaaaaaaaacdef', AppName: 'One' },
      { AccessToken: '0123bbbbbbbbbbbbbbbbbbbbbbbbcdef', AppName: 'Two' },
    ];
    assert.throws(() => resolveKey(lookalikes, '0123…cdef', undefined), /2 keys match 0123…cdef/);
    assert.equal(resolveKey(lookalikes, '0123bbbbbbbbbbbbbbbbbbbbbbbbcdef', undefined), lookalikes[1]);
  });
});

describe('defaultLibraryOptions', () => {
  test('without the available options, only the basics', () => {
    assert.deepEqual(defaultLibraryOptions(undefined), {
      Enabled: true,
      EnableRealtimeMonitor: true,
      EnablePhotos: true,
      EnableInternetProviders: true,
      SaveLocalMetadata: false,
    });
  });

  test('enables what Jellyfin enables by default, like the dashboard does', () => {
    const options = defaultLibraryOptions({
      MetadataSavers: [
        { Name: 'Nfo', DefaultEnabled: false },
        { Name: 'Other Saver', DefaultEnabled: true },
      ],
      MetadataReaders: [{ Name: 'Nfo', DefaultEnabled: true }],
      SubtitleFetchers: [{ Name: 'Open Subtitles', DefaultEnabled: false }],
      LyricFetchers: [],
      MediaSegmentProviders: [{ Name: 'Segments', DefaultEnabled: true }],
      TypeOptions: [
        {
          Type: 'Movie',
          MetadataFetchers: [
            { Name: 'TheMovieDb', DefaultEnabled: true },
            { Name: 'The Open Movie Database', DefaultEnabled: false },
          ],
          ImageFetchers: [
            { Name: 'TheMovieDb', DefaultEnabled: true },
            { Name: 'Screen Grabber', DefaultEnabled: false },
          ],
          DefaultImageOptions: [{ Type: 'Backdrop', Limit: 1, MinWidth: 1280 }],
        },
        { Type: null },
        { Type: 'MusicAlbum', MetadataFetchers: [], SimilarItemProviders: [{ Name: 'MusicBrainz', DefaultEnabled: true }] },
      ],
    });
    assert.deepEqual(options, {
      Enabled: true,
      EnableRealtimeMonitor: true,
      EnablePhotos: true,
      EnableInternetProviders: true,
      SaveLocalMetadata: false,
      MetadataSavers: ['Other Saver'],
      LocalMetadataReaderOrder: ['Nfo'],
      DisabledSubtitleFetchers: ['Open Subtitles'],
      SubtitleFetcherOrder: ['Open Subtitles'],
      DisabledLyricFetchers: [],
      LyricFetcherOrder: [],
      DisabledMediaSegmentProviders: [],
      MediaSegmentProviderOrder: ['Segments'],
      TypeOptions: [
        {
          Type: 'Movie',
          MetadataFetchers: ['TheMovieDb'],
          MetadataFetcherOrder: ['TheMovieDb', 'The Open Movie Database'],
          ImageFetchers: ['TheMovieDb'],
          ImageFetcherOrder: ['TheMovieDb', 'Screen Grabber'],
          ImageOptions: [{ Type: 'Backdrop', Limit: 1, MinWidth: 1280 }],
        },
        {
          Type: 'MusicAlbum',
          MetadataFetchers: [],
          MetadataFetcherOrder: [],
          ImageFetchers: [],
          ImageFetcherOrder: [],
          ImageOptions: [],
          SimilarItemProviders: ['MusicBrainz'],
          SimilarItemProviderOrder: ['MusicBrainz'],
        },
      ],
    });
  });
});
