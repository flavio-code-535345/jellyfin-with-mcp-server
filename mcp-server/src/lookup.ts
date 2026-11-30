// Resolves the names and ids people type ("Movies", "admin", "Scan Media Library")
// to Jellyfin objects, with errors that list what exists.

import type { Api } from './context.ts';
import type { PluginInfo, TaskInfo, UserDto, VirtualFolderInfo } from './jellyfin-types.ts';
import { normalizeId } from './util.ts';

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

function listNames(names: Array<string | undefined>, max = 30): string {
  const shown = names.filter((name): name is string => Boolean(name));
  if (shown.length === 0) return '(none)';
  const head = shown.slice(0, max).map((name) => `"${name}"`).join(', ');
  return shown.length > max ? `${head}, … (${shown.length - max} more)` : head;
}

function sameId(a: string | undefined, b: string): boolean {
  return a !== undefined && normalizeId(a) === normalizeId(b);
}

function sameName(a: string | undefined, b: string): boolean {
  return a !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase();
}

export async function listLibraries(api: Api): Promise<VirtualFolderInfo[]> {
  return (await api.get<VirtualFolderInfo[]>('/Library/VirtualFolders')) ?? [];
}

export async function findLibrary(api: Api, nameOrId: string): Promise<VirtualFolderInfo> {
  const libraries = await listLibraries(api);
  const match =
    libraries.find((library) => sameId(library.ItemId, nameOrId)) ??
    libraries.find((library) => sameName(library.Name, nameOrId));
  if (!match) {
    throw new NotFoundError(`No library named or with id "${nameOrId}". Libraries: ${listNames(libraries.map((l) => l.Name))}`);
  }
  return match;
}

export async function findUser(api: Api, nameOrId: string): Promise<UserDto> {
  const users = (await api.get<UserDto[]>('/Users')) ?? [];
  const match = users.find((user) => sameId(user.Id, nameOrId)) ?? users.find((user) => sameName(user.Name, nameOrId));
  if (!match) throw new NotFoundError(`No user named or with id "${nameOrId}". Users: ${listNames(users.map((u) => u.Name))}`);
  return match;
}

export async function findPlugin(api: Api, nameOrId: string): Promise<PluginInfo> {
  const plugins = (await api.get<PluginInfo[]>('/Plugins')) ?? [];
  const exact =
    plugins.find((plugin) => sameId(plugin.Id, nameOrId)) ?? plugins.find((plugin) => sameName(plugin.Name, nameOrId));
  if (exact) return exact;
  const needle = nameOrId.trim().toLowerCase();
  const partial = plugins.filter((plugin) => plugin.Name?.toLowerCase().includes(needle));
  if (partial.length === 1 && partial[0]) return partial[0];
  if (partial.length > 1) {
    throw new NotFoundError(`"${nameOrId}" matches several plugins: ${listNames(partial.map((p) => p.Name))}. Use the exact name or id.`);
  }
  throw new NotFoundError(`No installed plugin named or with id "${nameOrId}". Installed: ${listNames(plugins.map((p) => p.Name))}`);
}

export async function findTask(api: Api, nameKeyOrId: string): Promise<TaskInfo> {
  const tasks = (await api.get<TaskInfo[]>('/ScheduledTasks', { query: { isHidden: false } })) ?? [];
  const hidden = (await api.get<TaskInfo[]>('/ScheduledTasks', { query: { isHidden: true } }).catch(() => [])) ?? [];
  const all = [...tasks, ...hidden.filter((task) => !tasks.some((t) => t.Id === task.Id))];
  const exact =
    all.find((task) => task.Id === nameKeyOrId || sameId(task.Id, nameKeyOrId)) ??
    all.find((task) => sameName(task.Key, nameKeyOrId)) ??
    all.find((task) => sameName(task.Name, nameKeyOrId));
  if (exact) return exact;
  const needle = nameKeyOrId.trim().toLowerCase();
  const partial = all.filter(
    (task) => task.Name?.toLowerCase().includes(needle) || task.Key?.toLowerCase().includes(needle),
  );
  if (partial.length === 1 && partial[0]) return partial[0];
  if (partial.length > 1) {
    throw new NotFoundError(`"${nameKeyOrId}" matches several tasks: ${listNames(partial.map((t) => t.Name))}. Use the exact name, key or id.`);
  }
  throw new NotFoundError(`No scheduled task "${nameKeyOrId}". Tasks: ${listNames(tasks.map((t) => t.Name))}`);
}
