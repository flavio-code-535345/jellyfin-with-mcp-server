// Change snapshots: every tool that writes configuration saves the previous state first.
// These tools list the snapshots and put a previous state back.

import * as z from 'zod';
import { NotFoundError } from '../lookup.ts';
import type { SnapshotRecord } from '../snapshots.ts';
import { describeTarget, patchTarget, readTarget, type TargetContext } from '../targets.ts';
import { clone, isPlainObject, type JsonObject } from '../util.ts';
import { defineTool, dryRunInput, maxCharsInput, type Tool } from './common.ts';

/**
 * Item fields Jellyfin computes (image tags, media streams, play state, …). A restore keeps
 * their current values: writing old ones back would do nothing and only clutter the diff.
 */
const ITEM_COMPUTED_KEYS = [
  'Etag', 'DateLastSaved', 'DateLastRefreshed', 'DateLastMediaAdded', 'UserData', 'ImageTags', 'BackdropImageTags',
  'ParentBackdropImageTags', 'ParentBackdropItemId', 'ImageBlurHashes', 'ScreenshotImageTags', 'SeriesPrimaryImageTag',
  'ParentThumbImageTag', 'ParentThumbItemId', 'ParentArtImageTag', 'ParentArtItemId', 'ParentLogoImageTag',
  'ParentLogoItemId', 'ParentPrimaryImageTag', 'ParentPrimaryImageItemId', 'ChannelPrimaryImageTag',
  'PrimaryImageAspectRatio', 'MediaSources', 'MediaStreams', 'Chapters', 'Trickplay', 'ChildCount',
  'RecursiveItemCount', 'CumulativeRunTimeTicks', 'SpecialFeatureCount', 'LocalTrailerCount', 'PartCount',
  'MediaSourceCount', 'ExternalUrls', 'CanDelete', 'CanDownload', 'PlayAccess', 'Width', 'Height', 'IsHD',
  'HasSubtitles', 'LocationType', 'MediaType', 'VideoType', 'Container', 'IsFolder', 'ServerId', 'RefreshState',
];

/** The value to write for a restore: the snapshot, minus what Jellyfin manages itself. */
async function restoreValue(ctx: TargetContext, record: SnapshotRecord): Promise<unknown> {
  const data = clone(record.data);
  if (!isPlainObject(data)) return data;
  if (record.target.kind === 'item') {
    const current = await readTarget(ctx, record.target);
    if (!isPlainObject(current)) return data;
    const next: JsonObject = { ...data };
    for (const key of ITEM_COMPUTED_KEYS) {
      if (key in current) next[key] = current[key];
      else delete next[key];
    }
    return next;
  }
  if (record.target.kind === 'library-options') {
    // Folders are managed separately (update_library); keep the current ones.
    const current = await readTarget(ctx, record.target);
    if (isPlainObject(current) && 'PathInfos' in current) return { ...data, PathInfos: current.PathInfos };
    const { PathInfos: _pathInfos, ...rest } = data;
    return rest;
  }
  return data;
}

export const snapshotTools: Tool[] = [
  defineTool({
    name: 'list_change_snapshots',
    title: 'List change snapshots',
    description:
      'Lists the snapshots saved before each configuration change (newest first): what changed, when, and the ' +
      'snapshot id restore_change_snapshot takes. With id, shows the saved state itself.',
    readOnly: true,
    input: {
      id: z.string().optional().describe('Show this snapshot in full'),
      limit: z.number().int().min(1).max(500).optional().default(30),
      maxChars: maxCharsInput,
    },
    async run(args, ctx) {
      if (args.id) {
        const record = await ctx.snapshots.get(args.id.trim());
        if (!record) throw new NotFoundError(`No snapshot "${args.id}"; list_change_snapshots lists them.`);
        return { id: record.id, createdAt: record.createdAt, label: record.label, target: describeTarget(record.target), targetRef: record.target, savedState: record.data };
      }
      const snapshots = await ctx.snapshots.list(args.limit);
      return {
        total: await ctx.snapshots.count(),
        persistent: ctx.snapshots.isPersistent,
        snapshots: snapshots.map((snapshot) => ({
          id: snapshot.id,
          createdAt: snapshot.createdAt,
          change: snapshot.label,
          target: describeTarget(snapshot.target),
        })),
        ...(ctx.snapshots.isPersistent ? {} : { note: 'The state folder is not writable, so snapshots are kept in memory and lost on restart.' }),
      };
    },
  }),

  defineTool({
    name: 'restore_change_snapshot',
    title: 'Undo a change',
    description:
      'Puts a configuration object (server settings, branding, a library, an item, a user policy, a plugin, task ' +
      'triggers, …) back to the state saved in a snapshot. Shows the diff first with dryRun: true. The restore itself ' +
      'saves a snapshot, so it can be undone too.',
    input: {
      id: z.string().min(1).describe('Snapshot id from list_change_snapshots or from the tool that made the change'),
      dryRun: dryRunInput,
    },
    async run(args, ctx) {
      const record = await ctx.snapshots.get(args.id.trim());
      if (!record) throw new NotFoundError(`No snapshot "${args.id}"; list_change_snapshots lists them.`);
      const restoredFrom = { id: record.id, createdAt: record.createdAt, change: record.label };
      if (record.target.kind === 'library-definition' && !isPlainObject(record.data)) {
        return {
          restoredFrom,
          applied: false,
          note: `This snapshot records that library "${record.target.name}" did not exist before; to undo its creation, delete it with delete_library.`,
        };
      }
      const value = await restoreValue(ctx, record);
      const result = await patchTarget(ctx, record.target, value, {
        mode: 'replace',
        literal: true,
        label: `restore_change_snapshot ${record.label}`,
        dryRun: args.dryRun,
        quietNewKeys: true,
      });
      return {
        restoredFrom,
        ...result,
        ...(result.snapshotId ? { undo: `restore_change_snapshot with id ${result.snapshotId} undoes this restore.` } : {}),
        ...(record.target.kind === 'item' && result.applied
          ? { hint: 'Metadata fields are back; images replaced since then stay (refresh_item or the dashboard changes them).' }
          : {}),
      };
    },
  }),
];
