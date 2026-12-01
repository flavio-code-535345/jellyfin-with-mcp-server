// Scheduled tasks, server logs, the activity log and playback sessions.

import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import {
  ACTIVITY_SEVERITIES,
  type ActivityLogEntry,
  DAYS_OF_WEEK,
  type LogFile,
  type QueryResult,
  type SessionInfoDto,
  TASK_TRIGGER_TYPES,
  type TaskInfo,
  type TaskTriggerInfo,
  type UserDto,
} from '../jellyfin-types.ts';
import { byNewest, newestServerLog, parseLogEntries } from '../jellyfin-log.ts';
import { findTask, findUser, NotFoundError } from '../lookup.ts';
import { patchTarget, type Target } from '../targets.ts';
import { compact, formatBytes, normalizeId, redactSecrets, TICKS_PER_SECOND, truncateString } from '../util.ts';
import { defineTool, dryRunInput, maxCharsInput, runTaskAndWait, summarizeTaskResult, type Tool } from './common.ts';

const enc = encodeURIComponent;
const pad = (value: number): string => String(value).padStart(2, '0');

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = Math.round(seconds % 60);
  const parts = [days && `${days}d`, hours && `${hours}h`, minutes && `${minutes}m`, rest && `${rest}s`].filter(Boolean);
  return parts.join(' ') || '0s';
}

function timeOfDay(ticks: number | null | undefined): string {
  const minutes = Math.round((ticks ?? 0) / TICKS_PER_SECOND / 60);
  return `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;
}

/** "daily at 03:00", "every 12h", … */
export function describeTrigger(trigger: TaskTriggerInfo): string {
  let text: string;
  switch (trigger.Type) {
    case 'DailyTrigger':
      text = `daily at ${timeOfDay(trigger.TimeOfDayTicks)}`;
      break;
    case 'WeeklyTrigger':
      text = `weekly on ${trigger.DayOfWeek ?? '?'} at ${timeOfDay(trigger.TimeOfDayTicks)}`;
      break;
    case 'IntervalTrigger':
      text = `every ${formatDuration((trigger.IntervalTicks ?? 0) / TICKS_PER_SECOND)}`;
      break;
    case 'StartupTrigger':
      text = 'at startup';
      break;
    default:
      text = trigger.Type ?? 'unknown trigger';
  }
  if (trigger.MaxRuntimeTicks) text += ` (stops after ${formatDuration(trigger.MaxRuntimeTicks / TICKS_PER_SECOND)})`;
  return text;
}

function taskSummary(task: TaskInfo): Record<string, unknown> {
  const running = task.State && task.State !== 'Idle';
  return compact({
    name: task.Name,
    key: task.Key,
    id: task.Id,
    category: task.Category,
    state: running ? `${task.State} ${Math.round(task.CurrentProgressPercentage ?? 0)}%` : 'Idle',
    triggers: (task.Triggers ?? []).map(describeTrigger),
    lastRun: summarizeTaskResult(task.LastExecutionResult),
    hidden: task.IsHidden || undefined,
    description: truncateString(task.Description, 200),
  });
}

const TRIGGER_KINDS = ['daily', 'weekly', 'interval', 'startup', ...TASK_TRIGGER_TYPES] as const;
const KIND_TO_TYPE: Record<string, string> = {
  daily: 'DailyTrigger',
  weekly: 'WeeklyTrigger',
  interval: 'IntervalTrigger',
  startup: 'StartupTrigger',
};

const triggerInput = z.object({
  type: z.enum(TRIGGER_KINDS).describe('daily, weekly, interval or startup'),
  time: z.string().optional().describe('daily/weekly: time of day as HH:MM, 24-hour, in the server time zone'),
  dayOfWeek: z.enum(DAYS_OF_WEEK).optional().describe('weekly: the day'),
  intervalHours: z.number().positive().max(24 * 365).optional().describe('interval: hours between runs (0.25 = 15 minutes)'),
  maxRuntimeHours: z.number().positive().max(24 * 7).optional().describe('Stop the task if it runs longer than this'),
});

type TriggerArg = z.output<typeof triggerInput>;

function hoursToTicks(hours: number): number {
  return Math.round(hours * 3600) * TICKS_PER_SECOND;
}

export function buildTrigger(trigger: TriggerArg, index: number): TaskTriggerInfo {
  const type = KIND_TO_TYPE[trigger.type] ?? trigger.type;
  const where = `Trigger ${index + 1} (${trigger.type})`;
  const out: TaskTriggerInfo = { Type: type };
  if (type === 'DailyTrigger' || type === 'WeeklyTrigger') {
    const match = /^(\d{1,2}):(\d{2})$/.exec(trigger.time?.trim() ?? '');
    const hours = Number(match?.[1]);
    const minutes = Number(match?.[2]);
    if (!match || hours > 23 || minutes > 59) throw new Error(`${where} needs time as HH:MM, e.g. "03:30"`);
    out.TimeOfDayTicks = (hours * 3600 + minutes * 60) * TICKS_PER_SECOND;
    if (type === 'WeeklyTrigger') {
      if (!trigger.dayOfWeek) throw new Error(`${where} needs dayOfWeek`);
      out.DayOfWeek = trigger.dayOfWeek;
    }
  } else if (type === 'IntervalTrigger') {
    if (!trigger.intervalHours) throw new Error(`${where} needs intervalHours`);
    out.IntervalTicks = hoursToTicks(trigger.intervalHours);
  }
  if (trigger.maxRuntimeHours) out.MaxRuntimeTicks = hoursToTicks(trigger.maxRuntimeHours);
  return out;
}

// ---------------------------------------------------------------------------------------
// Logs

const LEVEL_RANK: Record<string, number> = { VRB: 0, DBG: 1, INF: 2, WRN: 3, ERR: 4, FTL: 5 };
const MIN_LEVEL_RANK: Record<string, number> = { debug: 1, info: 2, warning: 3, error: 4, fatal: 5 };
const MAX_ENTRY_CHARS = 8000;

function textMatcher(pattern: string | undefined): ((text: string) => boolean) | undefined {
  if (!pattern) return undefined;
  try {
    const regex = new RegExp(pattern, 'i');
    return (text) => regex.test(text);
  } catch {
    const needle = pattern.toLowerCase();
    return (text) => text.toLowerCase().includes(needle);
  }
}

// ---------------------------------------------------------------------------------------
// Activity log

const SEVERITY_RANK: Record<string, number> = Object.fromEntries(ACTIVITY_SEVERITIES.map((name, index) => [name, index]));
const EMPTY_ID = '00000000000000000000000000000000';

function ticksToClock(ticks: number | undefined): string | undefined {
  if (typeof ticks !== 'number' || ticks < 0) return undefined;
  const seconds = Math.floor(ticks / TICKS_PER_SECOND);
  const hours = Math.floor(seconds / 3600);
  return `${hours ? `${hours}:` : ''}${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

function sessionSummary(session: SessionInfoDto): Record<string, unknown> {
  const item = session.NowPlayingItem;
  const transcode = session.TranscodingInfo;
  const runtime = typeof item?.RunTimeTicks === 'number' ? item.RunTimeTicks : undefined;
  const position = ticksToClock(session.PlayState?.PositionTicks);
  return compact({
    id: session.Id,
    user: session.UserName,
    client: [session.Client, session.ApplicationVersion].filter(Boolean).join(' '),
    device: session.DeviceName,
    remoteAddress: session.RemoteEndPoint,
    lastActivity: session.LastActivityDate,
    nowPlaying: item
      ? compact({
          name: item.Name,
          type: item.Type,
          series: typeof item.SeriesName === 'string' ? item.SeriesName : undefined,
          id: item.Id,
          position: position ? `${position}${runtime ? ` / ${ticksToClock(runtime)}` : ''}` : undefined,
          paused: session.PlayState?.IsPaused || undefined,
          playMethod: session.PlayState?.PlayMethod,
        })
      : undefined,
    transcoding: transcode
      ? compact({
          video: transcode.IsVideoDirect ? 'direct' : transcode.VideoCodec,
          audio: transcode.IsAudioDirect ? 'direct' : transcode.AudioCodec,
          container: transcode.Container,
          bitrate: transcode.Bitrate ? `${(transcode.Bitrate / 1_000_000).toFixed(1)} Mbps` : undefined,
          reasons: transcode.TranscodeReasons,
        })
      : undefined,
  });
}

const taskInput = z.string().min(1).describe('Task name, key or id from list_tasks, e.g. "Scan Media Library" or "RefreshLibrary"');

export const systemTools: Tool[] = [
  defineTool({
    name: 'list_tasks',
    title: 'List scheduled tasks',
    description:
      'Lists scheduled tasks (library scan, metadata refresh, trickplay, cleanup, plugin tasks, …) with their ' +
      'triggers, state, progress and the result of the last run.',
    readOnly: true,
    input: {
      name: z.string().optional().describe('Only tasks whose name or key contains this'),
      category: z.string().optional().describe('Only this category, e.g. "Library", "Maintenance"'),
      includeHidden: z.boolean().optional().default(false).describe('Also list internal tasks hidden in the dashboard'),
    },
    async run(args, ctx) {
      const tasks =
        (await ctx.get<TaskInfo[]>('/ScheduledTasks', { query: args.includeHidden ? {} : { isHidden: false } })) ?? [];
      const needle = args.name?.trim().toLowerCase();
      const category = args.category?.trim().toLowerCase();
      const shown = tasks
        .filter((task) => !needle || task.Name?.toLowerCase().includes(needle) || task.Key?.toLowerCase().includes(needle))
        .filter((task) => !category || task.Category?.toLowerCase() === category)
        .sort((a, b) => (a.Category ?? '').localeCompare(b.Category ?? '') || (a.Name ?? '').localeCompare(b.Name ?? ''));
      return { count: shown.length, tasks: shown.map(taskSummary) };
    },
  }),

  defineTool({
    name: 'run_task',
    title: 'Start or stop a scheduled task',
    description:
      'Starts a scheduled task now (optionally waiting until it finishes) or stops a running one. Examples: ' +
      '"Scan Media Library", "Refresh People", "Generate Trickplay Images", "Clean Cache Directory".',
    input: {
      task: taskInput,
      action: z.enum(['start', 'stop']).optional().default('start'),
      wait: z.boolean().optional().default(false).describe('start: wait until the task finishes'),
      timeoutSeconds: z.number().int().min(5).max(7200).optional().default(600).describe('How long to wait'),
    },
    async run(args, ctx, extra) {
      const task = await findTask(ctx, args.task);
      if (!task.Id) throw new NotFoundError(`Task "${args.task}" has no id`);
      if (args.action === 'stop') {
        if (task.State !== 'Running') return { task: task.Name, stopped: false, note: `Not running (state: ${task.State ?? 'unknown'}).` };
        await ctx.del(`/ScheduledTasks/Running/${enc(task.Id)}`);
        return { task: task.Name, stopping: true, note: 'Jellyfin asked the task to stop; list_tasks shows when it has.' };
      }
      return runTaskAndWait(ctx, task, { wait: args.wait, timeoutMs: args.timeoutSeconds * 1000, signal: extra.signal });
    },
  }),

  defineTool({
    name: 'set_task_triggers',
    title: 'Schedule a task',
    description:
      'Replaces the triggers (schedule) of a scheduled task. Pass the complete new list; [] means the task only runs ' +
      'when started by hand. Example: [{"type": "daily", "time": "03:30"}, {"type": "interval", "intervalHours": 12}].',
    input: {
      task: taskInput,
      triggers: z.array(triggerInput).max(20),
      dryRun: dryRunInput,
    },
    async run(args, ctx) {
      const task = await findTask(ctx, args.task);
      if (!task.Id) throw new NotFoundError(`Task "${args.task}" has no id`);
      const triggers = args.triggers.map(buildTrigger);
      const target: Target = { kind: 'task-triggers', taskId: task.Id, ...(task.Name ? { taskName: task.Name } : {}) };
      const result = await patchTarget(ctx, target, triggers, {
        mode: 'replace',
        label: `set_task_triggers ${task.Name ?? task.Id}`,
        dryRun: args.dryRun,
      });
      return {
        task: task.Name,
        before: (task.Triggers ?? []).map(describeTrigger),
        after: triggers.map(describeTrigger),
        ...result,
      };
    },
  }),

  defineTool({
    name: 'read_log',
    title: 'Read server logs',
    description:
      'Reads the end of a Jellyfin log file (default: the current server log), optionally filtered by level or a ' +
      'regular expression. list: true lists the log files (server logs, FFmpeg transcode logs, …).',
    readOnly: true,
    input: {
      name: z.string().optional().describe('Log file name from list (default: the newest server log)'),
      list: z.boolean().optional().default(false).describe('List the log files instead of reading one'),
      tail: z.number().int().min(1).max(5000).optional().default(100).describe('How many entries from the end'),
      grep: z.string().optional().describe('Only entries matching this regular expression (case-insensitive) or text'),
      minLevel: z.enum(['debug', 'info', 'warning', 'error', 'fatal']).optional(),
      maxChars: maxCharsInput,
    },
    async run(args, ctx) {
      const files = ((await ctx.get<LogFile[]>('/System/Logs')) ?? []).sort(byNewest);
      if (args.list) {
        return {
          files: files.map((file) => compact({ name: file.Name, size: formatBytes(file.Size), modified: file.DateModified })),
        };
      }
      let file: LogFile | undefined;
      if (args.name) {
        const wanted = args.name.trim().toLowerCase();
        file = files.find((candidate) => candidate.Name.toLowerCase() === wanted);
        const partial = files.filter((candidate) => candidate.Name.toLowerCase().includes(wanted));
        if (!file && partial.length === 1) file = partial[0];
        if (!file) {
          throw new NotFoundError(
            `No log file "${args.name}"${partial.length > 1 ? ` (several match: ${partial.slice(0, 10).map((f) => f.Name).join(', ')})` : ''}. read_log with list: true lists them.`,
          );
        }
      } else {
        file = newestServerLog(files) ?? files[0];
        if (!file) return 'No log files yet.';
      }

      const raw = await ctx.get<unknown>('/System/Logs/Log', {
        query: { name: file.Name },
        accept: 'text/plain',
        timeoutMs: Math.max(ctx.config.requestTimeoutMs, 120_000),
      });
      // Masked before anything else: grep cannot probe a secret, and cutting cannot expose part of one.
      const text = redactSecrets(typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2));
      const { entries, structured } = parseLogEntries(text);
      const minRank = args.minLevel && structured ? MIN_LEVEL_RANK[args.minLevel] : undefined;
      const matches = textMatcher(args.grep);
      const selected = entries.filter(
        (entry) =>
          (minRank === undefined || (entry.level !== undefined && (LEVEL_RANK[entry.level] ?? 2) >= minRank)) &&
          (!matches || matches(entry.text)),
      );

      // Keep the newest entries that fit in the output budget.
      const budget = (args.maxChars ?? ctx.config.maxOutputChars) - 600;
      const shown: string[] = [];
      let used = 0;
      for (let index = selected.length - 1; index >= 0 && shown.length < args.tail; index -= 1) {
        const entry = selected[index];
        if (!entry) continue;
        const entryText = entry.text.length > MAX_ENTRY_CHARS ? `${entry.text.slice(0, MAX_ENTRY_CHARS)}… [entry cut]` : entry.text;
        if (used + entryText.length + 1 > budget && shown.length > 0) break;
        shown.push(entryText);
        used += entryText.length + 1;
      }
      shown.reverse();

      const filters = [args.minLevel && `level >= ${args.minLevel}`, args.grep && `matching /${args.grep}/i`].filter(Boolean).join(', ');
      const header =
        `${file.Name} (${formatBytes(file.Size) ?? '?'}, modified ${file.DateModified ?? '?'}): last ${shown.length} of ` +
        `${selected.length} ${filters ? `entries ${filters}` : 'entries'} (${entries.length} in the file)` +
        (args.minLevel && !structured ? '; this log has no levels, so minLevel was ignored' : '') +
        (shown.length < Math.min(args.tail, selected.length) ? '; older entries left out to fit maxChars' : '');
      return `${header}\n\n${shown.join('\n')}`;
    },
  }),

  defineTool({
    name: 'activity_log',
    title: 'Read the activity log',
    description:
      'Reads the activity log (newest first): sign-ins and failed sign-ins, playback, library changes, plugin ' +
      'installs, settings changes, task failures, …',
    readOnly: true,
    input: {
      limit: z.number().int().min(1).max(500).optional().default(50),
      sinceHours: z.number().positive().max(24 * 3650).optional().describe('Only entries from the last N hours'),
      type: z.string().optional().describe('Entry type, e.g. "AuthenticationFailed", "SessionStarted", "PluginInstalled"'),
      user: z.string().optional().describe('Only entries of this user (name or id)'),
      minSeverity: z.enum(ACTIVITY_SEVERITIES).optional(),
      search: z.string().optional().describe('Text or regular expression to look for in the name and overview'),
    },
    async run(args, ctx) {
      const users = (await ctx.get<UserDto[]>('/Users').catch(() => [])) ?? [];
      const names = new Map(users.map((user) => [normalizeId(user.Id), user.Name ?? user.Id]));
      const user = args.user ? await findUser(ctx, args.user) : undefined;
      const minRank = args.minSeverity ? SEVERITY_RANK[args.minSeverity] : undefined;
      const matches = textMatcher(args.search);
      const type = args.type?.trim().toLowerCase();
      const localFilter = Boolean(user || minRank !== undefined || matches || type);
      const pageSize = localFilter ? 500 : args.limit;

      const keep = (entry: ActivityLogEntry): boolean =>
        (!user || (entry.UserId !== undefined && normalizeId(entry.UserId) === normalizeId(user.Id))) &&
        (minRank === undefined || (SEVERITY_RANK[entry.Severity ?? 'Information'] ?? 2) >= minRank) &&
        (!type || (entry.Type ?? '').toLowerCase().includes(type)) &&
        (!matches || matches(redactSecrets([entry.Name, entry.ShortOverview, entry.Overview].filter(Boolean).join('\n'))));

      const found: ActivityLogEntry[] = [];
      let total: number | undefined;
      let scanned = 0;
      for (let page = 0; page < 4 && found.length < args.limit; page += 1) {
        const result = await ctx.get<QueryResult<ActivityLogEntry>>('/System/ActivityLog/Entries', {
          query: {
            startIndex: page * pageSize,
            limit: pageSize,
            minDate: args.sinceHours ? new Date(Date.now() - args.sinceHours * 3_600_000).toISOString() : undefined,
            hasUserId: user ? true : undefined,
            sortBy: ['DateCreated'],
            sortOrder: ['Descending'],
          },
        });
        const items = result.Items ?? [];
        total = result.TotalRecordCount;
        scanned += items.length;
        found.push(...items.filter(keep));
        if (items.length < pageSize || !localFilter) break;
      }

      const entries = found.slice(0, args.limit).map((entry) =>
        compact({
          date: entry.Date,
          severity: entry.Severity,
          type: entry.Type,
          name: entry.Name,
          user: entry.UserId && normalizeId(entry.UserId) !== EMPTY_ID ? (names.get(normalizeId(entry.UserId)) ?? entry.UserId) : undefined,
          overview: truncateString(entry.ShortOverview || entry.Overview || undefined, 400),
          itemId: entry.ItemId,
        }),
      );
      return compact({
        total,
        returned: entries.length,
        entries,
        note: localFilter && scanned >= 2000 && found.length < args.limit ? 'Searched the newest 2000 entries; use sinceHours or type to go further back.' : undefined,
      });
    },
  }),

  defineTool({
    name: 'list_sessions',
    title: 'List active sessions',
    description:
      'Lists client sessions (who is connected, from which app and address, what is playing, and whether and why it ' +
      'is transcoding).',
    readOnly: true,
    input: {
      activeWithinSeconds: z.number().int().min(1).max(30 * 86_400).optional().default(960),
    },
    async run(args, ctx) {
      const sessions = (await ctx.get<SessionInfoDto[]>('/Sessions', { query: { activeWithinSeconds: args.activeWithinSeconds } })) ?? [];
      const shown = sessions.filter((session) => session.Client !== 'Jellyfin MCP');
      return {
        count: shown.length,
        playing: shown.filter((session) => session.NowPlayingItem).length,
        sessions: shown.map(sessionSummary),
      };
    },
  }),
];
