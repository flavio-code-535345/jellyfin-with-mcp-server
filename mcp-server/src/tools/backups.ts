// Full server backups (Jellyfin's own backup feature): list, create and restore.
// Change snapshots (tools/snapshots.ts) undo single settings changes; these cover everything.

import path from 'node:path';
import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import type { BackupManifestDto } from '../jellyfin-types.ts';
import { NotFoundError } from '../lookup.ts';
import { compact } from '../util.ts';
import { confirmInput, defineTool, type Tool, waitForRestart } from './common.ts';

function fileName(fullPath: string | undefined): string | undefined {
  return fullPath ? path.posix.basename(fullPath.replace(/\\/g, '/')) : undefined;
}

function backupSummary(backup: BackupManifestDto): Record<string, unknown> {
  const options = backup.Options ?? {};
  return compact({
    file: fileName(backup.Path),
    path: backup.Path,
    created: backup.DateCreated,
    serverVersion: backup.ServerVersion,
    contains: (['Database', 'Metadata', 'Subtitles', 'Trickplay'] as const).filter((key) => options[key]).map((key) => key.toLowerCase()),
  });
}

async function listBackups(ctx: JellyfinContext): Promise<BackupManifestDto[]> {
  const backups = (await ctx.get<BackupManifestDto[]>('/Backup')) ?? [];
  return backups.sort((a, b) => (b.DateCreated ?? '').localeCompare(a.DateCreated ?? ''));
}

export const backupTools: Tool[] = [
  defineTool({
    name: 'list_server_backups',
    title: 'List server backups',
    description: 'Lists the full server backups Jellyfin has made (newest first), with what each contains.',
    readOnly: true,
    input: {},
    async run(_args, ctx) {
      const backups = await listBackups(ctx);
      return { count: backups.length, backups: backups.map(backupSummary) };
    },
  }),

  defineTool({
    name: 'create_server_backup',
    title: 'Back up the server',
    description:
      'Makes a full server backup (database: users, libraries, settings, watch history; optionally metadata, ' +
      'subtitles and trickplay images). Make one before big changes. Jellyfin answers when the backup is written.',
    input: {
      metadata: z.boolean().optional().default(true).describe('Include downloaded metadata and images'),
      subtitles: z.boolean().optional().default(true).describe('Include downloaded subtitles'),
      trickplay: z.boolean().optional().default(false).describe('Include trickplay (seek preview) images; can be large'),
    },
    async run(args, ctx) {
      const manifest = await ctx.post<BackupManifestDto>(
        '/Backup/Create',
        { Database: true, Metadata: args.metadata, Subtitles: args.subtitles, Trickplay: args.trickplay },
        { timeoutMs: Math.max(ctx.config.requestTimeoutMs, 30 * 60_000) },
      );
      return {
        created: manifest ? backupSummary(manifest) : true,
        note: 'The backup is stored on the server (path above). Copy it elsewhere too: a backup on the same disk does not survive a disk failure.',
      };
    },
  }),

  defineTool({
    name: 'restore_server_backup',
    title: 'Restore a server backup',
    description:
      'Restores a full server backup: Jellyfin replaces its database and settings with the backup and restarts. ' +
      'Everything changed since the backup is lost. Without confirm: true it only shows what would be restored.',
    destructive: true,
    input: {
      archive: z.string().min(1).describe('Backup file name or path from list_server_backups'),
      confirm: confirmInput,
      wait: z.boolean().optional().default(true).describe('Wait until Jellyfin is back'),
    },
    async run(args, ctx, extra) {
      const backups = await listBackups(ctx);
      const wanted = args.archive.trim().replace(/\\/g, '/').toLowerCase();
      const backup =
        backups.find((candidate) => candidate.Path?.replace(/\\/g, '/').toLowerCase() === wanted) ??
        backups.find((candidate) => fileName(candidate.Path)?.toLowerCase() === fileName(wanted));
      if (!backup?.Path) {
        throw new NotFoundError(
          `No backup "${args.archive}". Backups: ${backups.map((candidate) => fileName(candidate.Path)).join(', ') || '(none; create_server_backup makes one)'}`,
        );
      }
      const manifest = await ctx
        .get<BackupManifestDto>('/Backup/Manifest', { query: { path: backup.Path } })
        .catch(() => backup);
      if (!args.confirm) {
        return {
          wouldRestore: backupSummary(manifest ?? backup),
          warning:
            'Jellyfin replaces its current database and settings with this backup and restarts; changes made since ' +
            `${backup.DateCreated ?? 'the backup'} are lost. create_server_backup first keeps the current state.`,
          next: 'Call again with confirm: true.',
        };
      }
      await ctx.post('/Backup/Restore', { ArchiveFileName: backup.Path });
      const restored = backupSummary(manifest ?? backup);
      if (!args.wait) return { restoring: restored, note: 'Jellyfin restarts to restore; server_status shows when it is back.' };
      const result = await waitForRestart(ctx, 15 * 60_000, extra.signal);
      ctx.invalidateCaches();
      return {
        restored,
        seconds: result.seconds,
        note:
          'Jellyfin is back with the restored data. If the backup predates the MCP API key, the MCP server signs in ' +
          'again on the next call (with JELLYFIN_ADMIN_PASSWORD); server_status shows the connection.',
      };
    },
  }),
];
