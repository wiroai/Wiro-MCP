import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createMcpServer, parseToolsets, registerTools, TOOLSETS } from '../dist/server.js';

// WIRO_TOOLSETS fails closed. A name that is not a tool group, even next to valid ones, stops the
// server before any tool loads: skipping it could load groups the list meant to leave out, as
// WIRO_TOOLSETS=model once loaded every group, the controls tools included. Unset or empty still
// loads every group, because some clients pass an optional setting they were not given as "".

const BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const VALID = 'Valid tool groups: models, workflows, agents, controls.';
const CONTROLS_TOOLS = ['check_model_access', 'get_controls', 'manage_data_retention', 'manage_data_storage', 'manage_model_access', 'manage_pii_protection', 'manage_spend_limit'];
const ALWAYS = ['get_account', 'get_playbook', 'search_docs'];

const fakeClient = () => ({
  authType: 'apikey-only',
  post: async path => { throw new Error(`Unexpected call to ${path}`); },
  postForm: async path => { throw new Error(`Unexpected call to ${path}`); },
  isOwnApiKey: () => false,
});

async function toolNames(server) {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return (await client.listTools()).tools.map(tool => tool.name).sort();
  } finally {
    await client.close();
    await server.close();
  }
}

// Starts the command with only these variables and returns how it ended. stdin is closed at once,
// so a server that does start ends as soon as it reads the end of its input.
function runCommand(env) {
  return spawnSync(process.execPath, [BIN], {
    env: { PATH: process.env.PATH, WIRO_API_KEY: 'test-key', WIRO_API_BASE_URL: 'http://127.0.0.1:9/v1', ...env },
    input: '',
    encoding: 'utf8',
    timeout: 20_000,
  });
}

test('parseToolsets: unset or blank leaves the choice to the default, every group', () => {
  assert.equal(parseToolsets(undefined), undefined);
  assert.equal(parseToolsets(''), undefined);
  assert.equal(parseToolsets('   '), undefined);
});

test('parseToolsets: names are trimmed and case-insensitive, and come back in TOOLSETS order', () => {
  assert.deepEqual(parseToolsets('models'), ['models']);
  assert.deepEqual(parseToolsets(' Models , WORKFLOWS '), ['models', 'workflows']);
  assert.deepEqual(parseToolsets('controls,models'), ['models', 'controls']);
  assert.deepEqual(parseToolsets('agents,agents'), ['agents']);
  assert.deepEqual(parseToolsets('models,'), ['models']);
  assert.deepEqual(parseToolsets(TOOLSETS.join(',')), [...TOOLSETS]);
});

test('parseToolsets: an unknown name throws, even next to valid ones, and the error names it and the valid groups', () => {
  assert.throws(() => parseToolsets('model'), { message: `WIRO_TOOLSETS has an unknown tool group: "model". ${VALID}` });
  assert.throws(() => parseToolsets('readonly'), { message: `WIRO_TOOLSETS has an unknown tool group: "readonly". ${VALID}` });
  assert.throws(() => parseToolsets('all'), { message: `WIRO_TOOLSETS has an unknown tool group: "all". ${VALID}` });
  assert.throws(() => parseToolsets('models,readonly'), { message: `WIRO_TOOLSETS has an unknown tool group: "readonly". ${VALID}` });
  assert.throws(() => parseToolsets('models, Readonly ,model,model'), {
    message: `WIRO_TOOLSETS has unknown tool groups: "Readonly", "model". ${VALID}`,
  });
});

test('parseToolsets: null counts as unset, and a value that is not text throws', () => {
  assert.equal(parseToolsets(null), undefined);
  assert.throws(() => parseToolsets(5), { message: `WIRO_TOOLSETS must be text, such as "models,workflows"; got (number). ${VALID}` });
});

test('parseToolsets: tabs and no-break spaces around a name are trimmed like spaces', () => {
  assert.deepEqual(parseToolsets('\tmodels\u00a0,\ncontrols'), ['models', 'controls']);
});

test('parseToolsets: an invisible character in a name is spelled out, so the name does not read as a valid one', () => {
  assert.throws(() => parseToolsets('models\u200b'), { message: `WIRO_TOOLSETS has an unknown tool group: "models\\u200b". ${VALID}` });
  assert.throws(() => parseToolsets('mod\u00a0els,\u202emodels'), {
    message: `WIRO_TOOLSETS has unknown tool groups: "mod\\u00a0els", "\\u202emodels". ${VALID}`,
  });
  assert.throws(() => parseToolsets('models\ufe0f'), { message: `WIRO_TOOLSETS has an unknown tool group: "models\\ufe0f". ${VALID}` });
  assert.throws(() => parseToolsets('models\u{e0001}'), { message: `WIRO_TOOLSETS has an unknown tool group: "models\\u{e0001}". ${VALID}` });
  assert.throws(() => parseToolsets('mödels'), { message: `WIRO_TOOLSETS has an unknown tool group: "mödels". ${VALID}` });
});

test('parseToolsets: the invisible-character pattern is built on first use, and without ICU the refusal spells every non-ASCII character', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/no-icu.mjs', import.meta.url))], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `WIRO_TOOLSETS has an unknown tool group: "m\\u00f6dels\\u200b". ${VALID}`);
});

test('parseToolsets: a long list or a long name gives a short message', () => {
  const junk = Array.from({ length: 1300 }, (_, i) => `junk${i}`).join(',');
  const listed = Array.from({ length: 10 }, (_, i) => `"junk${i}"`).join(', ');
  assert.throws(() => parseToolsets(junk), { message: `WIRO_TOOLSETS has unknown tool groups: ${listed} and 1290 more. ${VALID}` });
  assert.throws(() => parseToolsets('y'.repeat(100)), {
    message: `WIRO_TOOLSETS has an unknown tool group: "${'y'.repeat(40)}" (first 40 of 100 characters). ${VALID}`,
  });
  assert.throws(() => parseToolsets(`,,,${' '.repeat(100)},`), {
    message: `WIRO_TOOLSETS names no tool group: ",,,${' '.repeat(37)}" (first 40 of 104 characters). ${VALID}`,
  });
});

test('parseToolsets: a value that names no group throws', () => {
  assert.throws(() => parseToolsets(','), { message: `WIRO_TOOLSETS names no tool group: ",". ${VALID}` });
  assert.throws(() => parseToolsets(' , , '), { message: `WIRO_TOOLSETS names no tool group: " , , ". ${VALID}` });
});

test('createMcpServer and registerTools refuse a toolsets name that is not in TOOLSETS', () => {
  const message = `options.toolsets has an unknown tool group: "readonly". ${VALID}`;
  assert.throws(() => createMcpServer(fakeClient(), { toolsets: ['models', 'readonly'] }), { message });
  const server = new McpServer({ name: 'my-server', version: '1.0.0' });
  assert.throws(() => registerTools(server, fakeClient(), { toolsets: ['readonly'] }), { message });
  assert.throws(() => registerTools(server, fakeClient(), { toolsets: ['Models', 'model'] }), {
    message: `options.toolsets has unknown tool groups: "Models", "model". ${VALID}`,
  });
});

// The tool and prompt names one server lists.
async function listed(server) {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return {
      tools: (await client.listTools()).tools.map(tool => tool.name).sort(),
      prompts: (await client.listPrompts()).prompts.map(prompt => prompt.name).sort(),
    };
  } finally {
    await client.close();
    await server.close();
  }
}

test('createMcpServer takes any list of known names, a Set included, and refuses what is not a list', async () => {
  assert.deepEqual(await toolNames(createMcpServer(fakeClient(), { toolsets: new Set(['models']) })),
    await toolNames(createMcpServer(fakeClient(), { toolsets: ['models'] })));
  assert.throws(() => createMcpServer(fakeClient(), { toolsets: ['controls', 'admin'].values() }), {
    message: `options.toolsets has an unknown tool group: "admin". ${VALID}`,
  });
  assert.throws(() => createMcpServer(fakeClient(), { toolsets: 'models' }), {
    message: `options.toolsets must be a list of tool group names, such as ["models", "workflows"]; got "models". ${VALID}`,
  });
  assert.throws(() => createMcpServer(fakeClient(), { toolsets: true }), {
    message: `options.toolsets must be a list of tool group names, such as ["models", "workflows"]; got (boolean). ${VALID}`,
  });
  assert.throws(() => createMcpServer(fakeClient(), { toolsets: [1, null, 'models', 1] }), {
    message: `options.toolsets has unknown tool groups: (number), (null). ${VALID}`,
  });
});

test('createMcpServer reads toolsets once, so the tools and the prompts load from the list it checked', async () => {
  let reads = 0;
  const options = { get toolsets() { reads += 1; return reads === 1 ? ['agents'] : ['models', 'admin']; } };
  const { tools, prompts } = await listed(createMcpServer(fakeClient(), options));
  assert.equal(reads, 1);
  assert.ok(tools.includes('deploy_agent') && !tools.includes('run_model'), tools.join(', '));
  assert.deepEqual(prompts, ['create_with_studio', 'deploy_agent', 'talk_to_my_agent']);
});

test('toolsets null loads every group, its prompts included', async () => {
  const { tools, prompts } = await listed(createMcpServer(fakeClient(), { toolsets: null }));
  for (const name of [...ALWAYS, ...CONTROLS_TOOLS, 'run_model', 'run_workflow', 'deploy_agent']) assert.ok(tools.includes(name), name);
  assert.deepEqual(prompts, ['build_workflow', 'create_with_studio', 'deploy_agent', 'talk_to_my_agent']);
});

test('registerTools refuses an unknown name before it touches the server', () => {
  const untouchable = new Proxy({}, { get(_, property) { throw new Error(`the server was touched: ${String(property)}`); } });
  assert.throws(() => registerTools(untouchable, fakeClient(), { toolsets: ['readonly'] }), {
    message: `options.toolsets has an unknown tool group: "readonly". ${VALID}`,
  });
});

test('createMcpServer without toolsets still loads every group, the controls tools included', async () => {
  const names = await toolNames(createMcpServer(fakeClient()));
  for (const name of [...ALWAYS, ...CONTROLS_TOOLS, 'run_model', 'run_workflow', 'deploy_agent']) {
    assert.ok(names.includes(name), name);
  }
  assert.deepEqual(await toolNames(createMcpServer(fakeClient(), { toolsets: [] })), ALWAYS);
});

test('the command refuses to start when WIRO_TOOLSETS has an unknown name, and says why on stderr', () => {
  for (const [value, unknown] of [
    ['model', 'an unknown tool group: "model"'],
    ['readonly', 'an unknown tool group: "readonly"'],
    ['models,readonly', 'an unknown tool group: "readonly"'],
    ['agents,Controls,admin,model', 'unknown tool groups: "admin", "model"'],
  ]) {
    const result = runCommand({ WIRO_TOOLSETS: value });
    assert.equal(result.status, 1, `${value}: ${result.stderr}`);
    assert.equal(result.stdout, '', value);
    assert.equal(
      result.stderr,
      `Error: WIRO_TOOLSETS has ${unknown}. ${VALID}\n\n`
        + 'The server did not start. Fix WIRO_TOOLSETS in your MCP server config, or leave it out to load every group.\n',
      value,
    );
  }
  const none = runCommand({ WIRO_TOOLSETS: ',' });
  assert.equal(none.status, 1, none.stderr);
  assert.equal(none.stdout, '');
  assert.equal(
    none.stderr,
    `Error: WIRO_TOOLSETS names no tool group: ",". ${VALID}\n\n`
      + 'The server did not start. Fix WIRO_TOOLSETS in your MCP server config, or leave it out to load every group.\n',
  );
});

test('the command refuses a pasted junk value with a short message that arrives whole', () => {
  // A 10,000-character value once gave a 10 KB message, and a pipe with an 8 KB buffer cut it before the
  // last line. The message now shows at most 10 names, each cut to 40 characters.
  const junk = Array.from({ length: 1300 }, (_, i) => `junk${i}`).join(',');
  const listed = Array.from({ length: 10 }, (_, i) => `"junk${i}"`).join(', ');
  const many = runCommand({ WIRO_TOOLSETS: junk });
  assert.equal(many.status, 1);
  assert.equal(
    many.stderr,
    `Error: WIRO_TOOLSETS has unknown tool groups: ${listed} and 1290 more. ${VALID}\n\n`
      + 'The server did not start. Fix WIRO_TOOLSETS in your MCP server config, or leave it out to load every group.\n',
  );
  const long = runCommand({ WIRO_TOOLSETS: 'x'.repeat(10_000) });
  assert.equal(long.status, 1);
  assert.equal(
    long.stderr,
    `Error: WIRO_TOOLSETS has an unknown tool group: "${'x'.repeat(40)}" (first 40 of 10000 characters). ${VALID}\n\n`
      + 'The server did not start. Fix WIRO_TOOLSETS in your MCP server config, or leave it out to load every group.\n',
  );
  for (const result of [many, long]) assert.ok(Buffer.byteLength(result.stderr) < 1024, String(Buffer.byteLength(result.stderr)));
});

test('the command checks WIRO_TOOLSETS before it asks for an API key, and still asks for one', () => {
  const result = runCommand({ WIRO_API_KEY: '', WIRO_TOOLSETS: 'model' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Error: WIRO_TOOLSETS has an unknown tool group: "model"\./);
  const noKey = runCommand({ WIRO_API_KEY: '', WIRO_TOOLSETS: 'models' });
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /^Error: WIRO_API_KEY environment variable is required\.\n/);
});

async function commandToolNames(toolsets) {
  const env = { PATH: process.env.PATH, WIRO_API_KEY: 'test-key', WIRO_API_BASE_URL: 'http://127.0.0.1:9/v1' };
  if (toolsets !== undefined) env.WIRO_TOOLSETS = toolsets;
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN], env, stderr: 'pipe' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(transport);
  try {
    return (await client.listTools()).tools.map(tool => tool.name).sort();
  } finally {
    await client.close();
  }
}

test('the command loads every group when WIRO_TOOLSETS is unset or empty, and only the named ones otherwise', async () => {
  const all = await commandToolNames(undefined);
  for (const name of CONTROLS_TOOLS) assert.ok(all.includes(name), name);
  assert.deepEqual(await commandToolNames(''), all);
  assert.deepEqual(await commandToolNames('  '), all);
  const controls = await commandToolNames(' Controls ');
  assert.deepEqual(controls, [...ALWAYS, ...CONTROLS_TOOLS].sort());
  const models = await commandToolNames('models');
  for (const name of CONTROLS_TOOLS) assert.equal(models.includes(name), false, name);
  assert.ok(models.includes('run_model'));
});
