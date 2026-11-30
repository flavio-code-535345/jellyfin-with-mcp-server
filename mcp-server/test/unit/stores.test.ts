import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setLogLevel } from '../../src/log.ts';
import { SnapshotStore } from '../../src/snapshots.ts';
import { atomicWrite, StateStore } from '../../src/state-store.ts';

let root = '';
let counter = 0;
const freshDir = (): string => path.join(root, `dir-${(counter += 1)}`);

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'jellyfin-mcp-stores-'));
  // The fallback tests log warnings on purpose.
  setLogLevel('error');
});
after(async () => {
  setLogLevel('info');
  await rm(root, { recursive: true, force: true });
});

/** A directory that cannot be created: it would live inside a file. */
async function unwritableDir(): Promise<string> {
  const file = path.join(root, `file-${(counter += 1)}`);
  await writeFile(file, 'not a directory');
  return path.join(file, 'state');
}

describe('SnapshotStore', () => {
  test('saves, lists newest first and reads back', async () => {
    const store = new SnapshotStore(freshDir(), 10);
    await store.init();
    assert.equal(store.isPersistent, true);
    const first = await store.save('update_config ServerName', { kind: 'server-config' }, { ServerName: 'Old' });
    assert.match(first.id, /^\d{8}T\d{9}Z-update-config-servername-[0-9a-f]{4}$/);
    assert.equal(first.createdAt, new Date(first.createdAt).toISOString());
    const second = await store.save('set_branding', { kind: 'named-config', key: 'branding' }, { CustomCss: '' });
    assert.deepEqual(
      (await store.list()).map((summary) => summary.id),
      [second.id, first.id],
    );
    assert.deepEqual(await store.get(first.id), first);
    assert.equal(await store.count(), 2);
  });

  test('keeps creation order within the same second and prunes the oldest', async () => {
    const dir = freshDir();
    const store = new SnapshotStore(dir, 3);
    await store.init();
    // Labels in reverse alphabetical order, so sorting by label would give the wrong order.
    const saved = [];
    for (const label of ['zeta', 'mu', 'alpha', 'beta']) saved.push(await store.save(label, { kind: 'server-config' }, { label }));
    assert.deepEqual(
      (await store.list()).map((summary) => summary.label),
      ['beta', 'alpha', 'mu'],
    );
    assert.equal(await store.count(), 3);
    assert.equal(await store.get(saved[0]?.id ?? ''), undefined, 'the oldest snapshot was pruned');
    assert.equal((await readdir(dir)).length, 3);
    assert.deepEqual(
      (await store.list(2)).map((summary) => summary.label),
      ['beta', 'alpha'],
    );
  });

  test('survives a restart', async () => {
    const dir = freshDir();
    const store = new SnapshotStore(dir, 10);
    await store.init();
    const record = await store.save('update_user', { kind: 'user-policy', userId: 'u1' }, { IsAdministrator: false });
    const reopened = new SnapshotStore(dir, 10);
    await reopened.init();
    assert.deepEqual(await reopened.get(record.id), record);
    assert.deepEqual(await reopened.list(), [{ id: record.id, createdAt: record.createdAt, label: record.label, target: record.target }]);
  });

  test('refuses ids that are not snapshot ids', async () => {
    const store = new SnapshotStore(freshDir(), 10);
    await store.init();
    assert.equal(await store.get('../../etc/passwd'), undefined);
    assert.equal(await store.get('20261130T100000000Z-missing-abcd'), undefined);
  });

  test('keeps snapshots in memory when the directory is not writable', async () => {
    const store = new SnapshotStore(await unwritableDir(), 2);
    await store.init();
    assert.equal(store.isPersistent, false);
    const records = [];
    for (const label of ['one', 'two', 'three']) records.push(await store.save(label, { kind: 'server-config' }, {}));
    assert.deepEqual(
      (await store.list()).map((summary) => summary.label),
      ['three', 'two'],
    );
    assert.equal(await store.get(records[0]?.id ?? ''), undefined);
    assert.deepEqual(await store.get(records[2]?.id ?? ''), records[2]);
  });
});

describe('StateStore', () => {
  test('reads, writes and removes values', async () => {
    const store = new StateStore(freshDir());
    await store.init();
    assert.equal(await store.read('api-key'), undefined);
    await store.write('api-key', 'value\n');
    assert.equal(await store.read('api-key'), 'value');
    await store.write('api-key', '  ');
    assert.equal(await store.read('api-key'), undefined, 'blank counts as missing');
    await store.write('api-key', 'again');
    await store.remove('api-key');
    assert.equal(await store.read('api-key'), undefined);
    await store.remove('api-key');
  });

  test('keeps the device id across restarts', async () => {
    const dir = freshDir();
    const store = new StateStore(dir);
    await store.init();
    const id = await store.deviceId();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(await store.deviceId(), id);
    const reopened = new StateStore(dir);
    await reopened.init();
    assert.equal(await reopened.deviceId(), id);
  });

  test('works from memory when the directory is not writable', async () => {
    const store = new StateStore(await unwritableDir());
    await store.init();
    assert.equal(store.isPersistent, false);
    await store.write('api-key', 'value');
    assert.equal(await store.read('api-key'), 'value');
    await store.remove('api-key');
    assert.equal(await store.read('api-key'), undefined);
  });

  test('atomicWrite replaces the file and leaves no temporary files', async () => {
    const dir = freshDir();
    const store = new StateStore(dir);
    await store.init();
    const file = path.join(dir, 'data.json');
    await atomicWrite(file, 'one');
    await atomicWrite(file, 'two');
    assert.equal(await readFile(file, 'utf8'), 'two');
    assert.deepEqual(await readdir(dir), ['data.json']);
  });
});
