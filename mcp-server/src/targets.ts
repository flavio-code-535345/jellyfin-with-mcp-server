// "Targets" are the configuration objects tools change: server configuration, named
// configurations (branding, encoding, …), plugin configuration, library options, item
// metadata, user policy and so on. Every change goes through patchTarget(), which reads
// the current state, merges the patch, shows a diff, saves a snapshot, writes, and reads
// the result back to verify that Jellyfin kept the change.

import type { Api } from './context.ts';
import type { TaskInfo, UserDto, VirtualFolderInfo } from './jellyfin-types.ts';
import { listLibraries, NotFoundError } from './lookup.ts';
import type { SnapshotStore } from './snapshots.ts';
import { restoreMasked } from './unmask.ts';
import {
  clone,
  deepEqual,
  diff,
  getByKeys,
  isPlainObject,
  type JsonObject,
  mergePatch,
  normalizeId,
  summarizeChanges,
  summarizeValue,
} from './util.ts';

export type Target =
  | { kind: 'server-config' }
  | { kind: 'named-config'; key: string }
  | { kind: 'plugin-config'; pluginId: string; pluginName?: string }
  | { kind: 'library-options'; libraryId: string; libraryName?: string }
  | { kind: 'library-definition'; name: string }
  | { kind: 'item'; itemId: string; itemName?: string }
  | { kind: 'user-policy'; userId: string; userName?: string }
  | { kind: 'user-configuration'; userId: string; userName?: string }
  | { kind: 'task-triggers'; taskId: string; taskName?: string }
  | { kind: 'plugin-repositories' };

export interface TargetContext extends Api {
  snapshots: SnapshotStore;
}

/** What a library-definition target stores: enough to recreate a deleted library. */
export interface LibraryDefinition {
  Name: string;
  CollectionType: string | null;
  Locations: string[];
  LibraryOptions: JsonObject;
}

export function describeTarget(target: Target): string {
  switch (target.kind) {
    case 'server-config':
      return 'server configuration';
    case 'named-config':
      return `"${target.key}" configuration`;
    case 'plugin-config':
      return `configuration of plugin ${target.pluginName ? `"${target.pluginName}"` : target.pluginId}`;
    case 'library-options':
      return `options of library ${target.libraryName ? `"${target.libraryName}"` : target.libraryId}`;
    case 'library-definition':
      return `library "${target.name}"`;
    case 'item':
      return `metadata of item ${target.itemName ? `"${target.itemName}" (${target.itemId})` : target.itemId}`;
    case 'user-policy':
      return `policy of user ${target.userName ? `"${target.userName}"` : target.userId}`;
    case 'user-configuration':
      return `preferences of user ${target.userName ? `"${target.userName}"` : target.userId}`;
    case 'task-triggers':
      return `triggers of task ${target.taskName ? `"${target.taskName}"` : target.taskId}`;
    case 'plugin-repositories':
      return 'plugin repositories';
  }
}

const enc = encodeURIComponent;

function sameName(a: string | undefined, b: string): boolean {
  return a !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase();
}

async function libraryById(api: Api, libraryId: string): Promise<VirtualFolderInfo> {
  const library = (await listLibraries(api)).find(
    (candidate) => candidate.ItemId !== undefined && normalizeId(candidate.ItemId) === normalizeId(libraryId),
  );
  if (!library) throw new NotFoundError(`Library ${libraryId} no longer exists`);
  return library;
}

/**
 * The library as a definition. Locations are sorted and PathInfos (which repeat the
 * locations) are left out of the options, so comparing two definitions only shows real
 * differences.
 */
export function libraryDefinition(library: VirtualFolderInfo): LibraryDefinition {
  const { PathInfos: _pathInfos, ...options } = clone(library.LibraryOptions ?? {});
  return {
    Name: library.Name ?? '',
    CollectionType: library.CollectionType ?? null,
    Locations: [...(library.Locations ?? [])].sort((a, b) => a.localeCompare(b)),
    LibraryOptions: options,
  };
}

/** Jellyfin wants no collectionType for mixed libraries. */
export function collectionTypeParam(collectionType: string | null | undefined): string | undefined {
  return !collectionType || collectionType === 'mixed' ? undefined : collectionType;
}

export async function readTarget(api: Api, target: Target): Promise<unknown> {
  switch (target.kind) {
    case 'server-config':
      return api.get('/System/Configuration');
    case 'named-config':
      return api.get(`/System/Configuration/${enc(target.key)}`);
    case 'plugin-config':
      return api.get(`/Plugins/${enc(target.pluginId)}/Configuration`);
    case 'library-options':
      return (await libraryById(api, target.libraryId)).LibraryOptions ?? {};
    case 'library-definition': {
      const library = (await listLibraries(api)).find((candidate) => sameName(candidate.Name, target.name));
      if (!library) return null;
      // Jellyfin reports no id and no options for a library it has not set up yet (for example
      // right after a rename); comparing or saving such a definition would lose the options.
      if (!library.ItemId || !library.LibraryOptions) {
        throw new Error(
          `Jellyfin has not finished setting up library "${library.Name ?? target.name}" (it has no id or options yet). Try again in a few seconds; if it stays that way, scan_libraries without a library sets it up.`,
        );
      }
      return libraryDefinition(library);
    }
    case 'item':
      return api.get(`/Items/${enc(target.itemId)}`, { query: { userId: await api.adminUserId() } });
    case 'user-policy':
      return (await api.get<UserDto>(`/Users/${enc(target.userId)}`)).Policy ?? {};
    case 'user-configuration':
      return (await api.get<UserDto>(`/Users/${enc(target.userId)}`)).Configuration ?? {};
    case 'task-triggers':
      return (await api.get<TaskInfo>(`/ScheduledTasks/${enc(target.taskId)}`)).Triggers ?? [];
    case 'plugin-repositories':
      return (await api.get('/Repositories')) ?? [];
  }
}

export async function writeTarget(api: Api, target: Target, value: unknown): Promise<void> {
  switch (target.kind) {
    case 'server-config':
      await api.post('/System/Configuration', value);
      return;
    case 'named-config':
      await api.post(`/System/Configuration/${enc(target.key)}`, value);
      return;
    case 'plugin-config':
      await api.post(`/Plugins/${enc(target.pluginId)}/Configuration`, value);
      return;
    case 'library-options':
      await api.post('/Library/VirtualFolders/LibraryOptions', { Id: target.libraryId, LibraryOptions: value });
      return;
    case 'library-definition':
      await writeLibraryDefinition(api, target.name, value);
      return;
    case 'item':
      await api.post(`/Items/${enc(target.itemId)}`, value);
      return;
    case 'user-policy':
      await api.post(`/Users/${enc(target.userId)}/Policy`, value);
      return;
    case 'user-configuration':
      await api.post('/Users/Configuration', value, { query: { userId: target.userId } });
      return;
    case 'task-triggers':
      await api.post(`/ScheduledTasks/${enc(target.taskId)}/Triggers`, value);
      return;
    case 'plugin-repositories':
      await api.post('/Repositories', value);
      return;
  }
}

/** Makes the library match a saved definition: recreates it, or reconciles folders and options. */
async function writeLibraryDefinition(api: Api, name: string, value: unknown): Promise<void> {
  if (!isPlainObject(value)) {
    throw new Error(
      `This snapshot records that library "${name}" did not exist yet. To remove the library, use delete_library.`,
    );
  }
  const definition = value as unknown as LibraryDefinition;
  const locations = definition.Locations ?? [];
  const existing = (await listLibraries(api)).find((candidate) => sameName(candidate.Name, name));

  if (!existing) {
    const options = { ...clone(definition.LibraryOptions ?? {}), PathInfos: locations.map((path) => ({ Path: path })) };
    await api.post('/Library/VirtualFolders', { LibraryOptions: options }, {
      query: { name: definition.Name || name, collectionType: collectionTypeParam(definition.CollectionType), refreshLibrary: true },
    });
    return;
  }

  const libraryName = existing.Name ?? name;
  const current = existing.Locations ?? [];
  for (const path of locations.filter((path) => !current.includes(path))) {
    await api.post('/Library/VirtualFolders/Paths', { Name: libraryName, PathInfo: { Path: path } }, { query: { refreshLibrary: false } });
  }
  for (const path of current.filter((path) => !locations.includes(path))) {
    await api.del('/Library/VirtualFolders/Paths', { query: { name: libraryName, path, refreshLibrary: false } });
  }
  if (existing.ItemId) {
    const refreshed = await libraryById(api, existing.ItemId);
    const options = { ...clone(definition.LibraryOptions ?? {}), PathInfos: refreshed.LibraryOptions?.PathInfos ?? [] };
    await api.post('/Library/VirtualFolders/LibraryOptions', { Id: existing.ItemId, LibraryOptions: options });
  }
}

export interface PatchOptions {
  dryRun?: boolean;
  /** Short description for the snapshot, e.g. "update_config EnableMetrics". */
  label: string;
  /** merge (default): deep-merge the patch into the current value. replace: write the value as given. */
  mode?: 'merge' | 'replace';
  /** Returns an error message to refuse the change, given the merged value and the current value. */
  validate?: (next: unknown, current: unknown) => string | undefined;
  /** Skip "unknown key" notes, for objects whose null fields Jellyfin omits (items). */
  quietNewKeys?: boolean;
  /** replace mode: dot paths the caller added that the current value does not have. */
  newKeys?: string[];
  /** The patch is a saved state, not something copied from tool output: write it exactly as it is. */
  literal?: boolean;
}

export interface PatchResult {
  target: string;
  applied: boolean;
  dryRun: boolean;
  snapshotId?: string;
  changeCount: number;
  changes: Array<Record<string, unknown>>;
  warnings?: string[];
  note?: string;
}

export async function patchTarget(ctx: TargetContext, target: Target, input: unknown, options: PatchOptions): Promise<PatchResult> {
  const description = describeTarget(target);
  const current = await readTarget(ctx, target);
  // From here on everything is real values; they are masked again only in what is returned.
  const patch = options.literal ? input : restoreMasked(input, current);
  const warnings: string[] = [];
  let next: unknown;
  let newKeys: string[] = options.newKeys ?? [];

  if (options.mode === 'replace') {
    next = clone(patch);
  } else {
    if (!isPlainObject(patch)) throw new Error('The patch must be a JSON object of the keys to change');
    if (!isPlainObject(current)) throw new Error(`The ${description} is not a JSON object, so it cannot be patched`);
    const merged = mergePatch(current, patch);
    next = merged.value;
    newKeys = merged.newKeys;
    for (const { from, to } of merged.renamedKeys) warnings.push(`Matched "${from}" to the existing key "${to}"`);
  }

  const refusal = options.validate?.(next, current);
  if (refusal) throw new Error(refusal);

  const changes = diff(current, next);
  const base = { target: description, dryRun: Boolean(options.dryRun), changeCount: changes.length, changes: summarizeChanges(changes) };
  if (changes.length === 0) {
    return { ...base, applied: false, note: 'Nothing to change: the values already match.', ...(warnings.length ? { warnings } : {}) };
  }
  if (options.dryRun) {
    if (newKeys.length > 0 && !options.quietNewKeys) {
      warnings.push(
        `Not in the current ${description}: ${newKeys.join(', ')}. They may be unset (Jellyfin omits null values) or misspelled; applying will show whether Jellyfin keeps them.`,
      );
    }
    return { ...base, applied: false, note: 'Dry run: nothing was written.', ...(warnings.length ? { warnings } : {}) };
  }

  const snapshot = await ctx.snapshots.save(options.label, target, current);
  await writeTarget(ctx, target, next);

  let after: unknown;
  try {
    after = await readTarget(ctx, target);
  } catch (error) {
    warnings.push(`The change was sent, but reading it back failed: ${(error as Error).message}`);
  }
  if (after !== undefined) {
    const notKept = changes.filter((change) => !deepEqual(getByKeys(after, change.keys), getByKeys(next, change.keys)));
    for (const change of notKept.slice(0, 20)) {
      const isNew = newKeys.some((key) => key.toLowerCase() === change.path.toLowerCase());
      warnings.push(
        isNew
          ? `"${change.path}" is not a known setting: Jellyfin ignored it`
          : `"${change.path}" reads back as ${JSON.stringify(summarizeValue(getByKeys(after, change.keys), 120))}, not the value sent (Jellyfin normalized or ignored it)`,
      );
    }
    if (notKept.length > 20) warnings.push(`…and ${notKept.length - 20} more values that read back differently`);
  }

  return {
    ...base,
    applied: true,
    snapshotId: snapshot.id,
    note: `Saved the previous state as snapshot ${snapshot.id}; restore_change_snapshot undoes this change.`,
    ...(warnings.length ? { warnings } : {}),
  };
}

const GUID = '[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}';

/**
 * Maps a raw API write to the target it changes, so api_request can snapshot it first.
 * Returns undefined for requests that do not overwrite a known configuration object.
 */
export function targetForRequest(method: string, path: string, query: Record<string, unknown>, body: unknown): Target | undefined {
  const verb = method.toUpperCase();
  const clean = path.split('?')[0]?.replace(/\/+$/, '') ?? '';
  const lower = clean.toLowerCase();
  const queryValue = (name: string): string | undefined => {
    const key = Object.keys(query).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    const value = key === undefined ? undefined : query[key];
    return typeof value === 'string' && value ? value : undefined;
  };

  if (verb === 'POST') {
    if (lower === '/system/configuration') return { kind: 'server-config' };
    let match = /^\/system\/configuration\/([^/]+)$/i.exec(clean);
    if (match?.[1]) return { kind: 'named-config', key: decodeURIComponent(match[1]) };
    match = new RegExp(`^/plugins/(${GUID})/configuration$`, 'i').exec(clean);
    if (match?.[1]) return { kind: 'plugin-config', pluginId: match[1] };
    match = new RegExp(`^/users/(${GUID})/policy$`, 'i').exec(clean);
    if (match?.[1]) return { kind: 'user-policy', userId: match[1] };
    if (lower === '/users/configuration') {
      const userId = queryValue('userId');
      return userId ? { kind: 'user-configuration', userId } : undefined;
    }
    match = new RegExp(`^/scheduledtasks/([^/]+)/triggers$`, 'i').exec(clean);
    if (match?.[1]) return { kind: 'task-triggers', taskId: decodeURIComponent(match[1]) };
    if (lower === '/repositories') return { kind: 'plugin-repositories' };
    match = new RegExp(`^/items/(${GUID})$`, 'i').exec(clean);
    if (match?.[1]) return { kind: 'item', itemId: match[1] };
    if (lower === '/library/virtualfolders/libraryoptions' && isPlainObject(body) && typeof body.Id === 'string') {
      return { kind: 'library-options', libraryId: body.Id };
    }
  }
  if (verb === 'DELETE' && lower === '/library/virtualfolders') {
    const name = queryValue('name');
    return name ? { kind: 'library-definition', name } : undefined;
  }
  return undefined;
}
