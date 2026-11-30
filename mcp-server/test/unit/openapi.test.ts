import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { OpenApiIndex, tokenize } from '../../src/openapi.ts';

// A subset of the OpenAPI document Jellyfin 12.4 serves at /api-docs/openapi.json.
const spec: unknown = JSON.parse(readFileSync(new URL('../fixtures/openapi-subset.json', import.meta.url), 'utf8'));
const index = new OpenApiIndex(spec);

test('tokenize splits names into stemmed words', () => {
  assert.deepEqual(tokenize('GetVirtualFolders'), ['get', 'virtual', 'folder']);
  assert.deepEqual(tokenize('Libraries'), ['library']);
  assert.deepEqual(tokenize('APIKeys'), ['api', 'key']);
  assert.deepEqual(tokenize('/Library/VirtualFolders/{itemId}'), ['library', 'virtual', 'folder', 'item', 'id']);
  assert.deepEqual(tokenize('boxes classes a'), ['box', 'class']);
});

test('refuses documents that are not OpenAPI', () => {
  assert.throws(() => new OpenApiIndex(null), /not return a valid OpenAPI document/);
  assert.throws(() => new OpenApiIndex({ info: {} }), /not return a valid OpenAPI document/);
});

test('reads the operations, tags and schemas', () => {
  assert.equal(index.version, '12.4.0');
  assert.ok(index.operations.length > 50);
  const tags = index.tags();
  assert.deepEqual(
    tags.map((tag) => tag.tag),
    [...tags.map((tag) => tag.tag)].sort((a, b) => a.localeCompare(b)),
  );
  assert.equal(tags.find((tag) => tag.tag === 'LibraryStructure')?.operations, 7);
  assert.equal(index.hasSchema('VirtualFolderInfo'), true);
  assert.equal(index.hasSchema('Nope'), false);
});

describe('search', () => {
  test('finds endpoints by words', () => {
    const hits = index.search('virtual folders', { limit: 5 });
    assert.equal(hits[0]?.operationId, 'GetVirtualFolders');
    assert.ok(hits.some((hit) => hit.operationId === 'AddVirtualFolder'));
    assert.deepEqual(
      index.search('api keys', { limit: 3 }).map((hit) => hit.operationId).sort(),
      ['CreateKey', 'GetKeys', 'RevokeKey'],
    );
  });

  test('ranks a path prefix first', () => {
    const hits = index.search('/Library/VirtualFolders', { limit: 10 });
    assert.ok(hits.slice(0, 7).every((hit) => hit.path.startsWith('/Library/VirtualFolders')));
  });

  test('filters by method and by tag, however the tag is written', () => {
    const posts = index.search('virtual folders', { method: 'post' });
    assert.ok(posts.length > 0 && posts.every((hit) => hit.method === 'POST'));
    for (const tag of ['LibraryStructure', 'library structure', 'librarystructure']) {
      assert.equal(index.search('', { tag }).length, 7, tag);
    }
    const plugins = index.search('', { tag: 'Plugins' });
    assert.ok(plugins.length > 0 && plugins.every((hit) => hit.tags.includes('Plugin')));
  });

  test('leaves out deprecated endpoints unless asked', () => {
    assert.equal(index.search('startup user').some((hit) => hit.deprecated), false);
    assert.equal(index.search('startup user', { includeDeprecated: true }).some((hit) => hit.deprecated), true);
  });
});

describe('find and describe', () => {
  test('finds by operation id, exact path or path template', () => {
    const add = index.find({ operationId: 'addvirtualfolder' });
    assert.equal(add?.method, 'POST');
    assert.equal(add?.path, '/Library/VirtualFolders');
    assert.equal(index.find({ method: 'get', path: '/Items/0123456789abcdef0123456789abcdef' })?.path, '/Items/{itemId}');
    assert.equal(index.find({ path: '/System/Info/' })?.path, '/System/Info');
    assert.equal(index.find({ operationId: 'NoSuchOperation' }), undefined);
    assert.equal(index.find({}), undefined);
  });

  test('describes parameters, body and authorization', () => {
    const add = index.find({ operationId: 'AddVirtualFolder' });
    assert.ok(add);
    const described = index.describeOperation(add);
    assert.deepEqual(described.auth, ['FirstTimeSetupOrElevated', 'DefaultAuthorization']);
    const parameters = described.parameters as Array<{ name: string; type: string }>;
    assert.match(parameters.find((param) => param.name === 'collectionType')?.type ?? '', /^CollectionTypeOptions\??\s\(movies \| tvshows/);
    const body = described.requestBody as { contentType: string; schema: Record<string, unknown> };
    assert.equal(body.contentType, 'application/json');
    assert.equal(body.schema['(schema)'], 'AddVirtualFolderDto');
    assert.equal((body.schema.LibraryOptions as Record<string, unknown>)['(schema)'], 'LibraryOptions');

    const info = index.find({ method: 'GET', path: '/System/Info/Public' });
    assert.ok(info);
    assert.equal(index.describeOperation(info).auth, 'none (anonymous)');
  });

  test('describes schemas', () => {
    const schema = index.describeSchema('VirtualFolderInfo') as Record<string, unknown>;
    assert.equal(schema.Name, 'string?');
    assert.equal(schema.Locations, '[string]?');
    assert.equal((schema.LibraryOptions as Record<string, unknown>).Enabled, 'boolean');
    assert.equal(index.describeSchema('Nope'), undefined);
  });
});
