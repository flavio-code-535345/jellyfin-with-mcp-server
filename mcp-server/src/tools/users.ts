// Users: list, create, change (name, password, admin rights, library access, policy and
// preferences) and delete Jellyfin accounts.

import * as z from 'zod';
import type { JellyfinContext } from '../context.ts';
import type { UserDto, UserPolicy, VirtualFolderInfo } from '../jellyfin-types.ts';
import { errorMessage } from '../log.ts';
import { findLibrary, findUser, listLibraries } from '../lookup.ts';
import { patchTarget, type Target } from '../targets.ts';
import { compact, isPlainObject, mergePatch, normalizeId } from '../util.ts';
import { confirmInput, defineTool, dryRunInput, type Tool } from './common.ts';

const enc = encodeURIComponent;
const ALL_LIBRARIES = new Set(['*', 'all']);

function sameName(a: string | undefined, b: string): boolean {
  return a !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase();
}

function sameId(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && normalizeId(a) === normalizeId(b);
}

function isEnabledAdmin(user: UserDto): boolean {
  return Boolean(user.Policy?.IsAdministrator) && !user.Policy?.IsDisabled;
}

async function listUsers(ctx: JellyfinContext): Promise<UserDto[]> {
  return (await ctx.get<UserDto[]>('/Users')) ?? [];
}

function libraryAccess(policy: UserPolicy | undefined, libraries: VirtualFolderInfo[]): string | string[] {
  if (!policy) return [];
  if (policy.EnableAllFolders) return 'all';
  return (policy.EnabledFolders ?? []).map((id) => libraries.find((library) => sameId(library.ItemId, id))?.Name ?? `unknown library ${id}`);
}

function userSummary(user: UserDto, libraries: VirtualFolderInfo[], mcpUserId: string | undefined): Record<string, unknown> {
  return compact({
    name: user.Name,
    id: user.Id,
    admin: user.Policy?.IsAdministrator === true ? true : undefined,
    disabled: user.Policy?.IsDisabled === true ? true : undefined,
    hiddenFromLogin: user.Policy?.IsHidden === true ? true : undefined,
    hasPassword: user.HasPassword,
    libraries: libraryAccess(user.Policy, libraries),
    lastLogin: user.LastLoginDate,
    lastActivity: user.LastActivityDate,
    usedByMcp: sameId(user.Id, mcpUserId) ? true : undefined,
  });
}

/** Library names or ids → the policy fields; "*" or "all" grants every library. */
async function resolveLibraries(ctx: JellyfinContext, input: string[]): Promise<{ all: boolean; ids: string[] }> {
  if (input.some((entry) => ALL_LIBRARIES.has(entry.trim().toLowerCase()))) return { all: true, ids: [] };
  const ids: string[] = [];
  for (const entry of input) {
    const library = await findLibrary(ctx, entry);
    if (library.ItemId && !ids.some((id) => sameId(id, library.ItemId))) ids.push(library.ItemId);
  }
  return { all: false, ids };
}

interface PolicyArgs {
  admin?: boolean | undefined;
  disabled?: boolean | undefined;
  hidden?: boolean | undefined;
  policy?: Record<string, unknown> | undefined;
}

function policyPatch(args: PolicyArgs, access: { all: boolean; ids: string[] } | undefined): Record<string, unknown> {
  const patch: Record<string, unknown> = { ...(args.policy ?? {}) };
  if (args.admin !== undefined) patch.IsAdministrator = args.admin;
  if (args.disabled !== undefined) patch.IsDisabled = args.disabled;
  if (args.hidden !== undefined) patch.IsHidden = args.hidden;
  if (access) {
    patch.EnableAllFolders = access.all;
    patch.EnabledFolders = access.ids;
  }
  return patch;
}

/** Refuses policy changes that would lock the MCP server or everyone out. */
function policyGuard(user: UserDto, users: UserDto[], mcpUserId: string | undefined): (next: unknown) => string | undefined {
  return (next) => {
    if (!isPlainObject(next)) return 'The policy must be a JSON object';
    const wasAdmin = user.Policy?.IsAdministrator === true;
    const demoted = wasAdmin && next.IsAdministrator === false;
    const disabling = next.IsDisabled === true && user.Policy?.IsDisabled !== true;
    if (sameId(user.Id, mcpUserId) && (demoted || disabling)) {
      return (
        `"${user.Name}" is the administrator the MCP server works as. Make another user an administrator, set ` +
        'JELLYFIN_ADMIN_USER to that user and restart the MCP container first.'
      );
    }
    if (wasAdmin && disabling) {
      return 'Jellyfin does not allow disabling an administrator: first remove the admin rights (admin: false), then disable the user.';
    }
    if (demoted && !users.some((other) => !sameId(other.Id, user.Id) && isEnabledAdmin(other))) {
      return `"${user.Name}" is the only enabled administrator; Jellyfin needs at least one.`;
    }
    return undefined;
  };
}

const recordInput = (description: string) => z.record(z.string(), z.unknown()).optional().describe(description);

const POLICY_EXAMPLE =
  'Other UserPolicy fields (PascalCase), e.g. {"EnableContentDeletion": false, "EnableRemoteAccess": false, ' +
  '"MaxParentalRating": 13, "EnableVideoPlaybackTranscoding": false, "RemoteClientBitrateLimit": 8000000}';
const CONFIGURATION_EXAMPLE =
  'UserConfiguration fields (playback and display preferences), e.g. {"AudioLanguagePreference": "eng", ' +
  '"SubtitleLanguagePreference": "eng", "SubtitleMode": "Smart", "EnableNextEpisodeAutoPlay": true}';
const LIBRARIES_DESCRIPTION = 'Library names or ids the user may see; ["*"] means all libraries';

export const userTools: Tool[] = [
  defineTool({
    name: 'list_users',
    title: 'List users',
    description:
      'Lists the Jellyfin users with admin/disabled state, password, library access and last activity. ' +
      'With user: shows that user in full, including the complete policy and preferences that update_user changes.',
    readOnly: true,
    input: {
      user: z.string().optional().describe('User name or id to show in full'),
    },
    async run(args, ctx) {
      const libraries = await listLibraries(ctx);
      const mcpUserId = ctx.authInfo?.userId;
      if (args.user) {
        const user = await findUser(ctx, args.user);
        const full = await ctx.get<UserDto>(`/Users/${enc(user.Id)}`);
        return { ...userSummary(full, libraries, mcpUserId), policy: full.Policy, configuration: full.Configuration };
      }
      return (await listUsers(ctx)).map((user) => userSummary(user, libraries, mcpUserId));
    },
  }),

  defineTool({
    name: 'create_user',
    title: 'Create a user',
    description:
      'Creates a Jellyfin user with a password, library access (all by default), optional admin rights, other policy ' +
      'settings and playback preferences.',
    input: {
      name: z.string().min(1).max(100),
      password: z.string().optional().describe('Leave out only for a user without a password (anyone can sign in as them)'),
      admin: z.boolean().optional().default(false),
      libraries: z.array(z.string()).optional().describe(`${LIBRARIES_DESCRIPTION} (default)`),
      hidden: z.boolean().optional().describe('Hide the user from the user list on the login screen'),
      policy: recordInput(POLICY_EXAMPLE),
      configuration: recordInput(CONFIGURATION_EXAMPLE),
    },
    async run(args, ctx) {
      const name = args.name.trim();
      if (!name) throw new Error('The user name must not be empty');
      if ((await listUsers(ctx)).some((user) => sameName(user.Name, name))) {
        throw new Error(`A user named "${name}" already exists; update_user changes it`);
      }
      const access = args.libraries ? await resolveLibraries(ctx, args.libraries) : { all: true, ids: [] };
      const created = await ctx.post<UserDto>('/Users/New', compact({ Name: name, Password: args.password }));
      if (!created?.Id) throw new Error('Jellyfin did not return the new user');
      const userId = created.Id;

      const warnings: string[] = [];
      try {
        const policy = await patchTarget(
          ctx,
          { kind: 'user-policy', userId, userName: name },
          policyPatch({ admin: args.admin, hidden: args.hidden, policy: args.policy }, access),
          { label: `create_user ${name} policy` },
        );
        warnings.push(...(policy.warnings ?? []));
        if (args.configuration) {
          const configuration = await patchTarget(ctx, { kind: 'user-configuration', userId, userName: name }, args.configuration, {
            label: `create_user ${name} configuration`,
          });
          warnings.push(...(configuration.warnings ?? []));
        }
      } catch (error) {
        throw new Error(`Created user "${name}" (${userId}), but setting its permissions failed: ${errorMessage(error)}. update_user can finish it.`);
      }
      if (!args.password) warnings.push('The user has no password: anyone who can reach Jellyfin can sign in as them. update_user with password sets one.');

      const user = await ctx.get<UserDto>(`/Users/${enc(userId)}`);
      return compact({ created: userSummary(user, await listLibraries(ctx), ctx.authInfo?.userId), warnings });
    },
  }),

  defineTool({
    name: 'update_user',
    title: 'Change a user',
    description:
      'Changes a user: rename, set or remove the password, admin rights, disable/enable, hide from the login ' +
      'screen, library access, any other policy field and playback preferences. Policy and preference changes save ' +
      'a snapshot (restore_change_snapshot undoes them); dryRun shows the diff first.',
    input: {
      user: z.string().describe('User name or id'),
      newName: z.string().max(100).optional(),
      password: z.string().min(1).optional().describe('New password (signs the user out of their other sessions)'),
      resetPassword: z.boolean().optional().describe('Remove the password'),
      admin: z.boolean().optional(),
      disabled: z.boolean().optional().describe('A disabled user cannot sign in'),
      hidden: z.boolean().optional().describe('Hide the user from the user list on the login screen'),
      libraries: z.array(z.string()).optional().describe(LIBRARIES_DESCRIPTION),
      policy: recordInput(POLICY_EXAMPLE),
      configuration: recordInput(CONFIGURATION_EXAMPLE),
      dryRun: dryRunInput,
    },
    async run(args, ctx) {
      const user = await findUser(ctx, args.user);
      const users = await listUsers(ctx);
      const mcpUserId = ctx.authInfo?.userId;
      if (args.password !== undefined && args.resetPassword) throw new Error('Give either password or resetPassword, not both');

      const newName = args.newName?.trim();
      const rename = newName && newName !== user.Name ? newName : undefined;
      if (rename && users.some((other) => !sameId(other.Id, user.Id) && sameName(other.Name, rename))) {
        throw new Error(`Another user is already named "${rename}"`);
      }
      const access = args.libraries ? await resolveLibraries(ctx, args.libraries) : undefined;
      const patch = policyPatch(args, access);
      const hasPolicy = Object.keys(patch).length > 0;
      if (!rename && args.password === undefined && !args.resetPassword && !hasPolicy && !args.configuration) {
        throw new Error('Nothing to change: give newName, password, resetPassword, admin, disabled, hidden, libraries, policy or configuration');
      }

      const guard = policyGuard(user, users, mcpUserId);
      if (hasPolicy) {
        const refusal = guard(mergePatch(user.Policy ?? {}, patch).value);
        if (refusal) throw new Error(refusal);
      }

      const warnings: string[] = [];
      const isMcpLogin = sameName(user.Name, ctx.config.adminUser) && Boolean(ctx.config.adminPassword);
      if (isMcpLogin && (args.password !== undefined || args.resetPassword)) {
        warnings.push(
          'This is JELLYFIN_ADMIN_USER: set JELLYFIN_ADMIN_PASSWORD in the stack to the new password, or the MCP server cannot sign in again if its API key is ever revoked.',
        );
      }
      if (isMcpLogin && rename) {
        warnings.push(`This is JELLYFIN_ADMIN_USER: set it to "${rename}" in the stack, or the MCP server cannot sign in again if its API key is ever revoked.`);
      }

      const policyTarget: Target = { kind: 'user-policy', userId: user.Id, ...(user.Name ? { userName: user.Name } : {}) };
      const configurationTarget: Target = { kind: 'user-configuration', userId: user.Id, ...(user.Name ? { userName: user.Name } : {}) };
      const label = `update_user ${rename ?? user.Name ?? user.Id}`;
      const passwordNote =
        args.password !== undefined ? 'set (the user is signed out of their other sessions)'
        : args.resetPassword ? 'removed: the user signs in without a password'
        : undefined;

      if (args.dryRun) {
        const policy = hasPolicy ? await patchTarget(ctx, policyTarget, patch, { label, dryRun: true, validate: guard }) : undefined;
        const configuration = args.configuration
          ? await patchTarget(ctx, configurationTarget, args.configuration, { label, dryRun: true })
          : undefined;
        return compact({
          dryRun: true,
          rename: rename ? `Would rename "${user.Name}" to "${rename}"` : undefined,
          password: passwordNote ? `Would be ${passwordNote.split(' (')[0]}` : undefined,
          policy,
          configuration,
          warnings,
        });
      }

      if (rename) {
        // POST /Users renames when the name differs; it also re-saves the (unchanged) preferences.
        const fresh = await ctx.get<UserDto>(`/Users/${enc(user.Id)}`);
        await ctx.post('/Users', { ...fresh, Name: rename }, { query: { userId: user.Id } });
      }
      if (args.password !== undefined) {
        await ctx.post('/Users/Password', { NewPw: args.password, ResetPassword: false }, { query: { userId: user.Id } });
      } else if (args.resetPassword) {
        await ctx.post('/Users/Password', { ResetPassword: true }, { query: { userId: user.Id } });
      }
      const policy = hasPolicy ? await patchTarget(ctx, policyTarget, patch, { label: `${label} policy`, validate: guard }) : undefined;
      const configuration = args.configuration
        ? await patchTarget(ctx, configurationTarget, args.configuration, { label: `${label} preferences` })
        : undefined;

      return compact({
        user: rename ?? user.Name,
        renamed: rename ? `"${user.Name}" → "${rename}"` : undefined,
        password: passwordNote,
        policy,
        configuration,
        warnings,
      });
    },
  }),

  defineTool({
    name: 'delete_user',
    title: 'Delete a user',
    description:
      'Deletes a Jellyfin user and their watch history, favorites and preferences. This cannot be undone. Without ' +
      'confirm: true it only shows who would be deleted.',
    destructive: true,
    input: {
      user: z.string().describe('User name or id'),
      confirm: confirmInput,
    },
    async run(args, ctx) {
      const user = await findUser(ctx, args.user);
      const users = await listUsers(ctx);
      if (sameId(user.Id, ctx.authInfo?.userId)) {
        throw new Error(
          `"${user.Name}" is the administrator the MCP server works as. Make another user an administrator, set JELLYFIN_ADMIN_USER to that user and restart the MCP container first.`,
        );
      }
      if (isEnabledAdmin(user) && !users.some((other) => !sameId(other.Id, user.Id) && isEnabledAdmin(other))) {
        throw new Error(`"${user.Name}" is the only enabled administrator; Jellyfin needs at least one.`);
      }
      if (!args.confirm) {
        return {
          wouldDelete: userSummary(user, await listLibraries(ctx), ctx.authInfo?.userId),
          note: 'Nothing was deleted. Deleting cannot be undone (watch history and favorites are lost); call again with confirm: true.',
        };
      }
      await ctx.del(`/Users/${enc(user.Id)}`);
      return { deleted: user.Name, id: user.Id };
    },
  }),
];
