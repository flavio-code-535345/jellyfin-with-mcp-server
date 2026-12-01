// Libraries: list, create, change, delete and scan them, and browse the folders the
// Jellyfin container can see.

import path from 'node:path';
import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import { describeErrorBody, JellyfinHttpError } from '../jellyfin-client.ts';
import {
  COLLECTION_TYPES,
  type FileSystemEntryInfo,
  type QueryResult,
  type TaskInfo,
  type VirtualFolderInfo,
} from '../jellyfin-types.ts';
import { findLibrary, findTask, listLibraries } from '../lookup.ts';
import { collectionTypeParam, type LibraryDefinition, libraryDefinition, patchTarget } from '../targets.ts';
import { restoreMasked } from '../unmask.ts';
import { compact, deepEqual, isPlainObject, type JsonObject, mergePatch, normalizeId, sleep } from '../util.ts';
import { confirmInput, defineTool, dryRunInput, runTaskAndWait, type Tool } from './common.ts';

const posix = path.posix;
const enc = encodeURIComponent;

function sameName(a: string | undefined, b: string): boolean {
  return a !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Normalizes a folder path as seen inside the Jellyfin container. */
export function cleanFolder(input: string): string {
  const trimmed = input.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    const stripped = trimmed.replace(/[\\/]+$/, '');
    // "D:" alone means the current folder on drive D, so a drive root keeps its separator.
    return /^[A-Za-z]:$/.test(stripped) ? `${stripped}${trimmed[2]}` : stripped || trimmed;
  }
  if (!trimmed.startsWith('/')) {
    throw new Error(`"${input}" is not an absolute folder path inside the Jellyfin container. In this stack media is mounted at /media, e.g. /media/movies.`);
  }
  const normalized = posix.normalize(trimmed);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

async function validateFolder(ctx: JellyfinContext, folder: string): Promise<void> {
  const response = await ctx.send('POST', '/Environment/ValidatePath', { body: { ValidateWritable: false, Path: folder, IsFile: false } });
  if (response.status < 300) return;
  if (response.status === 404) {
    throw new Error(`Folder not found inside the Jellyfin container: ${folder}. browse_server_paths lists what exists (media is mounted at /media).`);
  }
  throw new JellyfinHttpError('POST', '/Environment/ValidatePath', response.status, response.statusText, describeErrorBody(response.data));
}

async function countMedia(ctx: JellyfinContext, parentId: string | undefined, userId: string): Promise<number | undefined> {
  if (!parentId) return undefined;
  try {
    const result = await ctx.get<QueryResult<unknown>>('/Items', {
      query: { userId, parentId, recursive: true, filters: 'IsNotFolder', limit: 1, enableImages: false, enableUserData: false, enableTotalRecordCount: true },
    });
    return result.TotalRecordCount;
  } catch {
    return undefined;
  }
}

function optionsSummary(options: JsonObject | undefined): JsonObject | undefined {
  if (!options) return undefined;
  const typeOptions = Array.isArray(options.TypeOptions) ? options.TypeOptions.filter(isPlainObject) : [];
  const fetchers = Object.fromEntries(
    typeOptions.filter((entry) => typeof entry.Type === 'string').map((entry) => [entry.Type as string, entry.MetadataFetchers]),
  );
  return compact({
    Enabled: options.Enabled,
    EnableRealtimeMonitor: options.EnableRealtimeMonitor,
    PreferredMetadataLanguage: options.PreferredMetadataLanguage,
    MetadataCountryCode: options.MetadataCountryCode,
    SaveLocalMetadata: options.SaveLocalMetadata,
    MetadataSavers: options.MetadataSavers,
    EnableTrickplayImageExtraction: options.EnableTrickplayImageExtraction,
    EnableChapterImageExtraction: options.EnableChapterImageExtraction,
    AutomaticRefreshIntervalDays: options.AutomaticRefreshIntervalDays || undefined,
    MetadataFetchers: Object.keys(fetchers).length ? fetchers : undefined,
  });
}

interface OptionInfo {
  Name?: string | null;
  DefaultEnabled?: boolean;
}

interface AvailableTypeOptions {
  Type?: string | null;
  MetadataFetchers?: OptionInfo[];
  ImageFetchers?: OptionInfo[];
  SimilarItemProviders?: OptionInfo[];
  DefaultImageOptions?: unknown[];
}

export interface AvailableLibraryOptions {
  MetadataSavers?: OptionInfo[];
  MetadataReaders?: OptionInfo[];
  SubtitleFetchers?: OptionInfo[];
  LyricFetchers?: OptionInfo[];
  MediaSegmentProviders?: OptionInfo[];
  TypeOptions?: AvailableTypeOptions[];
}

function names(list: OptionInfo[] | undefined, pick?: (info: OptionInfo) => boolean): string[] {
  return (list ?? [])
    .filter((info) => !pick || pick(info))
    .map((info) => info.Name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
}

const enabledByDefault = (info: OptionInfo): boolean => Boolean(info.DefaultEnabled);
const disabledByDefault = (info: OptionInfo): boolean => !info.DefaultEnabled;

/** Library options as the dashboard's "Add Media Library" dialog fills them in for a new library. */
export function defaultLibraryOptions(available: AvailableLibraryOptions | undefined): JsonObject {
  const options: JsonObject = {
    Enabled: true,
    EnableRealtimeMonitor: true,
    EnablePhotos: true,
    EnableInternetProviders: true,
    SaveLocalMetadata: false,
  };
  if (!available) return options;
  return {
    ...options,
    MetadataSavers: names(available.MetadataSavers, enabledByDefault),
    LocalMetadataReaderOrder: names(available.MetadataReaders),
    DisabledSubtitleFetchers: names(available.SubtitleFetchers, disabledByDefault),
    SubtitleFetcherOrder: names(available.SubtitleFetchers),
    DisabledLyricFetchers: names(available.LyricFetchers, disabledByDefault),
    LyricFetcherOrder: names(available.LyricFetchers),
    DisabledMediaSegmentProviders: names(available.MediaSegmentProviders, disabledByDefault),
    MediaSegmentProviderOrder: names(available.MediaSegmentProviders),
    TypeOptions: (available.TypeOptions ?? [])
      .filter((type) => typeof type.Type === 'string' && type.Type)
      .map((type) => ({
        Type: type.Type,
        MetadataFetchers: names(type.MetadataFetchers, enabledByDefault),
        MetadataFetcherOrder: names(type.MetadataFetchers),
        ImageFetchers: names(type.ImageFetchers, enabledByDefault),
        ImageFetcherOrder: names(type.ImageFetchers),
        ImageOptions: type.DefaultImageOptions ?? [],
        ...(type.SimilarItemProviders
          ? { SimilarItemProviders: names(type.SimilarItemProviders, enabledByDefault), SimilarItemProviderOrder: names(type.SimilarItemProviders) }
          : {}),
      })),
  };
}

async function startLibraryRefresh(ctx: JellyfinContext, itemId: string): Promise<void> {
  await ctx.post(`/Items/${enc(itemId)}/Refresh`, undefined, {
    query: { metadataRefreshMode: 'Default', imageRefreshMode: 'Default', replaceAllMetadata: false, replaceAllImages: false },
  });
}

async function waitForLibraryRefresh(
  ctx: JellyfinContext,
  itemId: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const started = Date.now();
  let sawActive = false;
  let idleReadings = 0;
  let last: VirtualFolderInfo | undefined;
  while (Date.now() - started < timeoutMs && !signal.aborted) {
    await sleep(1000);
    last = (await listLibraries(ctx)).find((library) => library.ItemId !== undefined && normalizeId(library.ItemId) === normalizeId(itemId));
    if (!last) return { finished: false, note: 'The library disappeared during the scan.' };
    const status = last.RefreshStatus ?? 'Idle';
    if (status !== 'Idle') {
      sawActive = true;
      idleReadings = 0;
      continue;
    }
    // Between its steps (the library itself, then each of its folders) a refresh can read as
    // Idle for a moment, so one Idle reading after Queued or Active is not the end yet. A
    // refresh that never showed up was quick (or had nothing to do) once 5 seconds have passed.
    idleReadings++;
    if (sawActive ? idleReadings >= 2 : Date.now() - started >= 5000) {
      return { finished: true, seconds: Math.round((Date.now() - started) / 1000) };
    }
  }
  return compact({
    finished: false,
    status: last?.RefreshStatus,
    progressPercent: typeof last?.RefreshProgress === 'number' ? Math.round(last.RefreshProgress) : undefined,
    note: 'Still scanning; server_status shows the progress.',
  });
}

/** Waits until Jellyfin has set the library up (it has an id and options), for example after a rename. */
async function waitForLibrarySetup(ctx: JellyfinContext, name: string, timeoutMs: number): Promise<VirtualFolderInfo | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const library = (await listLibraries(ctx)).find((candidate) => sameName(candidate.Name, name));
    if (library?.ItemId && library.LibraryOptions) return library;
    if (Date.now() >= deadline) return undefined;
    await sleep(500);
  }
}

function isBusy(task: TaskInfo | undefined): boolean {
  return task?.State === 'Running' || task?.State === 'Cancelling';
}

function nonZero(counts: Record<string, number> | undefined): Record<string, number> | undefined {
  return counts ? Object.fromEntries(Object.entries(counts).filter(([, value]) => value)) : undefined;
}

async function listDirectory(ctx: JellyfinContext, folder: string, includeFiles: boolean, limit: number): Promise<Record<string, unknown>> {
  let entries: FileSystemEntryInfo[];
  try {
    entries =
      (await ctx.get<FileSystemEntryInfo[]>('/Environment/DirectoryContents', {
        query: { path: folder, includeFiles, includeDirectories: true },
      })) ?? [];
  } catch (error) {
    if (error instanceof JellyfinHttpError && error.status !== 401) {
      throw new Error(`Cannot list ${folder} (Jellyfin answered ${error.status}). It may not exist inside the container; browse_server_paths without a path lists the drives.`);
    }
    throw error;
  }
  const sorted = [...entries].sort(
    (a, b) => Number(a.Type !== 'Directory') - Number(b.Type !== 'Directory') || (a.Name ?? '').localeCompare(b.Name ?? ''),
  );
  const parent = folder.startsWith('/') && folder !== '/' ? posix.dirname(folder) : undefined;
  return compact({
    path: folder,
    parent,
    count: sorted.length,
    entries: sorted.slice(0, limit).map((entry) => (entry.Type === 'Directory' ? `${entry.Name}/` : entry.Name)),
    truncated: sorted.length > limit ? `showing ${limit} of ${sorted.length}; raise limit to see more` : undefined,
  });
}

const libraryInput = z.string().describe('Library name or id');

export const libraryTools: Tool[] = [
  defineTool({
    name: 'list_libraries',
    title: 'List libraries',
    description:
      'Lists the media libraries with their type, folders, item count, scan state and key options ' +
      '(includeOptions shows the full LibraryOptions, which update_library changes).',
    readOnly: true,
    input: {
      includeOptions: z.boolean().optional().default(false),
    },
    async run(args, ctx) {
      const userId = await ctx.adminUserId();
      const libraries = await listLibraries(ctx);
      return Promise.all(
        libraries.map(async (library) =>
          compact({
            name: library.Name,
            id: library.ItemId,
            type: library.CollectionType ?? 'mixed',
            locations: library.Locations,
            mediaItems: await countMedia(ctx, library.ItemId, userId),
            refresh:
              library.RefreshStatus && library.RefreshStatus !== 'Idle'
                ? `${library.RefreshStatus} ${Math.round(library.RefreshProgress ?? 0)}%`
                : undefined,
            options: args.includeOptions ? library.LibraryOptions : optionsSummary(library.LibraryOptions),
          }),
        ),
      );
    },
  }),

  defineTool({
    name: 'create_library',
    title: 'Create a library',
    description:
      'Adds a media library for folders inside the Jellyfin container (in this stack: under /media, see ' +
      'browse_server_paths) and starts a scan. Uses the same default options as the dashboard; pass options to ' +
      'override any LibraryOptions field, e.g. {"PreferredMetadataLanguage": "de", "EnableTrickplayImageExtraction": true}. ' +
      'Types: movies, tvshows, music, musicvideos, homevideos (photos and videos), books, boxsets, mixed.',
    input: {
      name: z.string().min(1).max(200).describe('Display name, e.g. "Movies"'),
      collectionType: z.enum(COLLECTION_TYPES).describe('What the library holds; decides how Jellyfin reads folder and file names'),
      paths: z.array(z.string()).min(1).describe('Folders inside the container, e.g. ["/media/movies"]'),
      options: z.record(z.string(), z.unknown()).optional().describe('LibraryOptions fields to set (PascalCase)'),
      scan: z.boolean().optional().default(true).describe('Scan right away (Jellyfin scans all libraries)'),
    },
    async run(args, ctx) {
      const name = args.name.trim();
      if (!name) throw new Error('The library name must not be empty');
      const before = await listLibraries(ctx);
      if (before.some((library) => sameName(library.Name, name))) {
        throw new Error(`A library named "${name}" already exists; update_library changes it`);
      }
      if (args.options && Object.keys(args.options).some((key) => key.toLowerCase() === 'pathinfos')) {
        throw new Error('Give the folders as paths, not as options.PathInfos');
      }
      // A new library has no current settings a masked secret could stand for.
      restoreMasked(args.options, undefined);
      const folders = [...new Set(args.paths.map(cleanFolder))];
      for (const folder of folders) await validateFolder(ctx, folder);

      const collectionType = collectionTypeParam(args.collectionType);
      const available = await ctx
        .get<AvailableLibraryOptions>('/Libraries/AvailableOptions', { query: { libraryContentType: collectionType, isNewLibrary: true } })
        .catch(() => undefined);
      const warnings: string[] = [];
      let options = defaultLibraryOptions(available);
      if (args.options) {
        const merged = mergePatch(options, args.options);
        options = merged.value as JsonObject;
        for (const { from, to } of merged.renamedKeys) warnings.push(`Matched "${from}" to "${to}"`);
        if (merged.newKeys.length) warnings.push(`Not default LibraryOptions fields (check the spelling with api_describe schema "LibraryOptions"): ${merged.newKeys.join(', ')}`);
      }
      options.PathInfos = folders.map((folder) => ({ Path: folder }));

      // Jellyfin does not start a scan while one is running, so a library added during a scan
      // would stay empty until the next one. In that case scan just the new library.
      const scanBusy = args.scan && isBusy(await findTask(ctx, 'RefreshLibrary').catch(() => undefined));
      await ctx.post('/Library/VirtualFolders', { LibraryOptions: options }, {
        query: { name, collectionType, refreshLibrary: args.scan && !scanBusy },
      });
      const after = await listLibraries(ctx);
      // Jellyfin may change the name to make a valid folder name, so fall back to the new entry.
      const created =
        after.find((library) => sameName(library.Name, name)) ?? after.find((library) => !before.some((old) => old.Name === library.Name));
      if (created?.Name && !sameName(created.Name, name)) warnings.push(`Jellyfin named the library "${created.Name}"`);
      let scanning = args.scan;
      let next = args.scan
        ? 'Jellyfin is scanning all libraries. list_libraries shows the progress; search_items shows what it found.'
        : 'scan_libraries scans it.';
      if (scanBusy) {
        if (created?.ItemId) {
          await startLibraryRefresh(ctx, created.ItemId);
          next = `A scan of all libraries was already running, so this library is scanned on its own. scan_libraries with library "${created.Name ?? name}" waits for it.`;
        } else {
          scanning = false;
          next = 'A scan of all libraries was already running; run scan_libraries once it has finished.';
        }
      }
      return compact({
        created: compact({ name: created?.Name ?? name, id: created?.ItemId, type: created?.CollectionType ?? 'mixed', locations: created?.Locations }),
        scanning: scanning || undefined,
        warnings,
        next,
      });
    },
  }),

  defineTool({
    name: 'update_library',
    title: 'Change a library',
    description:
      'Renames a library, adds or removes folders, and/or changes its LibraryOptions (send only the fields to change, ' +
      'e.g. {"EnableRealtimeMonitor": false, "AutomaticRefreshIntervalDays": 30}; list_libraries with includeOptions ' +
      'shows them all). Saves a snapshot first; restore_change_snapshot undoes folder and option changes. Renaming ' +
      'gives the library a new id and rescans it.',
    input: {
      library: libraryInput,
      newName: z.string().max(200).optional(),
      addPaths: z.array(z.string()).optional().describe('Folders to add, e.g. ["/media/movies-4k"]'),
      removePaths: z.array(z.string()).optional().describe('Folders to remove from the library (files are not touched)'),
      options: z.record(z.string(), z.unknown()).optional().describe('LibraryOptions fields to change (PascalCase)'),
      scan: z.boolean().optional().describe('Scan the library afterwards (default: when folders changed)'),
      dryRun: dryRunInput,
    },
    async run(args, ctx) {
      const library = await findLibrary(ctx, args.library);
      const current = libraryDefinition(library);
      const warnings: string[] = [];
      if (args.options && Object.keys(args.options).some((key) => key.toLowerCase() === 'pathinfos')) {
        throw new Error('Change folders with addPaths and removePaths, not options.PathInfos');
      }

      const added = [...new Set((args.addPaths ?? []).map(cleanFolder))].filter((folder) => !current.Locations.includes(folder));
      const removed = (args.removePaths ?? []).map((input) => {
        const folder = cleanFolder(input);
        const match = current.Locations.find((location) => cleanFolder(location) === folder);
        if (!match) throw new Error(`"${input}" is not a folder of library "${current.Name}". Its folders: ${current.Locations.join(', ')}`);
        return match;
      });
      for (const folder of added) await validateFolder(ctx, folder);
      const locations = [...current.Locations.filter((location) => !removed.includes(location)), ...added].sort((a, b) => a.localeCompare(b));
      if (locations.length === 0) throw new Error('A library needs at least one folder; delete_library removes the whole library');

      let libraryOptions = current.LibraryOptions;
      let newKeys: string[] = [];
      if (args.options) {
        const merged = mergePatch(current.LibraryOptions, args.options);
        libraryOptions = merged.value as JsonObject;
        newKeys = merged.newKeys.map((key) => `LibraryOptions.${key}`);
        for (const { from, to } of merged.renamedKeys) warnings.push(`Matched "${from}" to the existing key "${to}"`);
      }

      const newName = args.newName?.trim();
      const rename = newName && newName !== current.Name ? newName : undefined;
      if (rename && (await listLibraries(ctx)).some((other) => sameName(other.Name, rename) && !sameName(other.Name, current.Name))) {
        throw new Error(`Another library is already named "${rename}"`);
      }

      const label = `update_library ${current.Name}`;
      if (args.dryRun) {
        const next: LibraryDefinition = { ...current, Locations: locations, LibraryOptions: libraryOptions };
        const result = await patchTarget(ctx, { kind: 'library-definition', name: current.Name }, next, { mode: 'replace', dryRun: true, label, newKeys });
        return compact({
          ...result,
          rename: rename ? `Would rename "${current.Name}" to "${rename}"` : undefined,
          warnings: [...warnings, ...(result.warnings ?? [])],
        });
      }

      let name = current.Name;
      let scanning = false;
      const renamed = rename ? `Renamed "${current.Name}" to "${rename}" (update_library with newName renames it back)` : undefined;
      if (rename) {
        // Jellyfin moves the library folder. With refreshLibrary it then sets the library up
        // again (new id) and rescans it; without, the library has no id or options until the
        // next scan, so nothing else could be changed.
        await ctx.post('/Library/VirtualFolders/Name', undefined, { query: { name: current.Name, newName: rename, refreshLibrary: true } });
        name = rename;
        scanning = true;
        const otherChanges = !deepEqual(locations, current.Locations) || !deepEqual(libraryOptions, current.LibraryOptions);
        if (!otherChanges) return compact({ applied: true, renamed, scanning, warnings });
        if (!(await waitForLibrarySetup(ctx, rename, 30_000))) {
          warnings.push('Jellyfin has not finished setting up the renamed library, so the folder and option changes were not applied. Run update_library again in a moment.');
          return compact({ applied: true, renamed, scanning, warnings });
        }
      }
      const next: LibraryDefinition = { ...current, Name: name, Locations: locations, LibraryOptions: libraryOptions };
      const result = await patchTarget(ctx, { kind: 'library-definition', name }, next, { mode: 'replace', label, newKeys });

      if (args.scan ?? (added.length > 0 || removed.length > 0)) {
        const updated = (await listLibraries(ctx)).find((candidate) => sameName(candidate.Name, name));
        if (updated?.ItemId) {
          await startLibraryRefresh(ctx, updated.ItemId);
          scanning = true;
        }
      }
      return compact({
        ...result,
        applied: result.applied || Boolean(rename),
        renamed,
        scanning: scanning || undefined,
        warnings: [...warnings, ...(result.warnings ?? [])],
      });
    },
  }),

  defineTool({
    name: 'delete_library',
    title: 'Delete a library',
    description:
      'Removes a library from Jellyfin. The media files are not touched, but Jellyfin forgets the library, its ' +
      'metadata and images. Without confirm: true it only shows what would be deleted. Saves a snapshot, so ' +
      'restore_change_snapshot can recreate the library (a scan then rebuilds the metadata).',
    destructive: true,
    input: {
      library: libraryInput,
      confirm: confirmInput,
    },
    async run(args, ctx) {
      const library = await findLibrary(ctx, args.library);
      const definition = libraryDefinition(library);
      if (!args.confirm) {
        return {
          wouldDelete: compact({
            name: definition.Name,
            type: definition.CollectionType ?? 'mixed',
            locations: definition.Locations,
            mediaItems: await countMedia(ctx, library.ItemId, await ctx.adminUserId()),
          }),
          note: 'Nothing was deleted. Call again with confirm: true to delete it.',
        };
      }
      const snapshot = await ctx.snapshots.save(`delete_library ${definition.Name}`, { kind: 'library-definition', name: definition.Name }, definition);
      await ctx.del('/Library/VirtualFolders', { query: { name: definition.Name, refreshLibrary: true } });
      return {
        deleted: definition.Name,
        snapshotId: snapshot.id,
        note: `The media files are untouched. restore_change_snapshot with id "${snapshot.id}" recreates the library.`,
      };
    },
  }),

  defineTool({
    name: 'scan_libraries',
    title: 'Scan libraries',
    description:
      'Scans one library (or all of them) for new, changed and removed files, like "Scan library" in the dashboard, ' +
      'and by default waits for the scan to finish. If that library is being scanned already, waits for that scan ' +
      'instead. If a scan of all libraries is already running, it may miss changes made after it started, so this ' +
      'waits for it and then scans again. Long scans keep running after the timeout.',
    input: {
      library: libraryInput.optional().describe('Library name or id; leave out to scan all libraries'),
      wait: z.boolean().optional().default(true),
      timeoutSeconds: z.number().int().min(5).max(3600).optional().default(120),
    },
    async run(args, ctx, extra) {
      const userId = await ctx.adminUserId();
      const timeoutMs = args.timeoutSeconds * 1000;
      if (args.library) {
        const library = await findLibrary(ctx, args.library);
        if (!library.ItemId) {
          throw new Error(`Jellyfin has not set up library "${library.Name}" yet (it has no id). Try again in a moment, or scan all libraries (scan_libraries without a library).`);
        }
        const alreadyScanning = Boolean(library.RefreshStatus && library.RefreshStatus !== 'Idle');
        if (!alreadyScanning) await startLibraryRefresh(ctx, library.ItemId);
        const already = alreadyScanning ? { alreadyScanning: true } : {};
        if (!args.wait) return { library: library.Name, scanning: true, ...already, note: 'list_libraries shows the progress.' };
        const outcome = await waitForLibraryRefresh(ctx, library.ItemId, timeoutMs, extra.signal);
        return { library: library.Name, ...already, ...outcome, mediaItems: await countMedia(ctx, library.ItemId, userId) };
      }

      const deadline = Date.now() + timeoutMs;
      let task = await findTask(ctx, 'RefreshLibrary');
      let waitedForEarlierScan = false;
      if (isBusy(task)) {
        // Jellyfin ignores a start request while the scan runs.
        if (!args.wait) {
          return {
            task: task.Name,
            started: false,
            alreadyRunning: true,
            note: 'A scan started earlier is still running and may miss libraries and folders added since. Run scan_libraries again once it has finished (list_tasks shows its progress).',
          };
        }
        const earlier = await runTaskAndWait(ctx, task, { wait: true, timeoutMs, signal: extra.signal });
        if (earlier.finished !== true) {
          return { ...earlier, note: 'A scan started earlier is still running; run scan_libraries again once it has finished, so changes made since it started are picked up.' };
        }
        waitedForEarlierScan = true;
        task = await findTask(ctx, 'RefreshLibrary');
      }
      const outcome = await runTaskAndWait(ctx, task, {
        wait: args.wait,
        timeoutMs: Math.max(deadline - Date.now(), 5000),
        signal: extra.signal,
      });
      const earlier = waitedForEarlierScan ? { waitedForEarlierScan } : {};
      if (!args.wait) return { ...outcome, ...earlier };
      const counts = await ctx.get<Record<string, number>>('/Items/Counts', { query: { userId } }).catch(() => undefined);
      return { ...outcome, ...earlier, itemCounts: nonZero(counts) };
    },
  }),

  defineTool({
    name: 'browse_server_paths',
    title: 'Browse folders on the server',
    description:
      'Lists folders (and optionally files) as the Jellyfin container sees them, to find the paths for create_library. ' +
      'Without a path it shows the drives and the contents of /media, where this stack mounts the media (read-only).',
    readOnly: true,
    input: {
      path: z.string().optional().describe('Folder to list, e.g. "/media/movies"'),
      includeFiles: z.boolean().optional().default(false),
      limit: z.number().int().min(1).max(5000).optional().default(500),
    },
    async run(args, ctx) {
      if (args.path) return listDirectory(ctx, cleanFolder(args.path), args.includeFiles, args.limit);
      const [drives, media] = await Promise.allSettled([
        ctx.get<FileSystemEntryInfo[]>('/Environment/Drives'),
        listDirectory(ctx, '/media', args.includeFiles, args.limit),
      ]);
      return {
        drives: drives.status === 'fulfilled' ? (drives.value ?? []).map((drive) => drive.Path ?? drive.Name) : `unavailable: ${String(drives.reason)}`,
        media: media.status === 'fulfilled' ? media.value : 'No /media folder in the container (the compose file mounts MEDIA_PATH there).',
        hint: 'Pass a path to list a folder. Library folders are typically /media/movies, /media/tv, /media/music.',
      };
    },
  }),
];
