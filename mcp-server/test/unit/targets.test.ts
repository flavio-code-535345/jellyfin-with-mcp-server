import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { JellyfinResponse } from '../../src/jellyfin-client.ts';
import { SnapshotStore } from '../../src/snapshots.ts';
import {
  collectionTypeParam,
  describeTarget,
  libraryDefinition,
  patchTarget,
  type TargetContext,
  targetForRequest,
} from '../../src/targets.ts';

const GUID = '0123456789abcdef0123456789abcdef';
const DASHED = '01234567-89ab-cdef-0123-456789abcdef';

describe('targetForRequest', () => {
  test('maps configuration writes to their targets', () => {
    const cases: Array<[string, string, Record<string, unknown>, unknown, unknown]> = [
      ['POST', '/System/Configuration', {}, {}, { kind: 'server-config' }],
      ['post', '/System/Configuration/', {}, {}, { kind: 'server-config' }],
      ['POST', '/System/Configuration?x=1', {}, {}, { kind: 'server-config' }],
      ['POST', '/System/Configuration/branding', {}, {}, { kind: 'named-config', key: 'branding' }],
      ['POST', '/System/Configuration/my%20key', {}, {}, { kind: 'named-config', key: 'my key' }],
      ['POST', `/Plugins/${GUID}/Configuration`, {}, {}, { kind: 'plugin-config', pluginId: GUID }],
      ['POST', `/plugins/${DASHED}/configuration`, {}, {}, { kind: 'plugin-config', pluginId: DASHED }],
      ['POST', `/Users/${GUID}/Policy`, {}, {}, { kind: 'user-policy', userId: GUID }],
      ['POST', '/Users/Configuration', { userId: GUID }, {}, { kind: 'user-configuration', userId: GUID }],
      ['POST', '/Users/Configuration', { UserId: GUID }, {}, { kind: 'user-configuration', userId: GUID }],
      ['POST', '/ScheduledTasks/abc123/Triggers', {}, [], { kind: 'task-triggers', taskId: 'abc123' }],
      ['POST', '/Repositories', {}, [], { kind: 'plugin-repositories' }],
      ['POST', `/Items/${GUID}`, {}, {}, { kind: 'item', itemId: GUID }],
      ['POST', '/Library/VirtualFolders/LibraryOptions', {}, { Id: 'lib1', LibraryOptions: {} }, { kind: 'library-options', libraryId: 'lib1' }],
      ['DELETE', '/Library/VirtualFolders', { name: 'Movies' }, undefined, { kind: 'library-definition', name: 'Movies' }],
    ];
    for (const [method, requestPath, query, body, expected] of cases) {
      assert.deepEqual(targetForRequest(method, requestPath, query, body), expected, `${method} ${requestPath}`);
    }
  });

  test('ignores requests that do not overwrite a known object', () => {
    const cases: Array<[string, string, Record<string, unknown>, unknown]> = [
      ['GET', '/System/Configuration', {}, undefined],
      ['POST', '/Plugins/not-a-guid/Configuration', {}, {}],
      ['POST', '/Users/Configuration', {}, {}],
      ['POST', `/Items/${GUID}/Refresh`, {}, undefined],
      ['POST', '/Library/VirtualFolders/LibraryOptions', {}, { LibraryOptions: {} }],
      ['DELETE', '/Library/VirtualFolders', {}, undefined],
      ['DELETE', '/Library/VirtualFolders', { name: '' }, undefined],
      ['POST', '/Library/VirtualFolders', { name: 'Movies' }, {}],
    ];
    for (const [method, requestPath, query, body] of cases) {
      assert.equal(targetForRequest(method, requestPath, query, body), undefined, `${method} ${requestPath}`);
    }
  });
});

test('libraryDefinition sorts the folders and leaves out PathInfos', () => {
  const library = {
    Name: 'Movies',
    CollectionType: 'movies',
    Locations: ['/media/b', '/media/a'],
    LibraryOptions: { Enabled: true, PathInfos: [{ Path: '/media/a' }] },
    ItemId: 'x',
  };
  assert.deepEqual(libraryDefinition(library), {
    Name: 'Movies',
    CollectionType: 'movies',
    Locations: ['/media/a', '/media/b'],
    LibraryOptions: { Enabled: true },
  });
  assert.deepEqual(library.Locations, ['/media/b', '/media/a'], 'the library is not changed');
  assert.deepEqual(libraryDefinition({}), { Name: '', CollectionType: null, Locations: [], LibraryOptions: {} });
});

test('collectionTypeParam leaves out mixed', () => {
  assert.equal(collectionTypeParam('movies'), 'movies');
  for (const value of ['mixed', '', null, undefined]) assert.equal(collectionTypeParam(value), undefined, String(value));
});

test('describeTarget', () => {
  assert.equal(describeTarget({ kind: 'server-config' }), 'server configuration');
  assert.equal(describeTarget({ kind: 'named-config', key: 'branding' }), '"branding" configuration');
  assert.equal(describeTarget({ kind: 'plugin-config', pluginId: 'abc', pluginName: 'TMDb' }), 'configuration of plugin "TMDb"');
  assert.equal(describeTarget({ kind: 'plugin-config', pluginId: 'abc' }), 'configuration of plugin abc');
  assert.equal(describeTarget({ kind: 'item', itemId: 'i1', itemName: 'Film' }), 'metadata of item "Film" (i1)');
  assert.equal(describeTarget({ kind: 'library-definition', name: 'Movies' }), 'library "Movies"');
  assert.equal(describeTarget({ kind: 'task-triggers', taskId: 't1' }), 'triggers of task t1');
});

/** An Api that keeps configuration objects in memory, the way Jellyfin stores them. */
function memoryApi(
  snapshots: SnapshotStore,
  initial: Record<string, unknown>,
  options: { normalize?: (value: unknown) => unknown; failReadsAfterWrite?: boolean } = {},
) {
  const store = new Map(Object.entries(initial).map(([key, value]) => [key, structuredClone(value)]));
  const writes: Array<{ path: string; body: unknown }> = [];
  const ctx: TargetContext = {
    snapshots,
    async get<T>(requestPath: string): Promise<T> {
      if (options.failReadsAfterWrite && writes.length > 0) throw new Error('Jellyfin is restarting');
      if (!store.has(requestPath)) throw new Error(`Nothing stored at ${requestPath}`);
      return structuredClone(store.get(requestPath)) as T;
    },
    async post<T>(requestPath: string, body?: unknown): Promise<T> {
      writes.push({ path: requestPath, body: structuredClone(body) });
      store.set(requestPath, (options.normalize ?? ((value) => value))(structuredClone(body)));
      return undefined as T;
    },
    async del<T>(): Promise<T> {
      throw new Error('not used');
    },
    async request<T>(): Promise<JellyfinResponse<T>> {
      throw new Error('not used');
    },
    async adminUserId(): Promise<string> {
      return 'admin';
    },
  };
  return { ctx, store, writes };
}

describe('patchTarget', () => {
  let dir = '';
  let snapshots: SnapshotStore;
  const config = { ServerName: 'Old', EnableMetrics: false, Nested: { A: 1 } };
  const target = { kind: 'server-config' } as const;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'jellyfin-mcp-targets-'));
    snapshots = new SnapshotStore(dir, 50);
    await snapshots.init();
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('a dry run shows the diff and writes nothing', async () => {
    const { ctx, writes } = memoryApi(snapshots, { '/System/Configuration': config });
    const snapshotCount = await snapshots.count();
    const result = await patchTarget(ctx, target, { serverName: 'New', Unknown: 1 }, { label: 'update_config', dryRun: true });
    assert.equal(result.applied, false);
    assert.equal(result.dryRun, true);
    assert.equal(result.target, 'server configuration');
    assert.equal(result.changeCount, 2);
    assert.deepEqual(result.changes, [
      { path: 'ServerName', from: 'Old', to: 'New' },
      { path: 'Unknown', from: undefined, to: 1 },
    ]);
    assert.equal(result.note, 'Dry run: nothing was written.');
    assert.equal(result.warnings?.[0], 'Matched "serverName" to the existing key "ServerName"');
    assert.match(result.warnings?.[1] ?? '', /^Not in the current server configuration: Unknown\./);
    assert.equal(writes.length, 0);
    assert.equal(await snapshots.count(), snapshotCount);
  });

  test('applying saves a snapshot of the old state and writes the whole object', async () => {
    const { ctx, writes } = memoryApi(snapshots, { '/System/Configuration': config });
    const result = await patchTarget(ctx, target, { ServerName: 'New', Nested: { B: 2 } }, { label: 'update_config ServerName' });
    assert.equal(result.applied, true);
    assert.equal(result.warnings, undefined);
    assert.deepEqual(writes, [{ path: '/System/Configuration', body: { ServerName: 'New', EnableMetrics: false, Nested: { A: 1, B: 2 } } }]);
    assert.ok(result.snapshotId);
    assert.match(result.note ?? '', new RegExp(`snapshot ${result.snapshotId}; restore_change_snapshot undoes`));
    const snapshot = await snapshots.get(result.snapshotId);
    assert.deepEqual(snapshot?.data, config);
    assert.deepEqual(snapshot?.target, target);
    assert.equal(snapshot?.label, 'update_config ServerName');
  });

  test('warns about values Jellyfin did not keep', async () => {
    // Jellyfin drops properties it does not know and normalizes some values.
    const normalize = (value: unknown): unknown => {
      const { Bogus: _bogus, ...rest } = value as Record<string, unknown>;
      return { ...rest, ServerName: String(rest.ServerName).trim() };
    };
    const { ctx } = memoryApi(snapshots, { '/System/Configuration': config }, { normalize });
    const result = await patchTarget(ctx, target, { ServerName: '  Spaced  ', Bogus: true }, { label: 'update_config' });
    assert.equal(result.applied, true);
    assert.deepEqual(result.warnings, [
      '"ServerName" reads back as "Spaced", not the value sent (Jellyfin normalized or ignored it)',
      '"Bogus" is not a known setting: Jellyfin ignored it',
    ]);
  });

  test('reports a failed read-back without failing the change', async () => {
    const { ctx, writes } = memoryApi(snapshots, { '/System/Configuration': config }, { failReadsAfterWrite: true });
    const result = await patchTarget(ctx, target, { ServerName: 'New' }, { label: 'update_config' });
    assert.equal(result.applied, true);
    assert.equal(writes.length, 1);
    assert.deepEqual(result.warnings, ['The change was sent, but reading it back failed: Jellyfin is restarting']);
  });

  test('does nothing when the values already match', async () => {
    const { ctx, writes } = memoryApi(snapshots, { '/System/Configuration': config });
    const snapshotCount = await snapshots.count();
    const result = await patchTarget(ctx, target, { serverName: 'Old' }, { label: 'update_config' });
    assert.equal(result.applied, false);
    assert.equal(result.changeCount, 0);
    assert.equal(result.note, 'Nothing to change: the values already match.');
    assert.equal(writes.length, 0);
    assert.equal(await snapshots.count(), snapshotCount);
  });

  test('replace mode writes the value as given', async () => {
    const branding = { kind: 'named-config', key: 'branding' } as const;
    const { ctx, writes } = memoryApi(snapshots, { '/System/Configuration/branding': { CustomCss: 'a', LoginDisclaimer: 'x' } });
    const result = await patchTarget(ctx, branding, { CustomCss: 'b' }, { label: 'set_branding', mode: 'replace' });
    assert.deepEqual(
      result.changes.map((change) => change.path),
      ['CustomCss', 'LoginDisclaimer'],
    );
    assert.deepEqual(writes, [{ path: '/System/Configuration/branding', body: { CustomCss: 'b' } }]);
  });

  test('refuses bad patches before writing', async () => {
    const { ctx, writes } = memoryApi(snapshots, { '/System/Configuration': config });
    await assert.rejects(patchTarget(ctx, target, ['not', 'an', 'object'], { label: 'x' }), /The patch must be a JSON object/);
    await assert.rejects(
      patchTarget(ctx, target, { ServerName: '' }, { label: 'x', validate: (next) => ((next as { ServerName: string }).ServerName ? undefined : 'ServerName cannot be empty') }),
      /^Error: ServerName cannot be empty$/,
    );
    assert.equal(writes.length, 0);
  });
});

describe('patchTarget and secrets inside addresses', () => {
  let dir = '';
  let snapshots: SnapshotStore;
  // Made up. Only its masked form may show in anything patchTarget returns.
  const KEY = '5f0e2c9a-1b7d-4e3a-9c46-8a2d0f6b1e77';
  const OTHER_KEY = '9b3d7e11-4c2a-4f80-a5d9-02e6c8b47a13';
  const url = (key: string, host = 'aio.example.test'): string => `https://${host}/stremio/${key}/manifest.json`;
  const MASKED = url('5f0e…1e77');
  const configPath = `/Plugins/${GUID}/Configuration`;
  const target = { kind: 'plugin-config', pluginId: GUID, pluginName: 'Add-on' } as const;
  const config = { Url: url(KEY), Enabled: true };
  const assertNoKey = (value: unknown): void => assert.doesNotMatch(JSON.stringify(value), /5f0e2c9a|9b3d7e11/);

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'jellyfin-mcp-secrets-'));
    snapshots = new SnapshotStore(dir, 50);
    await snapshots.init();
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('a masked value sent back is not a change', async () => {
    const { ctx, writes } = memoryApi(snapshots, { [configPath]: config });
    const result = await patchTarget(ctx, target, { Url: MASKED }, { label: 'update_plugin_config' });
    assert.equal(result.changeCount, 0);
    assert.equal(writes.length, 0);
  });

  test('dry run, apply and restore keep the real value and never show it', async () => {
    const { ctx, store, writes } = memoryApi(snapshots, { [configPath]: config });
    const patch = { url: MASKED, Enabled: false };
    const preview = await patchTarget(ctx, target, patch, { label: 'update_plugin_config', dryRun: true });
    assert.deepEqual(preview.changes, [{ path: 'Enabled', from: true, to: false }]);
    assert.equal(writes.length, 0);

    // The whole configuration, as get_plugin_config showed it, with one setting changed.
    const applied = await patchTarget(ctx, target, { Url: MASKED, Enabled: false }, { label: 'update_plugin_config' });
    assert.deepEqual(writes, [{ path: configPath, body: { Url: url(KEY), Enabled: false } }]);
    assert.equal(applied.warnings, undefined);
    assertNoKey([preview, applied]);
    const snapshot = await snapshots.get(applied.snapshotId ?? '');
    assert.deepEqual(snapshot?.data, config, 'the snapshot keeps the real value');

    const restored = await patchTarget(ctx, target, snapshot?.data, { label: 'restore', mode: 'replace', literal: true });
    assert.deepEqual(store.get(configPath), config);
    assertNoKey(restored);
  });

  test('a new secret shows masked on both sides, and the old one can be restored', async () => {
    const { ctx, store } = memoryApi(snapshots, { [configPath]: config });
    const applied = await patchTarget(ctx, target, { Url: url(OTHER_KEY) }, { label: 'update_plugin_config' });
    assert.deepEqual(applied.changes, [{ path: 'Url', from: MASKED, to: url('9b3d…7a13') }]);
    assert.deepEqual(store.get(configPath), { ...config, Url: url(OTHER_KEY) });
    assertNoKey(applied);
    const snapshot = await snapshots.get(applied.snapshotId ?? '');
    const preview = await patchTarget(ctx, target, snapshot?.data, { label: 'restore', mode: 'replace', literal: true, dryRun: true });
    assert.deepEqual(preview.changes, [{ path: 'Url', from: url('9b3d…7a13'), to: MASKED }]);
    assertNoKey(preview);
  });

  test('a snapshot restores a value that looks like a mask exactly as it was', async () => {
    const odd = { Url: 'https://user:****@nas.example.test/dav' };
    const { ctx, store } = memoryApi(snapshots, { [configPath]: { Url: url(KEY) } });
    await patchTarget(ctx, target, odd, { label: 'restore', mode: 'replace', literal: true });
    assert.deepEqual(store.get(configPath), odd);
  });

  test('warnings about values that read back differently are masked', async () => {
    const { ctx } = memoryApi(snapshots, { [configPath]: config }, { normalize: () => ({ ...config }) });
    const result = await patchTarget(ctx, target, { Url: url(OTHER_KEY) }, { label: 'update_plugin_config' });
    assert.match(result.warnings?.[0] ?? '', /"Url" reads back as .*5f0e…1e77/);
    assertNoKey(result);
  });

  test('a mask that matches nothing stops the change before anything is written', async () => {
    const { ctx, writes } = memoryApi(snapshots, { [configPath]: config });
    const snapshotCount = await snapshots.count();
    for (const refused of [url('5f0e…1e77', 'evil.example.test'), url('aaaa…bbbb')]) {
      for (const dryRun of [true, false]) {
        await assert.rejects(patchTarget(ctx, target, { Url: refused }, { label: 'update_plugin_config', dryRun }), (error: Error) => {
          assert.equal(error.name, 'MaskedSecretError');
          assertNoKey(error.message);
          return true;
        });
      }
    }
    assert.equal(writes.length, 0);
    assert.equal(await snapshots.count(), snapshotCount);
  });

  test('snapshot labels and ids are masked', async () => {
    const record = await snapshots.save(`manage_plugin_repositories add ${url(KEY)}`, { kind: 'plugin-repositories' }, []);
    assert.equal(record.label, `manage_plugin_repositories add ${MASKED}`);
    assert.doesNotMatch(record.id, /5f0e2c9a|1b7d-4e3a/);
  });
});
