// Plugins: what is installed, the catalog of installable plugins, install and update,
// enable / disable / uninstall, plugin settings and the plugin repositories.

import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import { JellyfinHttpError } from '../jellyfin-client.ts';
import type { PackageInfo, PluginInfo, RepositoryInfo, SystemInfo, VersionInfo } from '../jellyfin-types.ts';
import { errorMessage } from '../log.ts';
import { findPlugin, NotFoundError } from '../lookup.ts';
import { patchTarget, type Target } from '../targets.ts';
import { restoreMasked } from '../unmask.ts';
import { applySelect, compact, normalizeId, redactSecrets, truncateString } from '../util.ts';
import { confirmInput, defineTool, dryRunInput, maxCharsInput, patchInput, selectInput, type Tool, waitForRestart } from './common.ts';

const enc = encodeURIComponent;
const RESTART_TIMEOUT_MS = 300_000;
const INACTIVE_STATUSES = new Set(['Superseded', 'Superceded', 'Deleted']);

function sameId(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && normalizeId(a) === normalizeId(b);
}

/** Compares dotted version numbers ("10.2.0.0"); non-numeric parts compare as text. */
export function compareVersions(a: string | undefined, b: string | undefined): number {
  const left = (a ?? '').split('.');
  const right = (b ?? '').split('.');
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const x = left[index] ?? '0';
    const y = right[index] ?? '0';
    const nx = Number(x);
    const ny = Number(y);
    const order = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x.localeCompare(y);
    if (order !== 0) return Math.sign(order);
  }
  return 0;
}

function newestFirst(versions: VersionInfo[] | undefined): VersionInfo[] {
  return [...(versions ?? [])].filter((version) => version.version).sort((a, b) => compareVersions(b.version, a.version));
}

async function catalog(ctx: JellyfinContext): Promise<PackageInfo[]> {
  // Jellyfin downloads every repository manifest to answer this.
  return (await ctx.get<PackageInfo[]>('/Packages', { timeoutMs: Math.max(ctx.config.requestTimeoutMs, 120_000) })) ?? [];
}

async function installedPlugins(ctx: JellyfinContext): Promise<PluginInfo[]> {
  return (await ctx.get<PluginInfo[]>('/Plugins')) ?? [];
}

/** All installed versions of a plugin, the one in use first. */
async function pluginVersions(ctx: JellyfinContext, nameOrId: string): Promise<PluginInfo[]> {
  const plugin = await findPlugin(ctx, nameOrId);
  const versions = (await installedPlugins(ctx)).filter((candidate) => sameId(candidate.Id, plugin.Id));
  return versions.sort((a, b) => {
    const inactive = Number(INACTIVE_STATUSES.has(a.Status ?? '')) - Number(INACTIVE_STATUSES.has(b.Status ?? ''));
    return inactive !== 0 ? inactive : compareVersions(b.Version, a.Version);
  });
}

function findPackage(packages: PackageInfo[], nameOrGuid: string): PackageInfo {
  const needle = nameOrGuid.trim().toLowerCase();
  const exact =
    packages.find((pkg) => pkg.guid !== undefined && sameId(pkg.guid, nameOrGuid)) ??
    packages.find((pkg) => pkg.name?.trim().toLowerCase() === needle);
  if (exact) return exact;
  const partial = packages.filter((pkg) => pkg.name?.toLowerCase().includes(needle));
  if (partial.length === 1 && partial[0]) return partial[0];
  if (partial.length > 1) {
    throw new NotFoundError(
      `"${nameOrGuid}" matches several plugins: ${partial.slice(0, 20).map((pkg) => `"${pkg.name}"`).join(', ')}. Use the exact name or guid.`,
    );
  }
  throw new NotFoundError(`No plugin "${nameOrGuid}" in the catalog. search_plugin_catalog lists what the repositories offer.`);
}

function pluginSummary(plugin: PluginInfo): Record<string, unknown> {
  return compact({
    name: plugin.Name,
    id: plugin.Id,
    version: plugin.Version,
    status: plugin.Status,
    description: truncateString(plugin.Description, 200),
    configurable: Boolean(plugin.ConfigurationFileName),
    canUninstall: plugin.CanUninstall,
  });
}

async function restartAndWait(ctx: JellyfinContext, signal: AbortSignal): Promise<Record<string, unknown>> {
  await ctx.post('/System/Restart');
  const result = await waitForRestart(ctx, RESTART_TIMEOUT_MS, signal);
  return { restarted: true, seconds: result.seconds };
}

const pluginInput = z.string().min(1).describe('Plugin name or id (from list_plugins)');

function checkRepositoryUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error(`"${url}" is not a URL. Repository URLs point to a manifest.json, e.g. https://example.com/jellyfin/manifest.json`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('Repository URLs must use https (or http)');
  return parsed.toString();
}

/** Whether `url` names the configured address `actual`, in full or masked as tool output shows it. */
function sameRepositoryUrl(url: string, actual: string | null | undefined): boolean {
  const wanted = url.trim().toLowerCase();
  return !!actual && (actual.toLowerCase() === wanted || redactSecrets(actual).toLowerCase() === wanted);
}

/** A URL to save: a masked one stands for the configured one, which is then kept exactly. */
function repositoryUrlToSave(url: string, current: RepositoryInfo[]): string {
  const real = restoreMasked(url.trim(), current) as string;
  return current.some((repo) => repo.Url === real) ? real : checkRepositoryUrl(real);
}

function repositorySummary(repository: RepositoryInfo): Record<string, unknown> {
  return compact({ name: repository.Name, url: repository.Url, enabled: repository.Enabled !== false });
}

export const pluginTools: Tool[] = [
  defineTool({
    name: 'list_plugins',
    title: 'List installed plugins',
    description:
      'Lists installed plugins with version, status (Active, Disabled, Restart = waits for a restart, Malfunctioned, ' +
      'NotSupported), whether they have settings, and installs that wait for a restart.',
    readOnly: true,
    input: {},
    async run(_args, ctx) {
      const [plugins, info] = await Promise.all([installedPlugins(ctx), ctx.get<SystemInfo>('/System/Info').catch(() => undefined)]);
      const pending = (info?.CompletedInstallations ?? []).map((install) => `${install.Name ?? '?'} ${install.Version ?? ''}`.trim());
      return compact({
        plugins: plugins.map(pluginSummary),
        pendingInstallations: pending,
        note: info?.HasPendingRestart ? 'Jellyfin needs a restart to finish plugin changes: restart_server.' : undefined,
      });
    },
  }),

  defineTool({
    name: 'get_plugin_config',
    title: 'Read plugin settings',
    description: "Reads a plugin's settings as JSON (the same values its settings page in the dashboard edits).",
    readOnly: true,
    input: { plugin: pluginInput, select: selectInput, maxChars: maxCharsInput },
    async run(args, ctx) {
      const [plugin] = await pluginVersions(ctx, args.plugin);
      if (!plugin?.Id) throw new NotFoundError(`Plugin "${args.plugin}" has no id`);
      try {
        const configuration = await ctx.get(`/Plugins/${enc(plugin.Id)}/Configuration`);
        return { plugin: plugin.Name, id: plugin.Id, version: plugin.Version, configuration: applySelect(configuration, args.select) };
      } catch (error) {
        if (error instanceof JellyfinHttpError && error.status === 404) {
          throw new NotFoundError(
            `Plugin "${plugin.Name}" has no settings Jellyfin can read` +
              (plugin.Status && plugin.Status !== 'Active'
                ? ` right now: it is ${plugin.Status}, and plugins load their settings once they are active (enabled, after a restart).`
                : ' (it has no settings).'),
          );
        }
        throw error;
      }
    },
  }),

  defineTool({
    name: 'update_plugin_config',
    title: 'Change plugin settings',
    description:
      'Changes plugin settings. Send only the keys to change (PascalCase, as get_plugin_config shows them); objects ' +
      'merge, arrays replace. Shows a diff, saves a snapshot for restore_change_snapshot, and verifies the result.',
    input: { plugin: pluginInput, patch: patchInput, dryRun: dryRunInput },
    async run(args, ctx) {
      const [plugin] = await pluginVersions(ctx, args.plugin);
      if (!plugin?.Id) throw new NotFoundError(`Plugin "${args.plugin}" has no id`);
      const target: Target = { kind: 'plugin-config', pluginId: plugin.Id, ...(plugin.Name ? { pluginName: plugin.Name } : {}) };
      const result = await patchTarget(ctx, target, args.patch, {
        label: `update_plugin_config ${plugin.Name ?? plugin.Id}: ${Object.keys(args.patch).join(', ')}`,
        dryRun: args.dryRun,
      });
      return result.applied ? { ...result, hint: 'Most plugins use new settings right away; if this one does not, restart_server.' } : result;
    },
  }),

  defineTool({
    name: 'search_plugin_catalog',
    title: 'Search installable plugins',
    description:
      'Searches the plugins offered by the configured repositories (manage_plugin_repositories adds more), with the ' +
      'newest version that works with this Jellyfin and whether it is installed or has an update.',
    readOnly: true,
    input: {
      query: z.string().optional().describe('Words to look for in the name, description, category or author'),
      category: z.string().optional().describe('Only this category, e.g. "Metadata", "Authentication", "General"'),
      installedOnly: z.boolean().optional().default(false).describe('Only installed plugins (useful to find updates)'),
      limit: z.number().int().min(1).max(300).optional().default(30),
      maxChars: maxCharsInput,
    },
    async run(args, ctx) {
      const [packages, plugins] = await Promise.all([catalog(ctx), installedPlugins(ctx)]);
      const words = (args.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const category = args.category?.trim().toLowerCase();
      const rows = packages
        .map((pkg) => {
          const installed = plugins.filter((plugin) => sameId(plugin.Id, pkg.guid) && !INACTIVE_STATUSES.has(plugin.Status ?? ''));
          const current = installed.sort((a, b) => compareVersions(b.Version, a.Version))[0];
          const latest = newestFirst(pkg.versions)[0];
          const text = [pkg.name, pkg.overview, pkg.description, pkg.category, pkg.owner].join(' ').toLowerCase();
          const nameHits = words.filter((word) => pkg.name?.toLowerCase().includes(word)).length;
          return { pkg, current, latest, text, nameHits };
        })
        .filter((row) => words.every((word) => row.text.includes(word)))
        .filter((row) => !category || row.pkg.category?.trim().toLowerCase() === category)
        .filter((row) => !args.installedOnly || row.current)
        .sort((a, b) => b.nameHits - a.nameHits || (a.pkg.name ?? '').localeCompare(b.pkg.name ?? ''));

      const categories = [...new Set(packages.map((pkg) => pkg.category).filter((name): name is string => Boolean(name)))].sort();
      return compact({
        catalogSize: packages.length,
        matched: rows.length,
        categories: words.length || category ? undefined : categories,
        plugins: rows.slice(0, args.limit).map(({ pkg, current, latest }) =>
          compact({
            name: pkg.name,
            guid: pkg.guid,
            category: pkg.category,
            author: pkg.owner,
            overview: truncateString(pkg.overview || pkg.description, 220),
            latestVersion: latest?.version ?? 'none for this Jellyfin version',
            repository: latest?.repositoryName,
            installed: current ? `${current.Version ?? '?'} (${current.Status ?? '?'})` : undefined,
            updateAvailable: current && latest && compareVersions(latest.version, current.Version) > 0 ? true : undefined,
          }),
        ),
        more: rows.length > args.limit ? `${rows.length - args.limit} more: raise limit or narrow the query` : undefined,
        next: 'install_plugin installs or updates one (Jellyfin needs a restart afterwards).',
      });
    },
  }),

  defineTool({
    name: 'install_plugin',
    title: 'Install or update a plugin',
    description:
      'Installs a plugin from the catalog, or updates an installed one to a newer version. Jellyfin downloads it ' +
      'before answering; it loads after a restart (restart: true does that and reports the plugin status).',
    input: {
      name: z.string().min(1).describe('Plugin name or guid from search_plugin_catalog'),
      version: z.string().optional().describe('Version to install (default: the newest one for this Jellyfin version)'),
      repositoryUrl: z.string().optional().describe('Only needed when several repositories offer the same plugin'),
      restart: z.boolean().optional().default(false).describe('Restart Jellyfin afterwards so the plugin loads'),
    },
    async run(args, ctx, extra) {
      const [packages, plugins] = await Promise.all([catalog(ctx), installedPlugins(ctx)]);
      const pkg = findPackage(packages, args.name);
      let versions = newestFirst(pkg.versions);
      const repository = args.repositoryUrl;
      if (repository) versions = versions.filter((version) => sameRepositoryUrl(repository, version.repositoryUrl));
      if (versions.length === 0) {
        throw new Error(
          `"${pkg.name}" has no version for this Jellyfin version${args.repositoryUrl ? ' in that repository' : ''}. ` +
            'Its repository may not have released one yet.',
        );
      }
      const wanted = args.version?.trim();
      const chosen = wanted ? versions.find((version) => version.version === wanted) : versions[0];
      if (!chosen?.version) {
        throw new Error(`"${pkg.name}" has no version ${wanted}. Available: ${versions.slice(0, 15).map((v) => v.version).join(', ')}`);
      }
      const existing = plugins.filter((plugin) => sameId(plugin.Id, pkg.guid));
      const same = existing.find((plugin) => plugin.Version === chosen.version && !INACTIVE_STATUSES.has(plugin.Status ?? ''));
      if (same) {
        return {
          plugin: pkg.name,
          version: chosen.version,
          alreadyInstalled: true,
          status: same.Status,
          note: same.Status === 'Restart' ? 'Installed; it loads after restart_server.' : 'This version is already installed.',
        };
      }

      await ctx.post(`/Packages/Installed/${enc(pkg.name ?? args.name)}`, undefined, {
        query: { assemblyGuid: pkg.guid, version: chosen.version, repositoryUrl: chosen.repositoryUrl },
        timeoutMs: Math.max(ctx.config.requestTimeoutMs, 300_000),
      });
      const previous = existing.find((plugin) => !INACTIVE_STATUSES.has(plugin.Status ?? ''));
      const result: Record<string, unknown> = compact({
        installed: pkg.name,
        version: chosen.version,
        updatedFrom: previous?.Version,
        repository: chosen.repositoryName,
        changelog: truncateString(chosen.changelog ?? undefined, 1500),
      });
      if (!args.restart) {
        return { ...result, note: 'Jellyfin loads the plugin after a restart: restart_server (or install_plugin with restart: true).' };
      }
      const restart = await restartAndWait(ctx, extra.signal);
      const after = (await installedPlugins(ctx)).filter((plugin) => sameId(plugin.Id, pkg.guid));
      const loaded = after.find((plugin) => plugin.Version === chosen.version);
      return {
        ...result,
        ...restart,
        status: loaded?.Status ?? 'not listed after the restart',
        ...(loaded?.Status === 'Active'
          ? { next: loaded.ConfigurationFileName ? 'get_plugin_config shows its settings.' : undefined }
          : { hint: 'The plugin did not become active; read_log with grep set to the plugin name shows why.' }),
      };
    },
  }),

  defineTool({
    name: 'manage_plugin',
    title: 'Enable, disable or uninstall a plugin',
    description:
      'Enables, disables or uninstalls an installed plugin. Every action takes effect after a restart (restart: true ' +
      'does it). Uninstalling needs confirm: true; the plugin settings are saved as a snapshot first.',
    destructive: true,
    input: {
      plugin: pluginInput,
      action: z.enum(['enable', 'disable', 'uninstall']),
      version: z.string().optional().describe('Which installed version, when list_plugins shows several'),
      confirm: confirmInput,
      restart: z.boolean().optional().default(false).describe('Restart Jellyfin afterwards'),
    },
    async run(args, ctx, extra) {
      const versions = await pluginVersions(ctx, args.plugin);
      const plugin = args.version ? versions.find((candidate) => candidate.Version === args.version) : versions[0];
      if (!plugin?.Id || !plugin.Version) {
        throw new NotFoundError(`No installed version ${args.version ?? ''} of "${args.plugin}". Installed: ${versions.map((v) => v.Version).join(', ')}`);
      }
      const name = plugin.Name ?? plugin.Id;
      const base = `/Plugins/${enc(plugin.Id)}/${enc(plugin.Version)}`;
      let result: Record<string, unknown>;

      if (args.action === 'uninstall') {
        if (plugin.CanUninstall === false) throw new Error(`"${name}" is built into Jellyfin and cannot be uninstalled; disable it instead.`);
        if (!args.confirm) {
          return {
            wouldUninstall: pluginSummary(plugin),
            note: 'Call again with confirm: true. install_plugin can reinstall it later.',
          };
        }
        let snapshotId: string | undefined;
        try {
          const configuration = await ctx.get(`/Plugins/${enc(plugin.Id)}/Configuration`);
          const target: Target = { kind: 'plugin-config', pluginId: plugin.Id, pluginName: name };
          snapshotId = (await ctx.snapshots.save(`uninstall_plugin ${name}`, target, configuration)).id;
        } catch {
          // Not every plugin has settings.
        }
        await ctx.del(base);
        result = compact({
          uninstalled: name,
          version: plugin.Version,
          snapshotId,
          note: snapshotId
            ? `Settings saved as snapshot ${snapshotId}; after a reinstall, restore_change_snapshot puts them back.`
            : undefined,
        });
      } else {
        await ctx.post(`${base}/${args.action === 'enable' ? 'Enable' : 'Disable'}`);
        result = { [args.action === 'enable' ? 'enabled' : 'disabled']: name, version: plugin.Version };
      }

      if (!args.restart) return { ...result, restartNeeded: true, next: 'restart_server applies it.' };
      try {
        return { ...result, ...(await restartAndWait(ctx, extra.signal)) };
      } catch (error) {
        return { ...result, restartFailed: errorMessage(error) };
      }
    },
  }),

  defineTool({
    name: 'manage_plugin_repositories',
    title: 'Manage plugin repositories',
    description:
      'Lists, adds, removes, enables or disables plugin repositories (the manifest URLs the catalog comes from), or ' +
      'replaces the whole list. Changes are snapshotted.',
    input: {
      action: z.enum(['list', 'add', 'remove', 'enable', 'disable', 'replace']).optional().default('list'),
      name: z.string().optional().describe('Repository name (add: defaults to the URL host)'),
      url: z.string().optional().describe('Manifest URL, e.g. https://repo.example.com/jellyfin/manifest.json'),
      repositories: z
        .array(z.object({ name: z.string().min(1), url: z.string().min(1), enabled: z.boolean().optional().default(true) }))
        .optional()
        .describe('replace: the complete new list'),
      dryRun: dryRunInput,
    },
    async run(args, ctx) {
      const current = (await ctx.get<RepositoryInfo[]>('/Repositories')) ?? [];
      if (args.action === 'list') return { repositories: current.map(repositorySummary) };

      const target: Target = { kind: 'plugin-repositories' };
      let next: RepositoryInfo[];
      if (args.action === 'replace') {
        if (!args.repositories) throw new Error('replace needs repositories: the complete new list');
        next = args.repositories.map((repo) => ({ Name: repo.name, Url: repositoryUrlToSave(repo.url, current), Enabled: repo.enabled }));
      } else if (args.action === 'add') {
        if (!args.url) throw new Error('add needs url');
        const url = repositoryUrlToSave(args.url, current);
        if (current.some((repo) => repo.Url?.toLowerCase() === url.toLowerCase())) {
          throw new Error(`That repository is already configured: ${url}`);
        }
        next = [...current, { Name: args.name?.trim() || new URL(url).host, Url: url, Enabled: true }];
      } else {
        if (!args.url && !args.name) throw new Error(`${args.action} needs name or url`);
        const { url, name } = args;
        const named = (repo: RepositoryInfo): boolean => !!name && repo.Name?.trim().toLowerCase() === name.trim().toLowerCase();
        let matching = current.filter((repo) => (url && sameRepositoryUrl(url, repo.Url)) || named(repo));
        if (new Set(matching.map((repo) => repo.Url)).size > 1) {
          // Masked, two addresses can look the same; then only the name tells them apart.
          const candidates = matching.map((repo) => `"${repo.Name}"`).join(', ');
          matching = matching.filter(named);
          if (matching.length !== 1) {
            throw new Error(`That fits several repositories (${candidates}). Give only the name of the one meant.`);
          }
        }
        const index = matching[0] ? current.indexOf(matching[0]) : -1;
        if (index < 0) {
          throw new NotFoundError(
            `No repository with that ${args.url ? 'URL' : 'name'}. Configured: ${current.map((repo) => `"${repo.Name}"`).join(', ') || '(none)'}`,
          );
        }
        next = current.map((repo) => ({ ...repo }));
        if (args.action === 'remove') next.splice(index, 1);
        else next[index] = { ...next[index], Enabled: args.action === 'enable' };
      }

      const result = await patchTarget(ctx, target, next, {
        mode: 'replace',
        label: `manage_plugin_repositories ${args.action} ${args.name ?? args.url ?? ''}`.trim(),
        dryRun: args.dryRun,
      });
      return {
        ...result,
        repositories: next.map(repositorySummary),
        ...(result.applied ? { next: 'search_plugin_catalog shows what the repositories offer now.' } : {}),
      };
    },
  }),
];
