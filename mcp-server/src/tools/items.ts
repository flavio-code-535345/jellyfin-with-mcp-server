// Items (movies, series, episodes, albums, …): search, inspect, edit metadata, refresh, and
// identify (match an item to the right TMDb/IMDb/MusicBrainz entry).

import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import {
  BASE_ITEM_KINDS,
  type BaseItemDto,
  ITEM_FIELDS,
  ITEM_FILTERS,
  ITEM_SORT_BY,
  METADATA_REFRESH_MODES,
  type QueryResult,
  REMOTE_SEARCH_TYPES,
  type RemoteSearchResult,
} from '../jellyfin-types.ts';
import { findLibrary } from '../lookup.ts';
import { patchTarget, type Target } from '../targets.ts';
import { compact, formatBytes, isPlainObject, ticksToMinutes, truncateString } from '../util.ts';
import { defineTool, dryRunInput, maxCharsInput, patchInput, queryInput, type Tool } from './common.ts';

const enc = encodeURIComponent;

const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined;
const records = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter(isPlainObject) : []);

function providerIds(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const entries = Object.entries(value).filter(([, id]) => typeof id === 'string' && id);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function compactItem(item: BaseItemDto, overviewChars = 200): Record<string, unknown> {
  const isEpisode = item.Type === 'Episode';
  return compact({
    id: item.Id,
    name: item.Name,
    type: item.Type,
    year: num(item.ProductionYear),
    series: str(item.SeriesName),
    season: isEpisode ? num(item.ParentIndexNumber) : undefined,
    episode: isEpisode ? num(item.IndexNumber) : undefined,
    album: str(item.Album),
    artists: strings(item.Artists),
    path: str(item.Path),
    genres: strings(item.Genres),
    tags: strings(item.Tags),
    providerIds: providerIds(item.ProviderIds),
    officialRating: str(item.OfficialRating),
    communityRating: num(item.CommunityRating),
    runtimeMinutes: ticksToMinutes(num(item.RunTimeTicks)),
    childCount: num(item.ChildCount),
    overview: truncateString(str(item.Overview), overviewChars),
  });
}

function itemDetails(item: BaseItemDto, publicUrl: string | undefined): Record<string, unknown> {
  const people = records(item.People);
  const imageTypes = isPlainObject(item.ImageTags) ? Object.keys(item.ImageTags) : [];
  const backdrops = Array.isArray(item.BackdropImageTags) ? item.BackdropImageTags.length : 0;
  return compact({
    ...compactItem(item, 4000),
    originalTitle: str(item.OriginalTitle),
    sortName: str(item.SortName),
    premiereDate: str(item.PremiereDate),
    status: str(item.Status),
    parentId: str(item.ParentId),
    seriesId: str(item.SeriesId),
    seasonId: str(item.SeasonId),
    studios: records(item.Studios).map((studio) => str(studio.Name)).filter(Boolean),
    people: people.slice(0, 25).map((person) => compact({ name: str(person.Name), role: str(person.Role), type: str(person.Type) })),
    peopleTotal: people.length > 25 ? people.length : undefined,
    taglines: strings(item.Taglines),
    criticRating: num(item.CriticRating),
    lockData: item.LockData === true ? true : undefined,
    lockedFields: strings(item.LockedFields),
    dateCreated: str(item.DateCreated),
    images: [...imageTypes, ...(backdrops ? [`Backdrop ×${backdrops}`] : [])],
    mediaSources: records(item.MediaSources).map((source) =>
      compact({ name: str(source.Name), container: str(source.Container), size: formatBytes(num(source.Size)), bitrate: num(source.Bitrate), path: str(source.Path) }),
    ),
    streams: records(item.MediaStreams).map((stream) =>
      compact({
        index: num(stream.Index),
        type: str(stream.Type),
        codec: str(stream.Codec),
        language: str(stream.Language),
        title: str(stream.DisplayTitle) ?? str(stream.Title),
        resolution: num(stream.Width) && num(stream.Height) ? `${String(stream.Width)}x${String(stream.Height)}` : undefined,
        channels: num(stream.Channels),
        default: stream.IsDefault === true ? true : undefined,
        forced: stream.IsForced === true ? true : undefined,
        external: stream.IsExternal === true ? true : undefined,
      }),
    ),
    externalUrls: records(item.ExternalUrls).map((link) => str(link.Url)).filter(Boolean),
    webUrl: publicUrl && item.Id ? `${publicUrl}/web/#/details?id=${item.Id}` : undefined,
  });
}

/** One page of search_items results. It always has `items`, an empty list when nothing matched. */
export function searchPage(result: QueryResult<BaseItemDto>, startIndex: number, raw = false): Record<string, unknown> {
  const items = result.Items ?? [];
  const total = result.TotalRecordCount ?? startIndex + items.length;
  const nextIndex = startIndex + items.length;
  return {
    total,
    startIndex,
    returned: items.length,
    items: raw ? items : items.map((item) => compactItem(item)),
    ...(total > nextIndex ? { more: `${total - nextIndex} more: call again with startIndex ${nextIndex}` } : {}),
  };
}

async function getItem(ctx: JellyfinContext, id: string): Promise<BaseItemDto> {
  return ctx.get<BaseItemDto>(`/Items/${enc(id.trim())}`, { query: { userId: await ctx.adminUserId() } });
}

const idInput = z.string().min(1).describe('Item id (from search_items)');

export const itemTools: Tool[] = [
  defineTool({
    name: 'search_items',
    title: 'Search items',
    description:
      'Finds movies, series, episodes, albums, songs, people and other items, by text and/or filters, in one ' +
      'library or everywhere. Returns compact entries with id, path, provider ids and genres; page with startIndex. ' +
      'extraQuery accepts any other GET /Items parameter, e.g. {"hasTmdbId": false} or {"hasOverview": false} to ' +
      'find badly matched movies, {"isMissing": true}, {"person": "Keanu Reeves"}, {"audioLanguages": "jpn"}.',
    readOnly: true,
    input: {
      searchTerm: z.string().optional(),
      types: z.array(z.enum(BASE_ITEM_KINDS)).optional().describe('e.g. ["Movie"], ["Series"], ["Episode"], ["MusicAlbum"]'),
      library: z.string().optional().describe('Only this library (name or id)'),
      parentId: z.string().optional().describe('Only items under this folder, series, season or album id'),
      recursive: z.boolean().optional().default(true),
      filters: z.array(z.enum(ITEM_FILTERS)).optional(),
      genres: z.array(z.string()).optional(),
      tags: z.array(z.string()).optional(),
      years: z.array(z.number().int()).optional(),
      sortBy: z.array(z.enum(ITEM_SORT_BY)).optional().describe('Default: SortName'),
      sortOrder: z.enum(['Ascending', 'Descending']).optional(),
      fields: z.array(z.enum(ITEM_FIELDS)).optional().describe('Extra fields; Path, ProviderIds, Genres, Tags and Overview are always included'),
      limit: z.number().int().min(1).max(500).optional().default(25),
      startIndex: z.number().int().min(0).optional().default(0),
      extraQuery: queryInput,
      raw: z.boolean().optional().default(false).describe('Return the items exactly as Jellyfin sends them'),
      maxChars: maxCharsInput,
    },
    async run(args, ctx) {
      const parentId = args.library ? (await findLibrary(ctx, args.library)).ItemId : args.parentId;
      const fields = [...new Set(['Path', 'ProviderIds', 'Genres', 'Tags', 'Overview', ...(args.fields ?? [])])];
      const result = await ctx.get<QueryResult<BaseItemDto>>('/Items', {
        query: {
          userId: await ctx.adminUserId(),
          searchTerm: args.searchTerm,
          includeItemTypes: args.types,
          parentId,
          recursive: args.recursive,
          filters: args.filters,
          genres: args.genres,
          tags: args.tags,
          years: args.years,
          sortBy: args.sortBy ?? (args.searchTerm ? undefined : ['SortName']),
          sortOrder: args.sortOrder,
          fields,
          limit: args.limit,
          startIndex: args.startIndex,
          enableImages: false,
          enableTotalRecordCount: true,
          ...(args.extraQuery ?? {}),
        },
      });
      return searchPage(result, args.startIndex, args.raw);
    },
  }),

  defineTool({
    name: 'get_item',
    title: 'Show an item',
    description:
      'Shows one item: metadata, provider ids, people, lock state, images, files, audio/subtitle streams and a link ' +
      'to it in the web client. full: true returns the complete BaseItemDto (what update_item patches).',
    readOnly: true,
    input: {
      id: idInput,
      full: z.boolean().optional().default(false),
      maxChars: maxCharsInput,
    },
    async run(args, ctx) {
      const item = await getItem(ctx, args.id);
      return args.full ? item : itemDetails(item, ctx.config.jellyfinPublicUrl);
    },
  }),

  defineTool({
    name: 'update_item',
    title: 'Edit item metadata',
    description:
      'Edits an item\'s metadata like the dashboard\'s metadata editor: send only the fields to change, e.g. ' +
      '{"Name": "…", "Overview": "…", "Genres": ["Drama"], "Tags": ["4K"], "OfficialRating": "PG-13", ' +
      '"ProviderIds": {"Tmdb": "603"}}. A later metadata refresh can overwrite edits unless the item is locked: add ' +
      '"LockedFields": ["Name", "Overview", …] or "LockData": true. Saves a snapshot; restore_change_snapshot undoes it.',
    input: {
      id: idInput,
      patch: patchInput,
      dryRun: dryRunInput,
    },
    async run(args, ctx) {
      const item = await getItem(ctx, args.id);
      const target: Target = { kind: 'item', itemId: item.Id ?? args.id, ...(item.Name ? { itemName: item.Name } : {}) };
      return patchTarget(ctx, target, args.patch, {
        label: `update_item ${item.Name ?? args.id}: ${Object.keys(args.patch).join(', ')}`,
        dryRun: args.dryRun,
        quietNewKeys: true,
      });
    },
  }),

  defineTool({
    name: 'refresh_item',
    title: 'Refresh item metadata',
    description:
      'Re-reads an item (or a whole series, album or library folder) from disk and the metadata providers. ' +
      'mode FullRefresh (default) looks up missing metadata and images; with replaceAllMetadata it replaces everything ' +
      'that is not locked; Default only picks up new and changed files. Runs in the background.',
    input: {
      id: idInput,
      mode: z.enum(METADATA_REFRESH_MODES).optional().default('FullRefresh'),
      replaceAllMetadata: z.boolean().optional().default(false),
      replaceAllImages: z.boolean().optional().default(false),
      regenerateTrickplay: z.boolean().optional().default(false),
    },
    async run(args, ctx) {
      const item = await getItem(ctx, args.id);
      await ctx.post(`/Items/${enc(item.Id ?? args.id)}/Refresh`, undefined, {
        query: {
          metadataRefreshMode: args.mode,
          imageRefreshMode: args.mode,
          replaceAllMetadata: args.replaceAllMetadata,
          replaceAllImages: args.replaceAllImages,
          regenerateTrickplay: args.regenerateTrickplay,
        },
      });
      return { queued: true, item: item.Name, note: 'Jellyfin refreshes it in the background; get_item shows the result after a few seconds.' };
    },
  }),

  defineTool({
    name: 'identify_item',
    title: 'Identify (re-match) an item',
    description:
      'Fixes a wrongly matched movie, series, album, artist, music video, book or person, like "Identify" in the web ' +
      'client. First call: searches the metadata providers by name/year or a known id and lists numbered results. ' +
      'Second call with the same search and apply: <number>: applies that result and refreshes the item.',
    input: {
      id: idInput,
      name: z.string().optional().describe('Title to search for (default: the current name)'),
      year: z.number().int().optional(),
      providerIds: z.record(z.string(), z.string()).optional().describe('Known ids, e.g. {"Tmdb": "603"} or {"Imdb": "tt0133093"}'),
      apply: z.number().int().min(0).optional().describe('Number of the result to apply, from the previous call'),
      replaceAllImages: z.boolean().optional().default(true),
      limit: z.number().int().min(1).max(50).optional().default(10),
    },
    async run(args, ctx) {
      const item = await getItem(ctx, args.id);
      const searchType = item.Type ? REMOTE_SEARCH_TYPES[item.Type] : undefined;
      if (!searchType || !item.Id) {
        throw new Error(`Identify works for ${Object.keys(REMOTE_SEARCH_TYPES).join(', ')}; "${item.Name}" is a ${item.Type ?? 'unknown type'}`);
      }
      const searchInfo = compact({ Name: args.name ?? item.Name, Year: args.year ?? num(item.ProductionYear), ProviderIds: args.providerIds ?? {} });
      const results =
        (await ctx.post<RemoteSearchResult[]>(`/Items/RemoteSearch/${searchType}`, {
          SearchInfo: searchInfo,
          ItemId: item.Id,
          IncludeDisabledProviders: true,
        })) ?? [];

      if (args.apply === undefined) {
        return {
          item: compactItem(item),
          searched: searchInfo,
          results: results.slice(0, args.limit).map((result, index) =>
            compact({
              number: index,
              name: result.Name,
              year: result.ProductionYear,
              provider: result.SearchProviderName,
              providerIds: result.ProviderIds,
              overview: truncateString(result.Overview, 200),
              image: result.ImageUrl,
            }),
          ),
          next: results.length
            ? 'Call identify_item again with the same search and apply: <number> to use a result.'
            : 'No results: try another name, the year, or a provider id such as {"Tmdb": "…"} or {"Imdb": "tt…"}.',
        };
      }

      const chosen = results[args.apply];
      if (!chosen) throw new Error(`There is no result number ${args.apply}; the search returned ${results.length} results`);
      const snapshot = await ctx.snapshots.save(
        `identify_item ${item.Name ?? item.Id}`,
        { kind: 'item', itemId: item.Id, ...(item.Name ? { itemName: item.Name } : {}) },
        item,
      );
      // Jellyfin answers once it has re-read the metadata and images for the new match.
      await ctx.post(`/Items/RemoteSearch/Apply/${enc(item.Id)}`, chosen, {
        query: { replaceAllImages: args.replaceAllImages },
        timeoutMs: Math.max(ctx.config.requestTimeoutMs, 300_000),
      });
      return {
        applied: compact({ name: chosen.Name, year: chosen.ProductionYear, provider: chosen.SearchProviderName, providerIds: chosen.ProviderIds }),
        snapshotId: snapshot.id,
        note: 'Jellyfin re-read the metadata and images for the new match (episodes of a series can take a little longer); get_item shows the result. restore_change_snapshot puts the old metadata fields back.',
      };
    },
  }),
];
