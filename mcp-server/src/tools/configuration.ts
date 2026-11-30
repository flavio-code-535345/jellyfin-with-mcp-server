// Server configuration, named configurations and branding (custom CSS, login text).

import * as z from 'zod';
import { JellyfinHttpError } from '../jellyfin-client.ts';
import { patchTarget, type Target } from '../targets.ts';
import { applySelect, isPlainObject } from '../util.ts';
import { defineTool, dryRunInput, maxCharsInput, patchInput, selectInput, type Tool } from './common.ts';

const COMMON_KEYS = 'encoding (transcoding, hardware acceleration), network (ports, HTTPS, base URL, remote access), ' +
  'branding (custom CSS, login disclaimer, splash screen), metadata (people image fetching), xbmcmetadata (NFO files), livetv';

/** Settings in these configurations only take effect after a restart. */
const RESTART_KEYS = new Set(['network']);

function configTarget(key: string | undefined): Target {
  const clean = key?.trim();
  return !clean || clean.toLowerCase() === 'server' ? { kind: 'server-config' } : { kind: 'named-config', key: clean };
}

function notFoundHint(error: unknown, key: string | undefined): never {
  if (error instanceof JellyfinHttpError && error.status === 404 && key) {
    throw new Error(`No configuration named "${key}". Common keys: ${COMMON_KEYS}. Plugins keep theirs separately (get_plugin_config).`);
  }
  throw error;
}

export const configurationTools: Tool[] = [
  defineTool({
    name: 'get_config',
    title: 'Read server configuration',
    description:
      'Reads the main server configuration (no key: ServerName, UICulture, metadata language, library scan and ' +
      `trickplay options, …) or a named configuration: ${COMMON_KEYS}. ` +
      'api_describe with schema "ServerConfiguration", "EncodingOptions" or "NetworkConfiguration" explains the fields.',
    readOnly: true,
    input: {
      key: z.string().optional().describe('Named configuration, e.g. "encoding". Leave out for the main configuration.'),
      select: selectInput,
      maxChars: maxCharsInput,
    },
    async run(args, ctx) {
      const target = configTarget(args.key);
      const path = target.kind === 'named-config' ? `/System/Configuration/${encodeURIComponent(target.key)}` : '/System/Configuration';
      const value = await ctx.get(path).catch((error: unknown) => notFoundHint(error, args.key));
      return applySelect(value, args.select);
    },
  }),

  defineTool({
    name: 'update_config',
    title: 'Change server configuration',
    description:
      'Changes the main server configuration (no key) or a named configuration (key "encoding", "network", …). ' +
      'Send only the keys to change; objects merge, arrays replace. Shows a diff, saves a snapshot for ' +
      'restore_change_snapshot, then reads the value back and warns about anything Jellyfin did not keep. ' +
      'Use dryRun first for big changes. Example: {"key": "encoding", "patch": {"HardwareAccelerationType": "vaapi"}}.',
    input: {
      key: z.string().optional().describe('Named configuration, e.g. "encoding". Leave out for the main configuration.'),
      patch: patchInput,
      dryRun: dryRunInput,
    },
    async run(args, ctx) {
      const target = configTarget(args.key);
      const label = `update_config ${target.kind === 'named-config' ? target.key : 'server'}: ${Object.keys(args.patch).join(', ')}`;
      const result = await patchTarget(ctx, target, args.patch, { label, dryRun: args.dryRun }).catch((error: unknown) =>
        notFoundHint(error, args.key),
      );
      if (result.applied && target.kind === 'named-config' && RESTART_KEYS.has(target.key.toLowerCase())) {
        return { ...result, restartNeeded: 'Network settings take effect after restart_server.' };
      }
      return result;
    },
  }),

  defineTool({
    name: 'set_branding',
    title: 'Set custom CSS and login text',
    description:
      'Themes the Jellyfin web client: custom CSS (applies to the web client and the apps built on it), the login ' +
      'disclaimer (HTML shown under the login form) and the splash screen. cssMode "append" adds to the current CSS, ' +
      '"replace" swaps it. Saves a snapshot, so restore_change_snapshot undoes it. Reload the web page to see the change.',
    input: {
      customCss: z.string().max(1_000_000).optional().describe('CSS, e.g. ":root { --accent: #00a4dc; } .skinHeader { background: #101820; }"'),
      cssMode: z.enum(['replace', 'append', 'prepend']).optional().default('replace'),
      loginDisclaimer: z.string().max(100_000).optional().describe('HTML under the login form; an empty string removes it'),
      splashscreenEnabled: z.boolean().optional(),
      dryRun: dryRunInput,
    },
    async run(args, ctx) {
      const target: Target = { kind: 'named-config', key: 'branding' };
      const patch: Record<string, unknown> = {};
      if (args.customCss !== undefined) {
        const current = await ctx.get<Record<string, unknown>>('/System/Configuration/branding');
        const existing = isPlainObject(current) && typeof current.CustomCss === 'string' ? current.CustomCss : '';
        const css = args.customCss.trim();
        patch.CustomCss =
          args.cssMode === 'append' ? [existing.trimEnd(), css].filter(Boolean).join('\n\n')
          : args.cssMode === 'prepend' ? [css, existing.trimStart()].filter(Boolean).join('\n\n')
          : css;
      }
      if (args.loginDisclaimer !== undefined) patch.LoginDisclaimer = args.loginDisclaimer;
      if (args.splashscreenEnabled !== undefined) patch.SplashscreenEnabled = args.splashscreenEnabled;
      if (Object.keys(patch).length === 0) throw new Error('Give customCss, loginDisclaimer or splashscreenEnabled');
      const result = await patchTarget(ctx, target, patch, { label: `set_branding ${Object.keys(patch).join(', ')}`, dryRun: args.dryRun });
      return {
        ...result,
        ...(typeof patch.CustomCss === 'string' ? { cssLength: patch.CustomCss.length } : {}),
        ...(result.applied ? { next: 'Reload the Jellyfin web page (Ctrl+F5) to see the change.' } : {}),
      };
    },
  }),
];
