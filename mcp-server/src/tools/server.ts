// Server overview and restarts.

import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import type {
  FolderStorageDto,
  PluginInfo,
  SessionInfoDto,
  SystemInfo,
  SystemStorageDto,
  TaskInfo,
  VirtualFolderInfo,
} from '../jellyfin-types.ts';
import { errorMessage } from '../log.ts';
import { compact, formatBytes } from '../util.ts';
import { defineTool, waitForRestart, type Tool } from './common.ts';

const LOW_DISK_BYTES = 2 * 1024 ** 3;

function settledValue<T>(result: PromiseSettledResult<T>, label: string, problems: string[]): T | undefined {
  if (result.status === 'fulfilled') return result.value;
  problems.push(`Could not read ${label}: ${errorMessage(result.reason)}`);
  return undefined;
}

function storageSummary(storage: SystemStorageDto | undefined, problems: string[]): Array<Record<string, unknown>> {
  if (!storage) return [];
  const folders: Array<[string, FolderStorageDto | undefined]> = [
    ['programData (/config)', storage.ProgramDataFolder],
    ['cache', storage.CacheFolder],
    ['transcodes', storage.TranscodingTempFolder],
    ['metadata', storage.InternalMetadataFolder],
    ['logs', storage.LogFolder],
  ];
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  for (const [label, folder] of folders) {
    if (!folder?.Path) continue;
    const free = folder.FreeSpace;
    const used = folder.UsedSpace;
    const device = folder.DeviceId ?? folder.Path;
    if (typeof free === 'number' && free >= 0 && !seen.has(device)) {
      seen.add(device);
      if (free < LOW_DISK_BYTES) problems.push(`Low disk space for ${label} (${folder.Path}): ${formatBytes(free)} free`);
    }
    out.push(compact({ folder: label, path: folder.Path, free: formatBytes(free), used: formatBytes(used) }));
  }
  return out;
}

function pluginProblems(plugins: PluginInfo[], problems: string[]): void {
  for (const plugin of plugins) {
    switch (plugin.Status) {
      case 'Restart':
      case 'Deleted':
        problems.push(`Plugin "${plugin.Name}" waits for a restart (${plugin.Status}): restart_server finishes it`);
        break;
      case 'Malfunctioned':
        problems.push(`Plugin "${plugin.Name}" ${plugin.Version ?? ''} failed to load: read_log with grep "${plugin.Name}" shows why`);
        break;
      case 'NotSupported':
        problems.push(`Plugin "${plugin.Name}" ${plugin.Version ?? ''} is not built for this Jellyfin version: update or uninstall it`);
        break;
      default:
        break;
    }
  }
}

export const serverTools: Tool[] = [
  defineTool({
    name: 'server_status',
    title: 'Jellyfin server status',
    description:
      'Start here. Shows the Jellyfin server (name, version, paths), the MCP connection (and the admin user id for ' +
      'user-scoped endpoints), libraries, item counts, plugins, active sessions, running and failed tasks, disk space, ' +
      'and a list of problems with what to do about each.',
    readOnly: true,
    input: {},
    async run(_args, ctx: JellyfinContext) {
      if (!ctx.isReady) {
        try {
          await ctx.ready(5000);
        } catch (error) {
          return { mcp: ctx.status(), problems: [errorMessage(error)] };
        }
      }
      const userId = await ctx.adminUserId();
      const [info, storage, counts, libraries, plugins, sessions, tasks] = await Promise.allSettled([
        ctx.get<SystemInfo>('/System/Info'),
        ctx.get<SystemStorageDto>('/System/Info/Storage'),
        ctx.get<Record<string, number>>('/Items/Counts', { query: { userId } }),
        ctx.get<VirtualFolderInfo[]>('/Library/VirtualFolders'),
        ctx.get<PluginInfo[]>('/Plugins'),
        ctx.get<SessionInfoDto[]>('/Sessions', { query: { activeWithinSeconds: 900 } }),
        ctx.get<TaskInfo[]>('/ScheduledTasks', { query: { isHidden: false } }),
      ]);
      const problems: string[] = [];
      const system = settledValue(info, 'system info', problems);
      const libraryList = settledValue(libraries, 'libraries', problems) ?? [];
      const pluginList = settledValue(plugins, 'plugins', problems) ?? [];
      const sessionList = (settledValue(sessions, 'sessions', problems) ?? []).filter((s) => s.Client !== 'Jellyfin MCP');
      const taskList = settledValue(tasks, 'scheduled tasks', problems) ?? [];
      const itemCounts = settledValue(counts, 'item counts', problems);
      const disks = storageSummary(settledValue(storage, 'storage', problems), problems);

      if (system?.HasPendingRestart) problems.push('Jellyfin needs a restart to apply changes: restart_server');
      if (system?.HasUpdateAvailable) problems.push('A Jellyfin update is available: change the image tag in docker-compose.yml and redeploy the stack');
      pluginProblems(pluginList, problems);
      const failedTasks = taskList.filter((task) => task.LastExecutionResult?.Status === 'Failed');
      for (const task of failedTasks) {
        problems.push(`Task "${task.Name}" failed last time: ${task.LastExecutionResult?.ErrorMessage ?? 'no message'} (list_tasks, read_log)`);
      }
      if (libraries.status === 'fulfilled' && libraryList.length === 0) {
        problems.push('No libraries yet: browse_server_paths shows the media folders (mounted at /media), create_library adds one');
      }

      return {
        server: system
          ? compact({
              name: system.ServerName,
              version: system.Version,
              id: system.Id,
              os: system.OperatingSystemDisplayName ?? system.OperatingSystem,
              architecture: system.SystemArchitecture,
              localAddress: system.LocalAddress,
              webUrl: ctx.config.jellyfinPublicUrl,
              hasPendingRestart: system.HasPendingRestart,
              pendingInstallations: (system.CompletedInstallations ?? []).map((i) => `${i.Name} ${i.Version ?? ''}`.trim()),
              paths: compact({
                programData: system.ProgramDataPath,
                cache: system.CachePath,
                logs: system.LogPath,
                transcodes: system.TranscodingTempPath,
                web: system.WebPath,
              }),
            })
          : undefined,
        mcp: ctx.status(),
        libraries: libraryList.map((library) =>
          compact({
            name: library.Name,
            id: library.ItemId,
            type: library.CollectionType ?? 'mixed',
            locations: library.Locations,
            refresh: library.RefreshStatus && library.RefreshStatus !== 'Idle' ? `${library.RefreshStatus} ${Math.round(library.RefreshProgress ?? 0)}%` : undefined,
          }),
        ),
        itemCounts: itemCounts ? Object.fromEntries(Object.entries(itemCounts).filter(([, value]) => value)) : undefined,
        plugins: pluginList.map((plugin) => `${plugin.Name} ${plugin.Version ?? ''}${plugin.Status && plugin.Status !== 'Active' ? ` (${plugin.Status})` : ''}`.trim()),
        activeSessions: sessionList.map((session) =>
          compact({
            user: session.UserName,
            client: `${session.Client ?? '?'} on ${session.DeviceName ?? '?'}`,
            playing: session.NowPlayingItem?.Name,
          }),
        ),
        runningTasks: taskList
          .filter((task) => task.State === 'Running')
          .map((task) => `${task.Name} ${Math.round(task.CurrentProgressPercentage ?? 0)}%`),
        disk: disks,
        problems,
      };
    },
  }),

  defineTool({
    name: 'restart_server',
    title: 'Restart Jellyfin',
    description:
      'Restarts Jellyfin (in place; the container keeps running) and waits until it answers again. Needed after ' +
      'installing, updating or removing plugins and after some network settings. Playback sessions are interrupted.',
    input: {
      wait: z.boolean().optional().default(true).describe('Wait until Jellyfin is back'),
      timeoutSeconds: z.number().int().min(10).max(1800).optional().default(180),
    },
    async run(args, ctx, extra) {
      await ctx.post('/System/Restart');
      if (!args.wait) return { restarting: true, note: 'server_status shows when it is back.' };
      const result = await waitForRestart(ctx, args.timeoutSeconds * 1000, extra.signal);
      return {
        restarted: true,
        ...result,
        ...(result.wentDown ? {} : { note: 'Jellyfin never stopped answering; it may restart later or have skipped the restart.' }),
      };
    },
  }),
];
