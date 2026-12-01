// End-to-end test: drives the MCP server over Streamable HTTP with the MCP SDK client, the way
// an agent does, and checks every change through the tools themselves.
//
// Against the fake Jellyfin (default):
//   npm run e2e
// starts test/fake and src/index.ts, and also checks what only the fake can show: the requests
// that reached Jellyfin, and anything the real server would have done differently.
//
// Against a running stack (CI starts docker-compose.yml with a real Jellyfin):
//   E2E_MCP_URL=http://localhost:8097/mcp E2E_MCP_TOKEN=<MCP_AUTH_TOKEN> npm run e2e
// The stack needs the sample video and folders that CI creates (see .github/workflows/ci.yml).
// The test creates and removes its own library, user and API key, and restores a backup it makes.
// Plugin installs, which change the stack for good, run only against the fake.
//
// E2E_VERBOSE=1 prints every tool call and result.
// E2E_KEEP_GOING=1 runs the remaining steps after a step fails and lists the failed steps at the
// end. CI sets it against the real Jellyfin, where one run takes several minutes.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FakeServer, RequestRecord } from '../fake/jellyfin.ts';

/** Tool results are JSON documents; the assertions check their shape as they read them. */
// biome-ignore lint/suspicious/noExplicitAny: test code reads JSON loosely
type Json = any;

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MCP_URL = process.env.E2E_MCP_URL?.trim() || undefined;
const LOCAL = MCP_URL === undefined;
const VERBOSE = process.env.E2E_VERBOSE === '1';
const KEEP_GOING = process.env.E2E_KEEP_GOING === '1';

// Jellyfin skips video files with the word "sample" in their name, so the title avoids it.
const SAMPLE_TITLE = 'Jellyfin MCP E2E Movie';
const SAMPLE_FOLDER = `/media/movies/${SAMPLE_TITLE} (2024)`;
const SAMPLE_FILE = `${SAMPLE_FOLDER}/${SAMPLE_TITLE} (2024).mkv`;
const LIBRARY = 'E2E Movies';
const RENAMED = 'E2E Films';
const VIEWER = 'e2e-viewer';
const SCRIPT_KEY = 'E2E Script';
const MCP_KEY_NAME = 'Jellyfin MCP';
const MISSING_LIBRARY = 'E2E No Such Library';
const TEST_PLUGIN = 'E2E Test Plugin';
const QUICK_TASK = 'Clean Log Directory';
/** A token in any of the forms Jellyfin writes them: query strings, auth headers, log lines, JSON. */
const UNMASKED_TOKEN = /(?:api_?key=|access_?token=|Token="|access token "?|"AccessToken"\s*:\s*")[0-9a-f]{32}\b/i;
const SCAN_TIMEOUT_SECONDS = 300;
// Addresses with made-up secrets inside. No tool output may show the secrets themselves.
const ADDRESS_KEY = '5f0e2c9a-1b7d-4e3a-9c46-8a2d0f6b1e77';
const ADDRESS_BLOB = 'E2xK9mQ7vR4tY8wZ1aB5cD0fG3hJ6kL2nP9sT4uV7xW1yA8bC5dE0';
const ADDON_URL = `https://addon.example.test/stremio/${ADDRESS_KEY}/${ADDRESS_BLOB}/manifest.json`;
const MASKED_ADDON_URL = 'https://addon.example.test/stremio/5f0e…1e77/E2xK…5dE0/manifest.json';
const SECRET_REPOSITORY = 'E2E Secret Repository';
const STREAM_HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

// ---------------------------------------------------------------------------------------------
// Helpers

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
}

function parseJson(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined>, intervalMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}${lastError ? ` (last error: ${messageOf(lastError)})` : ''}`);
    }
    await sleep(intervalMs);
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------------------------
// The stack under test

/** The MCP server as a child process (local mode), with its log kept for failure reports. */
class McpProcess {
  readonly output: string[] = [];
  readonly port: number;
  private readonly env: NodeJS.ProcessEnv;
  private child: ChildProcess | undefined;

  constructor(env: NodeJS.ProcessEnv, port: number) {
    this.env = env;
    this.port = port;
  }

  async start(): Promise<void> {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.ts')], {
      cwd: ROOT,
      env: this.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.capture(child.stdout);
    this.capture(child.stderr);
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`The MCP server exited with code ${child.exitCode} while starting`);
      try {
        if ((await fetch(`http://127.0.0.1:${this.port}/healthz`)).ok) return;
      } catch {
        // Not listening yet.
      }
      if (Date.now() > deadline) throw new Error('The MCP server did not start listening within 30 s');
      await sleep(200);
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    await exited;
    clearTimeout(timer);
  }

  private capture(stream: Readable | null): void {
    if (!stream) return;
    stream.setEncoding('utf8');
    let pending = '';
    stream.on('data', (chunk: string) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      this.output.push(...lines);
      if (this.output.length > 3000) this.output.splice(0, this.output.length - 3000);
    });
  }
}

interface Stack {
  url: string;
  token: string;
  fake?: FakeServer;
  mcp?: McpProcess;
  close(): Promise<void>;
}

async function startLocalStack(): Promise<Stack> {
  const { startFakeJellyfin } = await import('../fake/jellyfin.ts');
  const fake = await startFakeJellyfin({ restartMs: 1200, taskMs: 800, startupMs: 800 });
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'jellyfin-mcp-e2e-'));
  const port = await freePort();
  const token = randomBytes(24).toString('hex');
  const mcp = new McpProcess(
    {
      ...process.env,
      JELLYFIN_URL: fake.url,
      JELLYFIN_API_KEY: '',
      JELLYFIN_ADMIN_USER: 'admin',
      JELLYFIN_ADMIN_PASSWORD: randomBytes(12).toString('base64url'),
      JELLYFIN_SERVER_NAME: 'E2E Jellyfin',
      MCP_TRANSPORT: 'http',
      MCP_HOST: '127.0.0.1',
      MCP_PORT: String(port),
      MCP_AUTH_TOKEN: token,
      MCP_STATE_DIR: stateDir,
      MCP_LOG_LEVEL: 'debug',
    },
    port,
  );
  await mcp.start();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    fake,
    mcp,
    async close() {
      await mcp.stop();
      await fake.close();
      await rm(stateDir, { recursive: true, force: true });
    },
  };
}

function realStack(url: string): Stack {
  const token = process.env.E2E_MCP_TOKEN?.trim();
  if (!token) throw new Error("Set E2E_MCP_TOKEN to the stack's MCP_AUTH_TOKEN");
  return { url, token, close: async () => undefined };
}

// ---------------------------------------------------------------------------------------------
// Calling tools

let client: Client | undefined;
/** Every tool result, to check afterwards that none of them shows a token. */
const outputs: Array<{ tool: string; text: string }> = [];

async function connect(stack: Stack): Promise<Client> {
  const next = new Client({ name: 'jellyfin-mcp-e2e', version: '1.0.0' });
  await next.connect(
    new StreamableHTTPClientTransport(new URL(stack.url), {
      requestInit: { headers: { Authorization: `Bearer ${stack.token}` } },
    }),
  );
  return next;
}

interface ToolResult {
  text: string;
  data: Json;
  failed: boolean;
}

interface CallOptions {
  /** The call must fail. */
  fails?: boolean;
  /** Either outcome is fine (for calls that need the internet against a real server). */
  soft?: boolean;
  timeoutMs?: number;
}

async function call(tool: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<ToolResult> {
  if (!client) throw new Error('Not connected');
  const response = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: options.timeoutMs ?? 120_000 });
  const parts = (Array.isArray(response.content) ? response.content : []) as Array<{ type: string; text?: string }>;
  const text = parts.map((part) => (part.type === 'text' ? (part.text ?? '') : `[${part.type}]`)).join('\n');
  const failed = response.isError === true;
  outputs.push({ tool, text });
  if (VERBOSE) console.log(`    ${tool} ${JSON.stringify(args)}\n    ${failed ? '[error] ' : ''}${shorten(text, 4000).replace(/\n/g, '\n    ')}`);
  if (!options.soft) {
    if (failed && !options.fails) throw new Error(`${tool} failed: ${text}`);
    if (!failed && options.fails) throw new Error(`${tool} should have failed, but returned: ${shorten(text, 800)}`);
  } else if (failed) {
    console.log(`  (${tool} failed, which is allowed here: ${shorten(text, 300)})`);
  }
  // A selected string value comes back as plain text rather than JSON.
  const parsed = parseJson(text);
  return { text, data: parsed === undefined ? text : parsed, failed };
}

/** The steps that failed when E2E_KEEP_GOING is set. */
const failedSteps: string[] = [];

async function step(name: string, run: () => Promise<void>): Promise<void> {
  const started = Date.now();
  if (VERBOSE) console.log(`• ${name}`);
  else process.stdout.write(`• ${name} … `);
  try {
    await run();
  } catch (error) {
    if (!VERBOSE) process.stdout.write('FAILED\n');
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    const report = `Step "${name}" failed:\n${detail}`;
    if (!KEEP_GOING) throw new Error(report);
    // Later steps can fail because this one did, so the first failure is the one to read first.
    console.error(`${report}\n`);
    failedSteps.push(name);
    return;
  }
  const ms = Date.now() - started;
  console.log(VERBOSE ? `  ok (${ms} ms)` : `ok (${ms} ms)`);
}

// Shortcuts for reading state through the tools.

async function serverStatus(): Promise<Json> {
  return (await call('server_status')).data;
}

async function waitUntilConnected(timeoutMs: number): Promise<Json> {
  return waitFor(
    'the MCP server to connect to Jellyfin',
    timeoutMs,
    async () => {
      const status = await serverStatus();
      return status?.mcp?.connection === 'ready' && status.server ? status : undefined;
    },
    2000,
  );
}

async function findLibrary(name: string): Promise<Json | undefined> {
  const libraries: Json[] = (await call('list_libraries', { includeOptions: true })).data;
  return libraries.find((library) => library.name === name);
}

async function findUser(name: string): Promise<Json | undefined> {
  const users: Json[] = (await call('list_users')).data;
  return users.find((user) => user.name === name);
}

async function serverSetting(key: string): Promise<unknown> {
  return (await call('get_config', { select: key })).data;
}

/** The sample movie, found by its file: Jellyfin names a movie that has a folder of its own after the folder. */
async function findSampleMovie(): Promise<Json> {
  const { data } = await call('search_items', { searchTerm: 'E2E Movie', types: ['Movie'] });
  assert.ok(Array.isArray(data.items), 'search_items always returns an items list');
  const movie = (data.items as Json[]).find((item) => item.path === SAMPLE_FILE);
  assert.ok(movie, `search_items finds ${SAMPLE_FILE} (found: ${JSON.stringify((data.items as Json[]).map((item) => item.path))})`);
  return movie;
}

async function scanLibrary(name: string): Promise<Json> {
  return (
    await call('scan_libraries', { library: name, wait: true, timeoutSeconds: SCAN_TIMEOUT_SECONDS }, { timeoutMs: (SCAN_TIMEOUT_SECONDS + 30) * 1000 })
  ).data;
}

async function taskTriggers(name: string): Promise<string[]> {
  const tasks: Json[] = (await call('list_tasks', { name })).data.tasks;
  const task = tasks.find((candidate) => candidate.name === name);
  assert.ok(task, `list_tasks shows "${name}"`);
  return task.triggers;
}

// ---------------------------------------------------------------------------------------------
// The scenario

async function scenario(stack: Stack): Promise<void> {
  const fake = stack.fake;
  let admin = '';
  let version = '';
  let movieId = '';
  let movieName = '';
  let scriptKey = '';

  await step('the MCP endpoint rejects requests without the token', async () => {
    const response = await fetch(stack.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } },
      }),
    });
    assert.equal(response.status, 401);
  });

  await step('lists the tools and prompts', async () => {
    client = await connect(stack);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 44, `expected 44 tools, got ${tools.map((tool) => tool.name).join(', ')}`);
    for (const tool of tools) {
      assert.ok((tool.description ?? '').length > 20, `${tool.name} has a description`);
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name} says whether it is read-only`);
    }
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((prompt) => prompt.name).sort(), ['design_theme', 'health_check', 'setup_libraries']);
    const prompt = await client.getPrompt({ name: 'setup_libraries', arguments: { mediaRoot: '/media' } });
    assert.match(JSON.stringify(prompt.messages), /\/media/);
  });

  await step('connects to Jellyfin', async () => {
    const status = await waitUntilConnected(LOCAL ? 30_000 : 300_000);
    admin = status.mcp.auth.adminUser;
    version = status.server.version;
    assert.ok(admin, 'server_status names the admin user');
    assert.match(version, /^\d+\.\d+\.\d+/);
    if (fake) {
      // A fresh server: the MCP server ran the setup wizard with the stack's settings.
      assert.equal(status.mcp.auth.mode, 'admin-login');
      assert.equal(status.server.name, 'E2E Jellyfin');
      assert.equal(fake.db.config.IsStartupWizardCompleted, true);
    }
  });

  await step('removes what an earlier run left behind', async () => {
    for (const name of [LIBRARY, RENAMED]) {
      if (await findLibrary(name)) await call('delete_library', { library: name, confirm: true });
    }
    if (await findUser(VIEWER)) await call('delete_user', { user: VIEWER, confirm: true });
    const keys: Json[] = (await call('list_api_keys')).data.keys;
    for (const key of keys.filter((candidate) => candidate.app === SCRIPT_KEY)) {
      await call('manage_api_key', { action: 'revoke', key: key.key, confirm: true });
    }
  });

  await step('changes a server setting and undoes it from its snapshot', async () => {
    const before = await serverSetting('ActivityLogRetentionDays');
    assert.equal(typeof before, 'number');
    const target = before === 45 ? 46 : 45;
    const preview = (await call('update_config', { patch: { ActivityLogRetentionDays: target }, dryRun: true })).data;
    assert.equal(preview.applied, false);
    assert.equal(preview.changeCount, 1);
    assert.equal(await serverSetting('ActivityLogRetentionDays'), before, 'a dry run changes nothing');
    // Lower camel case: the tool matches it to the existing PascalCase key.
    const applied = (await call('update_config', { patch: { activityLogRetentionDays: target } })).data;
    assert.equal(applied.applied, true);
    assert.ok(applied.snapshotId, 'the change was saved as a snapshot');
    assert.match(JSON.stringify(applied.warnings ?? []), /ActivityLogRetentionDays/);
    assert.equal(await serverSetting('ActivityLogRetentionDays'), target);
    await call('restore_change_snapshot', { id: applied.snapshotId });
    assert.equal(await serverSetting('ActivityLogRetentionDays'), before);
  });

  await step('sets the branding and restores it', async () => {
    const encoding = (await call('get_config', { key: 'encoding' })).data;
    assert.equal(typeof encoding, 'object', 'get_config reads named configurations');
    const css = '/* e2e */ .e2e-marker { color: rebeccapurple; }';
    const disclaimer = 'E2E test login disclaimer';
    const result = (await call('set_branding', { customCss: css, loginDisclaimer: disclaimer })).data;
    const branding = (await call('get_config', { key: 'branding' })).data;
    assert.equal(branding.CustomCss, css);
    assert.equal(branding.LoginDisclaimer, disclaimer);
    assert.ok(result.snapshotId, 'set_branding saved a snapshot');
    await call('restore_change_snapshot', { id: result.snapshotId });
    const restored = (await call('get_config', { key: 'branding' })).data;
    assert.notEqual(restored.CustomCss, css);
    assert.notEqual(restored.LoginDisclaimer, disclaimer);
  });

  await step('masks secrets inside addresses and keeps the real ones through changes', async () => {
    // A login disclaimer is plain text to Jellyfin, so this also works on a real server.
    const real = `Add-on: ${ADDON_URL}`;
    const set = (await call('set_branding', { loginDisclaimer: real })).data;
    const shown: string = (await call('get_config', { key: 'branding', select: 'LoginDisclaimer' })).data;
    assert.equal(shown, `Add-on: ${MASKED_ADDON_URL}`);
    const branding = (await call('api_get', { path: '/System/Configuration/branding' })).data;
    assert.equal(branding.LoginDisclaimer, shown);
    // Output is masked, so ask for the difference to a value: none means the server holds it.
    const holds = async (value: string): Promise<boolean> =>
      (await call('update_config', { key: 'branding', patch: { LoginDisclaimer: value }, dryRun: true })).data.changeCount === 0;
    assert.ok(await holds(real));

    // The masked value, sent back inside an edited text, stands for the real one.
    const edited = (await call('set_branding', { loginDisclaimer: `${shown} (edited)` })).data;
    assert.equal(edited.changeCount, 1);
    assert.ok(await holds(`${real} (edited)`), 'the real address was written, not its mask');
    await call('restore_change_snapshot', { id: edited.snapshotId });
    assert.ok(await holds(real), 'the restore wrote the real address back');

    // The same through the raw API, sending back everything as it was shown.
    await call('api_request', { method: 'POST', path: '/System/Configuration/branding', body: { ...branding, LoginDisclaimer: `${shown} (raw)` } });
    assert.ok(await holds(`${real} (raw)`));

    // A mask moved to another host would send the secret there.
    const moved = shown.replace('addon.example.test', 'other.example.test');
    const refused: Array<[string, Record<string, unknown>]> = [
      ['update_config', { key: 'branding', patch: { LoginDisclaimer: moved } }],
      ['set_branding', { loginDisclaimer: moved }],
      ['api_request', { method: 'POST', path: '/System/Configuration/branding', body: { LoginDisclaimer: moved } }],
      ['api_request', { method: 'POST', path: '/System/Configuration/branding', query: { source: MASKED_ADDON_URL }, body: {} }],
    ];
    for (const [tool, args] of refused) {
      assert.match((await call(tool, args, { fails: true })).text, /Nothing was written/, tool);
    }
    assert.ok(await holds(`${real} (raw)`), 'the refused changes wrote nothing');
    await call('restore_change_snapshot', { id: set.snapshotId });

    // Plugin repositories are found and kept by their address, so a masked one has to work too.
    const added = (await call('manage_plugin_repositories', { action: 'add', name: SECRET_REPOSITORY, url: ADDON_URL })).data;
    const repositories = async (): Promise<Json[]> => (await call('manage_plugin_repositories', { action: 'list' })).data.repositories;
    assert.equal((await repositories()).find((repository) => repository.name === SECRET_REPOSITORY)?.url, MASKED_ADDON_URL);
    const again = await call('manage_plugin_repositories', { action: 'add', url: MASKED_ADDON_URL }, { fails: true });
    assert.match(again.text, /already configured/);
    await call('manage_plugin_repositories', { action: 'disable', url: MASKED_ADDON_URL });
    for (const url of [MASKED_ADDON_URL, ADDON_URL]) {
      const replacement = (await repositories()).map((repository) => ({
        name: repository.name,
        url: repository.name === SECRET_REPOSITORY ? url : repository.url,
        enabled: repository.enabled,
      }));
      const preview = (await call('manage_plugin_repositories', { action: 'replace', repositories: replacement, dryRun: true })).data;
      assert.equal(preview.changeCount, 0, 'the repository still has its real address');
    }
    await call('manage_plugin_repositories', { action: 'remove', url: MASKED_ADDON_URL });
    await call('restore_change_snapshot', { id: added.snapshotId });
    assert.ok(!(await repositories()).some((repository) => repository.name === SECRET_REPOSITORY));
    const snapshots = await call('list_change_snapshots', { limit: 100 });
    assert.match(snapshots.text, /5f0e…1e77/, 'the snapshot labels name the address, masked');
  });

  await step('cuts long output short', async () => {
    const { text } = await call('get_config', { maxChars: 1000 });
    assert.match(text, /output truncated/);
  });

  await step('browses the media folders', async () => {
    const media = (await call('browse_server_paths', { path: '/media' })).data;
    assert.ok(media.entries.includes('movies/'), 'the media root has a movies folder');
    const sample = (await call('browse_server_paths', { path: SAMPLE_FOLDER, includeFiles: true })).data;
    assert.ok(
      (sample.entries as string[]).some((entry) => entry.includes('.mkv')),
      'the sample folder has the video',
    );
  });

  await step('creates a movie library and scans it', async () => {
    await call('create_library', { name: LIBRARY, collectionType: 'movies', paths: ['/media/movies'] });
    await scanLibrary(LIBRARY);
    const library = await findLibrary(LIBRARY);
    assert.ok(library?.id, 'the library has an id');
    assert.deepEqual(library.locations, ['/media/movies']);
    const movie = await findSampleMovie();
    movieId = movie.id;
    movieName = movie.name;
    assert.equal(movie.name, `${SAMPLE_TITLE} (2024)`, 'the movie is named after its folder');
    assert.equal(movie.year, 2024);
  });

  await step("edits the movie's metadata", async () => {
    const overview = 'Written by the Jellyfin MCP end-to-end test.';
    const patch = { Overview: overview, Tags: ['e2e'] };
    const preview = (await call('update_item', { id: movieId, patch, dryRun: true })).data;
    assert.equal(preview.applied, false);
    const updated = (await call('update_item', { id: movieId, patch })).data;
    assert.equal(updated.applied, true);
    const item = (await call('get_item', { id: movieId, full: true })).data;
    assert.equal(item.Overview, overview);
    assert.deepEqual(item.Tags, ['e2e']);
    assert.equal(item.Name, movieName, 'fields the patch left out are kept');
    assert.equal(item.ProductionYear, 2024);
    const tagged = (await call('search_items', { tags: ['e2e'] })).data;
    assert.ok((tagged.items as Json[]).some((candidate) => candidate.id === movieId), 'search_items filters by tag');
  });

  await step('refreshes and identifies the movie', async () => {
    await call('refresh_item', { id: movieId, mode: 'Default' });
    // Looks the movie up with the metadata providers (TMDb needs the internet); applies nothing.
    await call('identify_item', { id: movieId, name: SAMPLE_TITLE, year: 2024 }, { soft: !LOCAL });
  });

  await step('renames the library and changes its folders and options', async () => {
    await call('update_library', { library: LIBRARY, newName: RENAMED, options: { EnableRealtimeMonitor: false } });
    let library = await findLibrary(RENAMED);
    assert.ok(library?.id, 'the renamed library has an id');
    assert.equal(library.options?.EnableRealtimeMonitor, false);
    assert.equal(await findLibrary(LIBRARY), undefined, 'the old name is gone');
    await call('update_library', { library: RENAMED, addPaths: ['/media/extras'] });
    library = await findLibrary(RENAMED);
    assert.deepEqual([...library.locations].sort(), ['/media/extras', '/media/movies']);
    await call('update_library', { library: RENAMED, removePaths: ['/media/extras'] });
    library = await findLibrary(RENAMED);
    assert.deepEqual(library.locations, ['/media/movies']);
  });

  await step('deletes the library and brings it back from its snapshot', async () => {
    const preview = (await call('delete_library', { library: RENAMED })).data;
    assert.ok(preview.note, 'without confirm the tool explains what would happen');
    assert.ok(await findLibrary(RENAMED), 'without confirm nothing is deleted');
    const deleted = (await call('delete_library', { library: RENAMED, confirm: true })).data;
    assert.equal(await findLibrary(RENAMED), undefined);
    assert.ok(deleted.snapshotId, 'delete_library saved the library definition');
    await call('restore_change_snapshot', { id: deleted.snapshotId });
    const library = await findLibrary(RENAMED);
    assert.ok(library?.id, 'the library is back');
    assert.equal(library.options?.EnableRealtimeMonitor, false, 'with its options');
    await scanLibrary(RENAMED);
    movieId = (await findSampleMovie()).id;
  });

  await step('creates a user with access to one library, changes it and deletes it', async () => {
    await call('create_user', { name: VIEWER, password: randomBytes(12).toString('base64url'), libraries: [RENAMED] });
    let user = await findUser(VIEWER);
    assert.ok(user, 'the user exists');
    assert.equal(user.admin, undefined);
    assert.deepEqual(user.libraries, [RENAMED]);
    const preview = (await call('update_user', { user: VIEWER, disabled: true, policy: { MaxParentalRating: 13 }, dryRun: true })).data;
    assert.equal(preview.applied ?? false, false);
    await call('update_user', { user: VIEWER, disabled: true, policy: { MaxParentalRating: 13 } });
    user = await findUser(VIEWER);
    assert.equal(user.disabled, true);
    await call('update_user', { user: VIEWER, disabled: false });
    user = await findUser(VIEWER);
    assert.equal(user.disabled, undefined);
    const refused = await call('update_user', { user: admin, disabled: true }, { fails: true });
    assert.match(refused.text, /MCP server works as/);
    await call('delete_user', { user: VIEWER });
    assert.ok(await findUser(VIEWER), 'without confirm nothing is deleted');
    await call('delete_user', { user: VIEWER, confirm: true });
    assert.equal(await findUser(VIEWER), undefined);
  });

  await step('runs a scheduled task and changes its triggers', async () => {
    const run = (await call('run_task', { task: QUICK_TASK, wait: true, timeoutSeconds: 120 }, { timeoutMs: 150_000 })).data;
    assert.equal(run.finished, true);
    const original = await taskTriggers(QUICK_TASK);
    const changed = (
      await call('set_task_triggers', {
        task: QUICK_TASK,
        triggers: [
          { type: 'daily', time: '03:30' },
          { type: 'interval', intervalHours: 12 },
        ],
      })
    ).data;
    assert.deepEqual(await taskTriggers(QUICK_TASK), ['daily at 03:30', 'every 12h']);
    await call('restore_change_snapshot', { id: changed.snapshotId });
    assert.deepEqual(await taskTriggers(QUICK_TASK), original);
  });

  await step('reads the server log, the activity log and the sessions', async () => {
    const files = await call('read_log', { list: true });
    assert.match(files.text, /log_/);
    const tail = await call('read_log', { tail: 200 });
    assert.match(tail.text, /\[(INF|WRN|ERR)\]/);
    // Jellyfin logs the session token when the MCP server signs out after creating its key.
    const logouts = await call('read_log', { grep: 'Logging out access token', tail: 20 });
    if (fake) assert.match(logouts.text, /access token "?[0-9a-f]{4}…[0-9a-f]{4}"?/, 'read_log masks the tokens in log lines');
    const activity = (await call('activity_log', { limit: 100, sinceHours: 2 })).data;
    assert.ok(
      (activity.entries as Json[]).some((entry) => String(entry.name).includes(VIEWER)),
      'the activity log shows the user the test created',
    );
    await call('list_sessions');
  });

  if (fake) {
    await step('masks a stream address in the server log', async () => {
      const address = (key: string): string => `https://torrentio.strem.fun/resolve/torbox/${key}/${STREAM_HASH}/null/0/Movie.mkv`;
      fake.log('ERR', 'Jellyfin.Api.Helpers.TranscodingJobHelper', `ffmpeg -i "${address(ADDRESS_KEY)}" failed`);
      const found = await call('read_log', { grep: 'resolve/torbox', tail: 5 });
      assert.ok(found.text.includes(address('5f0e…1e77')), found.text);
      // Searching for the secret finds nothing, so a search cannot be used to guess it.
      assert.doesNotMatch((await call('read_log', { grep: ADDRESS_KEY.slice(0, 13), tail: 5 })).text, /ffmpeg/);
    });
  }

  await step('explains a failed request with the error Jellyfin logged', async () => {
    const { text } = await call(
      'api_request',
      { method: 'DELETE', path: '/Library/VirtualFolders/Paths', query: { name: MISSING_LIBRARY, path: '/media/movies' } },
      { fails: true },
    );
    assert.match(text, /404/);
    assert.match(text, /Jellyfin logged: .*E2E No Such Library/);
  });

  await step('searches and calls the REST API directly', async () => {
    const search = await call('api_search', { query: 'virtual folders' });
    assert.match(search.text, /GetVirtualFolders/);
    const describe = await call('api_describe', { operationId: 'AddVirtualFolder' });
    assert.match(describe.text, /collectionType/);
    assert.equal((await call('api_get', { path: '/System/Info/Public', select: 'Version' })).data, version);
    const names = (await call('api_request', { method: 'GET', path: '/Library/VirtualFolders', select: '*.Name' })).data;
    assert.ok(JSON.stringify(names).includes(RENAMED), 'api_request returns the library list');
  });

  await step('creates and revokes an API key', async () => {
    const created = (await call('manage_api_key', { action: 'create', appName: SCRIPT_KEY })).data;
    scriptKey = created.apiKey;
    assert.match(scriptKey, /^[0-9a-f]{32}$/);
    const listed = await call('list_api_keys');
    assert.ok((listed.data.keys as Json[]).some((key) => key.app === SCRIPT_KEY), 'list_api_keys shows the new key');
    assert.ok(!listed.text.includes(scriptKey), 'list_api_keys masks the keys');
    const preview = (await call('manage_api_key', { action: 'revoke', appName: SCRIPT_KEY })).data;
    assert.ok(preview.wouldRevoke, 'without confirm nothing is revoked');
    await call('manage_api_key', { action: 'revoke', appName: SCRIPT_KEY, confirm: true });
    const after = (await call('list_api_keys')).data.keys as Json[];
    assert.ok(!after.some((key) => key.app === SCRIPT_KEY), 'the key is gone');
    const refused = await call('manage_api_key', { action: 'revoke', appName: MCP_KEY_NAME, confirm: true }, { fails: true });
    assert.match(refused.text, /key the MCP server uses/);
  });

  await step('reads plugin settings and previews a change', async () => {
    const plugins = (await call('list_plugins')).data.plugins as Json[];
    assert.ok(plugins.some((plugin) => plugin.name === 'TMDb'), 'the bundled TMDb plugin is listed');
    const config = (await call('get_plugin_config', { plugin: 'TMDb' })).data.configuration;
    const flag = Object.keys(config).find((key) => typeof config[key] === 'boolean');
    assert.ok(flag, 'the TMDb settings have a switch');
    const preview = (await call('update_plugin_config', { plugin: 'TMDb', patch: { [flag]: !config[flag] }, dryRun: true })).data;
    assert.equal(preview.applied, false);
    assert.equal(preview.changeCount, 1);
    const repositories = await call('manage_plugin_repositories', { action: 'list' });
    assert.match(repositories.text, /https:\/\//);
    // The catalog comes from the plugin repositories on the internet.
    const catalog = await call('search_plugin_catalog', { query: 'Playback Reporting' }, { soft: !LOCAL });
    if (fake) assert.match(catalog.text, /Playback Reporting/);
  });

  if (fake) {
    await step('installs a plugin, configures, disables and removes it', async () => {
      // The newest version needs a newer Jellyfin, so the tool picks the one before it.
      await call('install_plugin', { name: TEST_PLUGIN, restart: true }, { timeoutMs: 200_000 });
      const installed = ((await call('list_plugins')).data.plugins as Json[]).find((plugin) => plugin.name === TEST_PLUGIN);
      assert.equal(installed?.version, '1.1.0.0');
      assert.equal(installed?.status, 'Active');
      assert.equal((await call('get_plugin_config', { plugin: TEST_PLUGIN, select: 'Greeting' })).data.configuration, 'hello');
      const updated = (await call('update_plugin_config', { plugin: TEST_PLUGIN, patch: { greeting: 'hi from e2e' } })).data;
      assert.equal((await call('get_plugin_config', { plugin: TEST_PLUGIN, select: 'Greeting' })).data.configuration, 'hi from e2e');
      await call('restore_change_snapshot', { id: updated.snapshotId });
      assert.equal((await call('get_plugin_config', { plugin: TEST_PLUGIN, select: 'Greeting' })).data.configuration, 'hello');

      // A setting with a secret inside its address. Only the fake can show what is stored.
      const stored = (): unknown[] => {
        const configuration = fake.db.plugins.find((candidate) => candidate.Name === TEST_PLUGIN)?.Configuration;
        return [configuration?.Url, configuration?.Greeting];
      };
      await call('update_plugin_config', { plugin: TEST_PLUGIN, patch: { Url: ADDON_URL } });
      const shown = (await call('get_plugin_config', { plugin: TEST_PLUGIN })).data.configuration;
      assert.equal(shown.Url, MASKED_ADDON_URL);
      const configurationPath = `/Plugins/${installed.id}/Configuration`;
      assert.equal((await call('api_get', { path: configurationPath, select: 'Url' })).data, MASKED_ADDON_URL);
      const change = { plugin: TEST_PLUGIN, patch: { ...shown, Greeting: 'with an address' } };
      const preview = (await call('update_plugin_config', { ...change, dryRun: true })).data;
      assert.deepEqual((preview.changes as Json[]).map((entry) => entry.path), ['Greeting']);
      const applied = (await call('update_plugin_config', change)).data;
      assert.deepEqual(stored(), [ADDON_URL, 'with an address']);
      await call('api_request', { method: 'POST', path: configurationPath, body: { ...shown, Greeting: 'through the raw API' } });
      assert.deepEqual(stored(), [ADDON_URL, 'through the raw API']);
      await call('update_plugin_config', { plugin: TEST_PLUGIN, patch: { Url: 'https://plain.example.test/' } });
      await call('restore_change_snapshot', { id: applied.snapshotId });
      assert.deepEqual(stored(), [ADDON_URL, 'hello']);
      await call('manage_plugin', { plugin: TEST_PLUGIN, action: 'disable', confirm: true, restart: true }, { timeoutMs: 200_000 });
      let plugin = ((await call('list_plugins')).data.plugins as Json[]).find((candidate) => candidate.name === TEST_PLUGIN);
      assert.equal(plugin?.status, 'Disabled');
      await call('manage_plugin', { plugin: TEST_PLUGIN, action: 'enable', restart: true }, { timeoutMs: 200_000 });
      plugin = ((await call('list_plugins')).data.plugins as Json[]).find((candidate) => candidate.name === TEST_PLUGIN);
      assert.equal(plugin?.status, 'Active');
      await call('manage_plugin', { plugin: TEST_PLUGIN, action: 'uninstall', confirm: true, restart: true }, { timeoutMs: 200_000 });
      const remaining = (await call('list_plugins')).data.plugins as Json[];
      assert.ok(!remaining.some((candidate) => candidate.name === TEST_PLUGIN), 'the plugin is gone');
    });
  }

  await step('backs up the server and restores the backup', async () => {
    const backup = (await call('create_server_backup', { metadata: false, subtitles: false }, { timeoutMs: 300_000 })).data;
    const archive: string = backup.created?.file;
    assert.ok(archive, 'create_server_backup names the archive');
    const listed = (await call('list_server_backups')).data.backups as Json[];
    assert.ok(listed.some((candidate) => candidate.file === archive), 'list_server_backups shows the new backup');
    // A change after the backup, which the restore has to undo.
    const before = (await serverSetting('ActivityLogRetentionDays')) as number;
    await call('update_config', { patch: { ActivityLogRetentionDays: before + 7 } });
    const preview = (await call('restore_server_backup', { archive })).data;
    assert.equal(preview.wouldRestore?.file, archive, 'without confirm the tool shows what it would restore');
    await call('restore_server_backup', { archive, confirm: true, wait: true }, { timeoutMs: 400_000 });
    await waitUntilConnected(300_000);
    assert.equal(await serverSetting('ActivityLogRetentionDays'), before, 'the restore undid the later change');
  });

  await step('restarts Jellyfin and reconnects', async () => {
    await call('restart_server', { wait: true, timeoutSeconds: 240 }, { timeoutMs: 300_000 });
    const status = await waitUntilConnected(120_000);
    assert.equal(status.server.version, version);
  });

  if (fake && stack.mcp) {
    const mcp = stack.mcp;
    const logins = (): number => fake.requests.filter((request) => request.method === 'POST' && request.path === '/Users/AuthenticateByName').length;

    await step('reuses the saved API key after the MCP server restarts', async () => {
      const before = logins();
      await client?.close();
      await mcp.stop();
      await mcp.start();
      client = await connect(stack);
      const status = await waitUntilConnected(30_000);
      assert.equal(status.mcp.auth.mode, 'saved-api-key');
      assert.equal(logins(), before, 'no new login');
    });

    await step('signs in again, once, when its API key is revoked', async () => {
      const before = logins();
      assert.equal(fake.revokeApiKeys(MCP_KEY_NAME), 1);
      const users = (await call('list_users')).data as Json[];
      assert.ok(users.some((user) => user.name === admin), 'the call after the revocation works');
      await call('list_libraries');
      assert.equal(logins(), before + 1, 'exactly one new login');
      const status = await serverStatus();
      assert.equal(status.mcp.auth.mode, 'admin-login');
    });
  }

  await step('cleans up', async () => {
    await call('delete_library', { library: RENAMED, confirm: true });
    assert.equal(await findLibrary(RENAMED), undefined);
  });

  await step('no tool output shows a token or a secret from an address', async () => {
    for (const output of outputs) {
      for (const secret of [ADDRESS_KEY, ADDRESS_BLOB]) {
        assert.ok(!output.text.includes(secret), `${output.tool} output shows a secret: ${shorten(output.text, 500)}`);
      }
    }
    // Against the fake, also look for every token it handed out, in any form.
    const knownTokens = fake ? [...fake.issuedTokens] : [];
    if (fake) {
      assert.ok(knownTokens.includes(scriptKey), 'the token list has the API key the test created');
      // Two admin sign-ins (at the start and after the revocation), each with a session and an API key.
      assert.ok(knownTokens.length >= 5, `the token list has the MCP keys and session tokens too (${knownTokens.length} tokens)`);
    }
    for (const output of outputs) {
      assert.doesNotMatch(output.text, UNMASKED_TOKEN, `${output.tool} output shows a token: ${shorten(output.text, 500)}`);
    }
    for (const token of knownTokens) {
      const leaks = outputs.filter((output) => output.text.includes(token) && !(output.tool === 'manage_api_key' && token === scriptKey));
      assert.deepEqual(
        leaks.map((output) => output.tool),
        [],
        `token ${token.slice(0, 4)}… appears in tool output`,
      );
    }
  });

  if (fake) {
    await step('the fake Jellyfin saw nothing the real one would do differently', async () => {
      assert.deepEqual([...fake.problems], []);
      const failures = fake.requests.filter((request) => request.status >= 400);
      const describe = (request: RequestRecord): string => `${request.method} ${request.path}${request.query} -> ${request.status} (${request.auth})`;
      if (VERBOSE) console.log(`    failed requests the scenario expects:\n      ${failures.filter(expectedFailure).map(describe).join('\n      ')}`);
      assert.deepEqual(failures.filter((request) => !expectedFailure(request)).map(describe), []);
    });
  }
}

/** Requests the scenario makes fail on purpose, and the answers of a starting or restarting server. */
function expectedFailure(request: RequestRecord): boolean {
  if (request.status === 503) return true;
  if (request.status === 401 && request.auth === 'invalid') return true;
  return request.method === 'DELETE' && request.path === '/Library/VirtualFolders/Paths' && request.query.includes(encodeURIComponent(MISSING_LIBRARY).replace(/%20/g, '+'));
}

// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(LOCAL ? 'End-to-end test against the fake Jellyfin' : `End-to-end test against ${MCP_URL}`);
  const stack = LOCAL ? await startLocalStack() : realStack(MCP_URL);
  const fake = stack.fake;
  const started = Date.now();
  try {
    await scenario(stack);
    if (failedSteps.length > 0) throw new Error(`These steps failed:\n- ${failedSteps.join('\n- ')}`);
    console.log(`\nAll steps passed in ${Math.round((Date.now() - started) / 1000)} s.`);
  } catch (error) {
    console.error(`\n${messageOf(error)}`);
    if (stack.mcp) console.error(`\nLast MCP server log lines:\n${stack.mcp.output.slice(-60).join('\n')}`);
    if (fake?.problems.size) console.error(`\nFake Jellyfin problems:\n- ${[...fake.problems].join('\n- ')}`);
    process.exitCode = 1;
  } finally {
    await client?.close().catch(() => undefined);
    await stack.close().catch((error: unknown) => console.error(`Cleanup failed: ${messageOf(error)}`));
  }
}

await main();
