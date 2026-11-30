// The tool registry as MCP clients see it: names, annotations, schemas and the texts that
// tell the model which tool to use.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool as ListedTool } from '@modelcontextprotocol/sdk/types.js';
import type * as z from 'zod';
import type { JellyfinContext } from '../../src/context.ts';
import { designThemePrompt, HEALTH_CHECK_PROMPT, setupLibrariesPrompt } from '../../src/prompts.ts';
import { ALL_TOOLS, createMcpServer, INSTRUCTIONS } from '../../src/server.ts';

const PROMPT_NAMES = ['design_theme', 'health_check', 'setup_libraries'];
const CONFIRM_TOOLS = ['delete_library', 'delete_user', 'manage_api_key', 'manage_plugin', 'restore_server_backup'];
const DRY_RUN_TOOLS = [
  'manage_plugin_repositories',
  'restore_change_snapshot',
  'set_branding',
  'set_task_triggers',
  'update_config',
  'update_item',
  'update_library',
  'update_plugin_config',
  'update_user',
];

const toolNames = new Set(ALL_TOOLS.map((tool) => tool.name));
const namesWith = (input: string): string[] =>
  ALL_TOOLS.filter((tool) => input in tool.input)
    .map((tool) => tool.name)
    .sort();

/** snake_case words in a text that are neither tools nor prompts. */
function unknownNames(text: string): string[] {
  return [...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)]
    .map((match) => match[0])
    .filter((word) => !toolNames.has(word) && !PROMPT_NAMES.includes(word));
}

/** Every "description" string in a JSON schema. */
function descriptions(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(descriptions);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => (key === 'description' && typeof item === 'string' ? [item] : descriptions(item)));
}

describe('tool definitions', () => {
  test('44 tools with unique snake_case names, titles and descriptions', () => {
    assert.equal(ALL_TOOLS.length, 44);
    assert.equal(toolNames.size, ALL_TOOLS.length, 'tool names are unique');
    for (const tool of ALL_TOOLS) {
      assert.match(tool.name, /^[a-z]+(?:_[a-z]+)*$/, tool.name);
      assert.ok(tool.title.trim().length > 0, `${tool.name} has a title`);
      assert.ok(tool.description.trim().length > 20, `${tool.name} has a description`);
    }
  });

  test('read-only tools are idempotent and never destructive', () => {
    for (const tool of ALL_TOOLS.filter((tool) => tool.readOnly)) {
      assert.equal(tool.destructive, false, tool.name);
      assert.equal(tool.idempotent, true, tool.name);
    }
  });

  test('tools that delete or replace things are destructive and need confirm', () => {
    const destructive = ALL_TOOLS.filter((tool) => tool.destructive)
      .map((tool) => tool.name)
      .sort();
    // api_request can call any endpoint, so it is marked destructive but cannot ask for confirmation.
    assert.deepEqual(destructive, [...CONFIRM_TOOLS, 'api_request'].sort());
    assert.deepEqual(namesWith('confirm'), CONFIRM_TOOLS);
    for (const name of CONFIRM_TOOLS) {
      const confirm = ALL_TOOLS.find((tool) => tool.name === name)?.input.confirm as z.ZodType | undefined;
      assert.equal(confirm?.parse(undefined), false, `${name} does nothing unless confirm is true`);
    }
  });

  test('configuration changes can be previewed', () => {
    assert.deepEqual(namesWith('dryRun'), DRY_RUN_TOOLS);
    for (const name of DRY_RUN_TOOLS) {
      const tool = ALL_TOOLS.find((candidate) => candidate.name === name);
      assert.equal(tool?.readOnly, false, name);
      assert.equal((tool?.input.dryRun as z.ZodType | undefined)?.parse(undefined), false, `${name} writes unless dryRun is true`);
    }
  });

  test('instructions, prompts and descriptions only name tools that exist', () => {
    const texts: Array<[string, string]> = [
      ['instructions', INSTRUCTIONS],
      ['setup_libraries', setupLibrariesPrompt(undefined)],
      ['design_theme', designThemePrompt('dark')],
      ['health_check', HEALTH_CHECK_PROMPT],
      ...ALL_TOOLS.map((tool): [string, string] => [tool.name, tool.description]),
    ];
    for (const [where, text] of texts) assert.deepEqual(unknownNames(text), [], where);
  });
});

test('prompts fill in their arguments', () => {
  assert.match(setupLibrariesPrompt(undefined), /^Set up the Jellyfin libraries for the media under \/media\.\n/);
  assert.match(setupLibrariesPrompt('   '), /under \/media\.\n/);
  const custom = setupLibrariesPrompt(' /data ');
  assert.match(custom, /^Set up the Jellyfin libraries for the media under \/data\.\n/);
  assert.match(custom, /browse_server_paths on \/data and its subfolders/);
  assert.match(designThemePrompt(undefined), /^Design a custom look for the Jellyfin web client\.\n/);
  assert.match(designThemePrompt('  '), /^Design a custom look for the Jellyfin web client\.\n/);
  assert.match(designThemePrompt(' dark blue, rounded cards '), /^Design a custom look for the Jellyfin web client: dark blue, rounded cards\.\n/);
});

describe('as an MCP client sees it', () => {
  // Listing tools and prompts never touches Jellyfin, so a stub context is enough.
  const ctx = { config: { version: '0.0.0-test', maxOutputChars: 40_000 } } as unknown as JellyfinContext;
  const client = new Client({ name: 'unit-test', version: '1.0.0' });
  let tools: ListedTool[] = [];

  before(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer(ctx).connect(serverTransport);
    await client.connect(clientTransport);
    tools = (await client.listTools()).tools;
  });
  after(async () => {
    await client.close();
  });

  test('the server introduces itself with the instructions', () => {
    assert.equal(client.getServerVersion()?.name, 'jellyfin-mcp');
    assert.equal(client.getServerVersion()?.version, '0.0.0-test');
    assert.equal(client.getInstructions(), INSTRUCTIONS);
  });

  test('every tool is listed with its annotations', () => {
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...toolNames].sort());
    for (const tool of tools) {
      const defined = ALL_TOOLS.find((candidate) => candidate.name === tool.name);
      assert.deepEqual(
        tool.annotations,
        {
          title: defined?.title,
          readOnlyHint: defined?.readOnly,
          destructiveHint: defined?.destructive,
          idempotentHint: defined?.idempotent,
          openWorldHint: false,
        },
        tool.name,
      );
      assert.equal(tool.inputSchema.type, 'object', tool.name);
    }
  });

  test('parameter descriptions only name tools that exist', () => {
    for (const tool of tools) {
      const properties = Object.keys(tool.inputSchema.properties ?? {});
      assert.deepEqual(properties.sort(), Object.keys(ALL_TOOLS.find((candidate) => candidate.name === tool.name)?.input ?? {}).sort(), tool.name);
      for (const text of descriptions(tool.inputSchema)) assert.deepEqual(unknownNames(text), [], `${tool.name}: ${text}`);
    }
  });

  test('prompts are listed and filled in', async () => {
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((prompt) => prompt.name).sort(), PROMPT_NAMES);
    const result = await client.getPrompt({ name: 'setup_libraries', arguments: { mediaRoot: '/data' } });
    const content = result.messages[0]?.content;
    assert.equal(content?.type, 'text');
    assert.equal(content?.type === 'text' ? content.text : '', setupLibrariesPrompt('/data'));
    const health = await client.getPrompt({ name: 'health_check' });
    assert.equal(health.messages[0]?.content.type === 'text' ? health.messages[0].content.text : '', HEALTH_CHECK_PROMPT);
  });
});
