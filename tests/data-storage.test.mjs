import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WiroApiError } from '../dist/client.js';
import { PLAYBOOKS } from '../dist/playbooks.js';
import { createMcpServer, SERVER_INSTRUCTIONS } from '../dist/server.js';

// Data Storage rules of the workspace: get_controls and manage_data_storage show them with the storages people connected,
// and manage_data_storage sets or removes one after a change summary. A storage itself is a person's business on wiro.ai:
// no tool connects one or takes its key. At the end: a file that is stored in Istanbul has a link on another host.

const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const linesOf = result => textOf(result).split('\n');

const TEAM = '0d9aade4-d31b-4b97-88f3-a90482f080ea';
const JANE = '4b7d6c1e-2f3a-4c5d-9e8f-0a1b2c3d4e01';
const AGENT = '35c1ed58-0a1b-4c2d-8e3f-405162738495';
const FAILING_SINCE = 1798624800; // 2026-12-30T10:00:00Z

const ADMIN = { type: 'team', teamguid: TEAM, canmanage: true };
const MEMBER = { type: 'team', teamguid: TEAM, canmanage: false };
const CALLER = { surface: 'mcp', projectid: '48211' };
const PAGE = `https://wiro.ai/panel/controls/data-storage?workspace=${TEAM}`;

const BUCKET = {
  guid: '5b1c2d3e-0000-4000-8000-000000000001', kind: 's3', name: 'Company archive',
  settings: { bucket: 'acme-files', region: 'eu-central-1', endpoint: null, accesskeyid: 'AKIA…MPLE', folder: 'wiro' },
  state: 'ok', failingsince: null, lasterror: null, lastcopyat: 1798624000, copiedfiles: 812, copiedbytes: 99, waiting: 0, failed: 0, failederror: null, rules: 1,
  createdat: 100, updatedat: 100,
};
const SERVER = {
  guid: '5b1c2d3e-0000-4000-8000-000000000002', kind: 'sftp', name: 'Old box',
  settings: { host: 'files.acme.test', port: 22, username: 'wiro-user', hostkey: 'SHA256:abc', folder: '', login: 'password' },
  state: 'failing', failingsince: FAILING_SINCE, lasterror: 'The server refused the connection.', lastcopyat: null, copiedfiles: 0, copiedbytes: 0,
  waiting: 1234, failed: 1, failederror: 'The storage didn\'t accept the file.', rules: 0, createdat: 100, updatedat: 100,
};
const NEVER_SHOWN = /acme-files|AKIA|files\.acme\.test|wiro-user|SHA256/;

const row = fields => ({
  guid: 's-1', scope: 'account', target: '', location: 'istanbul', storageguid: null, copies: 'all', createdat: 100, updatedat: 100,
  updatedby: null, targetlabel: null, ...fields,
});
const list = (rules, { storages = [BUCKET, SERVER], workspace = ADMIN, caller = CALLER } = {}) => ({
  result: true, errors: [], rules, storages, choices: { locations: ['paris', 'istanbul'], copies: ['outputs', 'all'], maxstorages: 10 },
  canconnect: false, workspace, ...(caller ? { caller } : {}),
});
const ACCOUNT = row({ guid: 's-acc' });
const KEY = row({ guid: 's-key', scope: 'project', target: '48211', targetlabel: 'Production', location: 'paris', storageguid: BUCKET.guid, copies: 'outputs' });
const PROJECTS = { result: true, errors: [], project: [{ id: '7', name: 'Staging', teamguid: TEAM }, { id: '48211', name: 'Production', teamguid: TEAM }] };
const MEMBERS = {
  result: true,
  errors: [],
  member: [{ useruuid: JANE, role: 'member', status: 'active', user: { firstname: 'Jane', lastname: 'Doe', email: 'jane@acme.test' } }],
};

const refusal = (status, message) => () => { throw new WiroApiError(status, JSON.stringify({ result: false, errors: [{ code: 0, message }] })); };
const NOT_FOUND_ROUTE = refusal(404, 'Parsing url error.');
const refusedWith = message => ({ result: false, errors: [{ code: 0, message }], rule: null });
/** What DataStorage/Set answers: the rule as List shows it. */
const saved = body => ({ result: true, errors: [], rule: row({ guid: 's-new', ...body, updatedat: 200 }) });

function fakeClient(routes) {
  const calls = [];
  const handle = async (path, body) => {
    calls.push({ path, body });
    const route = routes[path];
    if (route === undefined) throw new Error(`Unexpected call to ${path}`);
    return typeof route === 'function' ? route(body, calls) : structuredClone(route);
  };
  return {
    calls,
    paths: () => calls.map(call => call.path),
    bodyOf: path => calls.find(call => call.path === path)?.body,
    post: async (path, body) => handle(path, body),
    postForm: async (path, form) => handle(path, form),
    isOwnApiKey: () => false,
  };
}

async function withClient(fake, callback) {
  const server = createMcpServer({ authType: 'apikey-only', ...fake });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  // listTools first, so the client checks every structuredContent against the tool's output schema.
  await client.listTools();
  try {
    await callback(client);
  } finally {
    await client.close();
    await server.close();
  }
}

/** One call against one fake API. */
async function call(routes, args, name = 'manage_data_storage') {
  const fake = fakeClient(routes);
  let result;
  await withClient(fake, async client => {
    result = await client.callTool({ name, arguments: args });
  });
  return { result, fake, text: textOf(result), lines: linesOf(result), data: result.structuredContent };
}

function assertLines({ lines, text }, expected) {
  for (const line of expected) assert.ok(lines.includes(line), `missing line: ${line}\n\n${text}`);
}

const ISTANBUL = 'files are stored in Istanbul, Türkiye';
const PARIS = 'files are stored on the Wiro CDN (Paris, France)';
const YOURS = 'The copies are yours. Wiro never deletes them, also when Data Retention deletes the file at Wiro.';
const RETENTION = 'Data Retention deletes files from Wiro\'s servers and CDN. A copy in a storage of your own stays there until you delete it.';
const LINKS = 'Links to files in Istanbul begin with https://api.wiro.ai (https://api.wiro.ai/v1/File/...) instead of https://cdn1.wiro.ai. A program that allows only cdn1.wiro.ai has to allow api.wiro.ai too.';
const APPLIES = 'It counts for files stored from now on, and a run takes the rules there are when it starts. Files that are there already stay where they are, with their links.';
const connect = page => `Only a person connects, changes, tries or disconnects a storage, at ${page}. No tool does, and none takes its access key, password or private key.`;
const SHOWN = [
  { guid: BUCKET.guid, name: 'Company archive', kind: 's3', state: 'ok' },
  {
    guid: SERVER.guid, name: 'Old box', kind: 'sftp', state: 'failing', failingSince: '2026-12-30T10:00:00Z',
    lastError: 'The server refused the connection.', waitingFiles: 1234, givenUpFiles: 1,
    fileError: 'The storage didn\'t accept the file.',
  },
];

test('a storage that takes files says why one of them still waits', async () => {
  const refused = { ...BUCKET, waiting: 2, failederror: 'The storage takes no file of this size.' };
  const answer = await call({ '/DataStorage/List': list([], { storages: [refused] }) }, { action: 'list' });
  assertLines(answer, [`- \`Company archive\`, an S3 bucket (guid \`${BUCKET.guid}\`): takes files. 2 files wait for their copy. Last error: The storage takes no file of this size.`]);
  assert.deepEqual(answer.data.storages, [{ guid: BUCKET.guid, name: 'Company archive', kind: 's3', state: 'ok', waitingFiles: 2, fileError: 'The storage takes no file of this size.' }]);
});

// ----------------------------------------------------------------------------------------------------- get_controls

const LISTS = {
  '/SpendLimit/List': { result: true, errors: [], limits: [], workspace: ADMIN, caller: CALLER },
  '/ModelAccess/List': { result: true, errors: [], rules: [], categories: [], workspace: ADMIN, caller: CALLER },
  '/DataRetention/List': { result: true, errors: [], rules: [], agentkeepseconds: 86_400, workspace: ADMIN, caller: CALLER },
  '/PiiProtection/List': { result: true, errors: [], rules: [], workspace: ADMIN, caller: CALLER },
  '/Organization/List': { result: true, errors: [], organizations: [] },
};

test('get_controls lists the Data Storage rules and the connected storages, never their address or key', async () => {
  const answer = await call({
    ...LISTS,
    '/DataStorage/List': list([ACCOUNT, KEY, row({ guid: 's-odd', scope: 'galaxy', target: 'x' })]),
    '/Project/List': PROJECTS,
  }, {}, 'get_controls');
  assert.notEqual(answer.result.isError, true, answer.text);
  assertLines(answer, [
    '### Data Storage rules (2)',
    `- Rule for the whole team: ${ISTANBUL} (rule_guid \`s-acc\`)`,
    `- Rule for the API key of project \`Production\` (id \`48211\`), the key this connection uses: ${PARIS}, and a copy of the files that are made goes to \`Company archive\` (rule_guid \`s-key\`)`,
    'Every rule that covers a file counts: Istanbul wins over Paris, and every storage that a rule names gets its copy. A narrower rule can add to a wider one, and take nothing away from it. A rule counts for files stored from then on.',
    '### Your Own Storages (2)',
    `- \`Company archive\`, an S3 bucket (guid \`${BUCKET.guid}\`): takes files.`,
    `- \`Old box\`, an SFTP server (guid \`${SERVER.guid}\`): takes no files since December 30, 2026 at 10:00 UTC: The server refused the connection. 1,234 files wait for their copy, and 1 file was given up. Last error: The storage didn't accept the file.`,
    `${YOURS} A storage that takes no files stops nothing at Wiro: its copies wait and are tried again for 7 days.`,
    connect(PAGE),
  ]);
  assert.match(answer.text, new RegExp(` and ${PAGE.replace(/[?.]/g, '\\$&')}$`, 'm'));
  assert.deepEqual(answer.data.dataStorageRules, [
    { guid: 's-acc', scope: 'account', updatedAt: 100, location: 'istanbul', summary: ISTANBUL },
    {
      guid: 's-key', scope: 'project', target: '48211', targetName: 'Production', thisConnection: true, updatedAt: 100,
      location: 'paris', storageGuid: BUCKET.guid, storageName: 'Company archive', copies: 'outputs',
      summary: `${PARIS}, and a copy of the files that are made goes to \`Company archive\``,
    },
  ]);
  assert.deepEqual(answer.data.storages, SHOWN);
  assert.equal(answer.data.dataStorageUrl, PAGE);
  assert.doesNotMatch(JSON.stringify(answer.result), NEVER_SHOWN);
});

test('get_controls with no rule and no storage says so in one line, and an older Wiro API leaves the rest as it is', async () => {
  const none = await call({ ...LISTS, '/DataStorage/List': list([], { storages: [] }) }, {}, 'get_controls');
  assertLines(none, ['### Data Storage rules (0)', `No Data Storage rules: ${PARIS}, and no storage of your own gets a copy.`]);
  assert.doesNotMatch(none.text, /Your Own Storages/);
  assert.deepEqual([none.data.dataStorageRules, none.data.storages], [[], []]);

  const older = await call({ ...LISTS, '/DataStorage/List': NOT_FOUND_ROUTE }, {}, 'get_controls');
  assert.notEqual(older.result.isError, true, older.text);
  assertLines(older, ['### Data Retention rules (0)', '### PII Protection rules (0)', 'The Data Storage rules cannot be shown right now.']);
  assert.doesNotMatch(older.text, /manage_data_storage|controls\/data-storage|Your Own Storages/);
  assert.deepEqual([older.data.dataStorageRules, older.data.storages, older.data.dataStorageUrl], [undefined, undefined, undefined]);
  assert.equal(older.data.dataStorageError, 'The Data Storage rules cannot be shown right now.');

  const down = await call({ ...LISTS, '/DataStorage/List': refusedWith('Data Storage rules could not be read. Try again in a moment.') }, {}, 'get_controls');
  assert.notEqual(down.result.isError, true, down.text);
  assertLines(down, ['Data Storage rules could not be read. Try again in a moment.', '### PII Protection rules (0)']);
});

// ------------------------------------------------------------------------------------------------------------ list

test('list shows every rule and storage, and what only a person can do with a storage', async () => {
  const answer = await call({ '/DataStorage/List': list([ACCOUNT, KEY]) }, { action: 'list' });
  assert.notEqual(answer.result.isError, true, answer.text);
  assert.deepEqual(answer.fake.calls, [{ path: '/DataStorage/List', body: {} }]);
  assertLines(answer, [
    '## Data Storage rules (2)',
    `- Rule for the whole team: ${ISTANBUL} (rule_guid \`s-acc\`)`,
    '### Your Own Storages (2)',
    connect(PAGE),
    `Dashboard: ${PAGE}`,
  ]);
  assert.equal(answer.data.outcome, 'listed');
  assert.equal(answer.data.message, '2 Data Storage rules and 2 connected storages.');
  assert.deepEqual(answer.data.rules.map(rule => rule.guid), ['s-acc', 's-key']);
  assert.deepEqual(answer.data.storages, SHOWN);
  assert.ok(answer.data.notes.includes(YOURS));
  assert.doesNotMatch(JSON.stringify(answer.result), NEVER_SHOWN);

  const none = await call({ '/DataStorage/List': list([], { storages: [] }) }, { action: 'list' });
  assertLines(none, [`No Data Storage rules: ${PARIS}, and no storage of your own gets a copy.`, 'No storage is connected.', connect(PAGE)]);
  assert.equal(none.data.message, '0 Data Storage rules and 0 connected storages.');
});

test('list says who changes the rules to somebody who may only read, and what an API key may do', async () => {
  // Wiro gives a member no more of a storage than this.
  const short = [BUCKET, SERVER].map(({ guid, kind, name, state }) => ({ guid, kind, name, state }));
  const member = await call({ '/DataStorage/List': list([ACCOUNT], { storages: short, workspace: MEMBER }) }, { action: 'list' });
  assertLines(member, [
    `- \`Old box\`, an SFTP server (guid \`${SERVER.guid}\`): takes no files now.`,
    'This connection can only read these rules: a team admin or the organization\'s owner changes them.',
  ]);
  assert.equal(member.data.workspace.canManage, false);

  const run = await call({ '/DataStorage/List': list([ACCOUNT], { storages: short, workspace: MEMBER, caller: { ...CALLER, keyaccess: 'run' } }) }, { action: 'list' });
  assert.match(run.text, /^This project's API key has Run Access, so it can't change Data Storage rules\./m);

  const read = await call({
    '/DataStorage/List': refusal(403, 'This project\'s API key has Read access: it can find models, read prices and read its own tasks and balance, but it can\'t call /DataStorage/List. A signed-in owner or admin can change the project\'s Key Access.'),
  }, { action: 'list' });
  assert.equal(read.result.isError, true);
  assert.match(read.text, /^## Error\n\nThis project's API key has Read Access, so it can't see Data Storage rules\./);

  const older = await call({ '/DataStorage/List': NOT_FOUND_ROUTE }, { action: 'list' });
  assert.equal(older.text, '## Error\n\nThe Data Storage rules cannot be shown right now.');
});

// ------------------------------------------------------------------------------------------------------------- set

test('a set says where files go, from when, and how their links begin, and the confirm saves exactly that', async () => {
  const routes = { '/DataStorage/List': list([]), '/DataStorage/Set': saved };
  const summary = await call(routes, { action: 'set', scope: 'account', location: 'istanbul' });
  assert.notEqual(summary.result.isError, true, summary.text);
  assertLines(summary, [
    '## Set a Data Storage rule? (nothing changed yet)',
    '**Rule for:** the whole team',
    '**Before:** no rule, so these files are stored on the Wiro CDN (Paris, France) with no copy, unless another rule covers them',
    `**After:** ${ISTANBUL}`,
    '- It covers the files that runs are given and make, uploaded files, and the files agents make for a chat. It does not cover texts (prompts, answers and chats), files in the team chats and shared conversations of Wiro\'s own apps, files people send an agent in Telegram, Slack, Discord or another channel, covers, sample files or what is published on the Marketplace.',
    `- ${APPLIES}`,
    `- ${LINKS}`,
    '- Every rule that covers a file counts: Istanbul wins over Paris, and every storage that a rule names gets its copy. A narrower rule can add to a wider one, and take nothing away from it.',
    '- The rule says where files are stored. A run is still processed where its model runs, and a model\'s provider gets what the run was given.',
    '- It covers runs through this connection too.',
    'Nothing has changed yet. Show this to the user and wait for a clear yes.',
  ]);
  assert.doesNotMatch(summary.text, /cop(?:y|ies) is made after|The copies are yours/, 'this rule makes no copy');
  assert.deepEqual([summary.data.outcome, summary.data.before, summary.data.warnings], ['preview', null, []]);
  assert.deepEqual(summary.data.after, { scope: 'account', location: 'istanbul', summary: ISTANBUL });
  assert.equal(summary.data.dashboardUrl, PAGE);
  assert.deepEqual(summary.fake.paths(), ['/DataStorage/List'], 'Set is not called');
  const { summary_id: summaryId, ...next } = summary.data.nextAction.arguments;
  assert.match(summaryId, /^[0-9a-f]{32}$/);
  assert.deepEqual(next, { action: 'set', scope: 'account', location: 'istanbul', storage: null, confirm: true, updated_at: 0 });

  const done = await call(routes, summary.data.nextAction.arguments);
  assert.equal(done.data.outcome, 'saved', done.text);
  assert.deepEqual(done.fake.bodyOf('/DataStorage/Set'), { scope: 'account', target: '', location: 'istanbul', storageguid: null, copies: 'all' });
  assertLines(done, ['## Data Storage rule saved', `**Now:** ${ISTANBUL}`, `- ${APPLIES}`, `- ${LINKS}`]);
  assert.equal(done.data.after.guid, 's-new');

  // A confirm that comes from no summary only asks for the summary, and a yes for one thing is none for another.
  for (const args of [
    { action: 'set', scope: 'account', location: 'istanbul', confirm: true },
    { ...summary.data.nextAction.arguments, scope: 'surface', surface: 'api' },
    { ...summary.data.nextAction.arguments, storage: BUCKET.guid },
  ]) {
    const other = await call(routes, args);
    assert.equal(other.data.outcome, 'preview', JSON.stringify(args));
    assert.equal(other.fake.paths().includes('/DataStorage/Set'), false, JSON.stringify(args));
  }
});

test('a storage is named by its name or guid, and the summary says what it gets', async () => {
  const routes = { '/DataStorage/List': list([]), '/DataStorage/Set': saved };
  const copied = `${PARIS}, and a copy of every file, given or made, goes to \`Company archive\``;
  for (const storage of ['Company archive', 'company ARCHIVE', BUCKET.guid, BUCKET.guid.toUpperCase()]) {
    const summary = await call(routes, { action: 'set', scope: 'account', storage });
    assertLines(summary, [
      `**After:** ${copied}`,
      `- ${APPLIES}`,
      '- A copy is made after the file is stored at Wiro. A storage that takes none stops nothing: its copies wait and are tried again for 7 days, and the Data Storage page and a mail say what is wrong.',
      `- ${YOURS}`,
    ]);
    assert.doesNotMatch(summary.text, /Links to files in Istanbul/);
    const { summary_id: summaryId, ...next } = summary.data.nextAction.arguments;
    assert.deepEqual(next, { action: 'set', scope: 'account', location: 'paris', storage: BUCKET.guid, copies: 'all', confirm: true, updated_at: 0 }, storage);
    const done = await call(routes, summary.data.nextAction.arguments);
    assert.deepEqual(done.fake.bodyOf('/DataStorage/Set'), { scope: 'account', target: '', location: 'paris', storageguid: BUCKET.guid, copies: 'all' });
    assertLines(done, [`**Now:** ${copied}`, `- ${YOURS}`]);
  }

  const outputs = await call({ ...routes, '/Team/Member/List': MEMBERS }, { action: 'set', scope: 'member', member: 'jane@acme.test', location: 'istanbul', storage: 'Old box', copies: 'outputs' });
  assertLines(outputs, [
    `**Rule for:** team member \`Jane Doe\` (user id \`${JANE}\`)`,
    `**After:** ${ISTANBUL}, and a copy of the files that are made goes to \`Old box\``,
  ]);
  assert.deepEqual(outputs.data.warnings, ['The storage `Old box` takes no files since December 30, 2026 at 10:00 UTC: The server refused the connection. Copies for it wait and are tried again for 7 days.']);
  assert.doesNotMatch(outputs.text, /through this connection/);
});

test('a storage that is not connected is never connected from here, and what was given is not repeated', async () => {
  const pasted = 'AKIAIOSFODNN7EXAMPLE';
  const unknown = await call({ '/DataStorage/List': list([]) }, { action: 'set', scope: 'account', storage: pasted });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.text, `## Error\n\nNo connected storage has this name or guid. Connected: \`Company archive\` (guid \`${BUCKET.guid}\`) and \`Old box\` (guid \`${SERVER.guid}\`). ${connect(PAGE)} Nothing was changed.`);
  assert.doesNotMatch(JSON.stringify(unknown.result), new RegExp(pasted));

  const none = await call({ '/DataStorage/List': list([], { storages: [] }) }, { action: 'set', scope: 'account', storage: 'Company archive' });
  assert.equal(none.text, `## Error\n\nNo storage is connected to this workspace. ${connect(PAGE)} Nothing was changed.`);

  const twins = [BUCKET, { ...SERVER, name: 'Company archive' }];
  const several = await call({ '/DataStorage/List': list([], { storages: twins }) }, { action: 'set', scope: 'account', storage: 'Company archive' });
  assert.equal(several.text, `## Error\n\n2 connected storages have this name: guids \`${BUCKET.guid}\`, \`${SERVER.guid}\`. Name the one you mean by its guid. Nothing was changed.`);
});

test('a set keeps what it leaves out as the rule has it', async () => {
  const both = row({ guid: 's-both', storageguid: BUCKET.guid, copies: 'outputs' });
  // A new copy does not move the files, and a new location does not end a copy.
  const added = await call({ '/DataStorage/List': list([ACCOUNT]) }, { action: 'set', scope: 'account', storage: 'Company archive' });
  assertLines(added, ['## Change a Data Storage rule? (nothing changed yet)', `**Before:** ${ISTANBUL}`, `**After:** ${ISTANBUL}, and a copy of every file, given or made, goes to \`Company archive\``]);
  const moved = await call({ '/DataStorage/List': list([both]) }, { action: 'set', rule_guid: 's-both', location: 'paris' });
  assertLines(moved, [`**After:** ${PARIS}, and a copy of the files that are made goes to \`Company archive\``]);
  assert.deepEqual([moved.data.nextAction.arguments.copies, moved.data.nextAction.arguments.updated_at], ['outputs', 100]);
  const more = await call({ '/DataStorage/List': list([both]) }, { action: 'set', scope: 'account', copies: 'all' });
  assertLines(more, [`**After:** ${ISTANBUL}, and a copy of every file, given or made, goes to \`Company archive\``]);

  // null ends the copies: what waits still goes, and what is there stays.
  const ended = await call({ '/DataStorage/List': list([both]), '/DataStorage/Set': saved }, { action: 'set', scope: 'account', storage: null });
  assertLines(ended, [`**After:** ${ISTANBUL}`, '- The storage `Company archive` stays connected, and copies that wait for it still go there.', `- ${YOURS}`]);
  const other = await call({ '/DataStorage/List': list([both]) }, { action: 'set', scope: 'account', storage: 'Old box' });
  assert.equal(other.text.split(YOURS).length, 2, 'said once');
  assertLines(other, ['- The storage `Company archive` stays connected, and copies that wait for it still go there.']);

  for (const args of [{ location: 'istanbul' }, { storage: 'Company archive' }, { copies: 'outputs' }, { location: 'istanbul', storage: BUCKET.guid, copies: 'outputs' }]) {
    const same = await call({ '/DataStorage/List': list([both]) }, { action: 'set', scope: 'account', ...args });
    assert.equal(same.data.outcome, 'unchanged', JSON.stringify(args));
    assert.equal(same.text, `## Nothing to change\n\nThe rule for the whole team already reads: ${ISTANBUL}, and a copy of the files that are made goes to \`Company archive\`. Nothing was changed.`);
  }
});

test('a rule whose storage was disconnected meanwhile says so, and asks for another one', async () => {
  const left = row({ guid: 's-left', storageguid: 'c3a1f0de-5b6c-4d7e-8f90-a1b2c3d4e5f6', copies: 'outputs' });
  const routes = { '/DataStorage/List': list([left]) };
  for (const args of [{ copies: 'all' }, { location: 'paris' }]) {
    const { text } = await call(routes, { action: 'set', scope: 'account', ...args });
    assert.equal(text, '## Error\n\nThe storage this rule names is not connected any more. Name another one with storage, or send null for no copy. Nothing was changed.', JSON.stringify(args));
  }
  const words = `${ISTANBUL}, and no copy is made: the storage the rule names (guid \`${left.storageguid}\`) is not connected any more`;
  const gone = '- The storage the rule named until now is no longer connected, so it got no copies any more.';
  assertLines(await call(routes, { action: 'list' }), [`- Rule for the whole team: ${words} (rule_guid \`s-left\`)`]);
  assertLines(await call(routes, { action: 'set', scope: 'account', storage: null }), [`**Before:** ${words}`, `**After:** ${ISTANBUL}`, gone, `- ${YOURS}`]);
  assertLines(await call(routes, { action: 'remove', rule_guid: 's-left' }), [`${gone} ${YOURS}`]);
});

test('Paris without a copy is no rule, and copies need a storage', async () => {
  const text = 'Files are stored on the Wiro CDN (Paris, France) without a rule, so this rule would do nothing. Choose istanbul, a storage that gets a copy, or both.';
  const fresh = await call({ '/DataStorage/List': list([]) }, { action: 'set', scope: 'account', location: 'paris' });
  assert.equal(fresh.text, `## Error\n\n${text} Nothing was changed.`);
  const back = await call({ '/DataStorage/List': list([ACCOUNT]) }, { action: 'set', scope: 'account', location: 'paris' });
  assert.equal(back.text, `## Error\n\n${text} To take back what the rule does now, use action remove. Nothing was changed.`);
  for (const args of [{ copies: 'outputs' }, { location: 'istanbul', copies: 'all' }, { location: 'istanbul', storage: null, copies: 'all' }]) {
    const alone = await call({ '/DataStorage/List': list([]) }, { action: 'set', scope: 'account', ...args });
    assert.match(alone.text, /copies says which files a storage gets a copy of, so this rule needs one: name it with storage\. Nothing was changed\./, JSON.stringify(args));
  }
});

test('a summary warns when a wider rule decides already', async () => {
  const warnings = async (rules, args) => (await call({ '/DataStorage/List': list(rules), '/Project/List': PROJECTS }, { action: 'set', scope: 'project', project: 'Staging', ...args })).data.warnings;
  const wider = row({ guid: 's-acc', storageguid: BUCKET.guid });
  const idle = 'The rule for the whole team already does this, so this rule changes nothing while that one is there.';
  assert.deepEqual(await warnings([ACCOUNT], { location: 'istanbul' }), [idle]);
  assert.deepEqual(await warnings([wider], { location: 'istanbul', storage: 'Company archive', copies: 'outputs' }), [idle], 'every file is more than the files that are made');
  assert.deepEqual(await warnings([row({ ...wider, copies: 'outputs' })], { location: 'istanbul', storage: 'Company archive' }), [], 'this one copies more');
  assert.deepEqual(await warnings([ACCOUNT], { location: 'istanbul', storage: 'Company archive' }), [], 'the copy is new');
  assert.deepEqual(await warnings([row({ location: 'paris', storageguid: BUCKET.guid })], { location: 'istanbul' }), [], 'the location is new');
  assert.deepEqual(await warnings([KEY], { location: 'istanbul' }), [], 'another key\'s rule');
  assert.deepEqual(await warnings([ACCOUNT], { storage: 'Company archive' }), [
    'The rule for the whole team stores these files in Istanbul. Istanbul wins, so they are stored there while that rule is there.',
  ]);
});

// ---------------------------------------------------------------------------------------------------------- remove

test('a removal says where files go next and what stays, then removes by guid', async () => {
  const both = row({ guid: 's-both', scope: 'surface', target: 'api', storageguid: BUCKET.guid });
  const routes = { '/DataStorage/List': list([ACCOUNT, both]), '/DataStorage/Remove': { result: true, errors: [] } };
  const summary = await call(routes, { action: 'remove', scope: 'surface', surface: 'api' });
  assertLines(summary, [
    '## Remove a Data Storage rule? (nothing changed yet)',
    `**It reads:** ${ISTANBUL}, and a copy of every file, given or made, goes to \`Company archive\``,
    '- Once it is removed, files are stored on the Wiro CDN (Paris, France) with no copy, unless another rule covers them.',
    '- Files that are there already stay where they are, with their links.',
    `- The storage \`Company archive\` stays connected, and copies that wait for it still go there. ${YOURS}`,
  ]);
  assert.ok(summary.lines.some(line => line.startsWith('- The rule for the whole team still applies:')), summary.text);
  assert.deepEqual(summary.fake.paths(), ['/DataStorage/List']);

  const done = await call(routes, summary.data.nextAction.arguments);
  assert.equal(done.data.outcome, 'removed', done.text);
  assert.deepEqual(done.fake.bodyOf('/DataStorage/Remove'), { guid: 's-both' });
  assertLines(done, ['- From now on files are stored on the Wiro CDN (Paris, France) with no copy, unless another rule covers them.']);

  const plain = await call(routes, { action: 'remove', rule_guid: 's-acc' });
  assert.doesNotMatch(plain.text, /stays connected|The copies are yours/);
  const none = await call({ '/DataStorage/List': list([ACCOUNT]) }, { action: 'remove', rule_guid: 's-gone' });
  assert.equal(none.data.outcome, 'unchanged');
});

// -------------------------------------------------------------------------------------------------------- refusals

test('a connection that may not change rules, or an older Wiro API, changes nothing and points to the dashboard', async () => {
  const args = { action: 'set', scope: 'account', location: 'istanbul' };
  const member = await call({ '/DataStorage/List': list([], { workspace: MEMBER }) }, args);
  assert.equal(member.data.outcome, 'refused');
  assert.equal(member.text, `## Not changed\n\nOnly a team admin or the organization's owner can change this team's Data Storage rules, and this connection acts as a team member without those rights. Nothing was changed. Ask a team admin to do it, with their own connection or at ${PAGE}.`);
  const run = await call({ '/DataStorage/List': list([], { workspace: MEMBER, caller: { ...CALLER, keyaccess: 'run' } }) }, args);
  assert.match(run.text, /Run Access, so it can't change Data Storage rules/);
  const older = await call({ '/DataStorage/List': NOT_FOUND_ROUTE }, args);
  assert.equal(older.text, '## Error\n\nThis change cannot be previewed right now, so it was not made and nothing was changed. It can be made on the Data Storage page of the Wiro dashboard: https://wiro.ai/panel/controls/data-storage.');
});

test('what Wiro refuses is said as it is, a lost answer is not known, and a rule that changed is shown again', async () => {
  const routes = { '/DataStorage/List': list([]) };
  const summary = await call(routes, { action: 'set', scope: 'account', storage: 'Company archive' });
  const confirmed = summary.data.nextAction.arguments;
  for (const message of ['That storage is not connected to this workspace.', 'Too many changes to Controls in the last hour. Try again later.']) {
    const refused = await call({ ...routes, '/DataStorage/Set': refusedWith(message) }, confirmed);
    assert.equal(refused.text, `## Error\n\n${message} Nothing was changed.`);
  }
  const unshown = await call({ ...routes, '/DataStorage/Set': refusedWith('The rule is saved, but it could not be shown. List the rules to see it.') }, confirmed);
  assert.equal(unshown.text, '## Error\n\nThe rule is saved, but it could not be shown. List the rules to see it. get_controls lists them.');
  const lost = await call({ ...routes, '/DataStorage/Set': refusal(502, 'Bad Gateway') }, confirmed);
  assert.match(lost.text, /The outcome is not known: the rule may or may not have changed\. get_controls shows the rule as it is now, and repeating this same call is safe/);

  const changed = await call({ '/DataStorage/List': list([row({ guid: 's-acc', updatedat: 300 })]), '/DataStorage/Set': saved }, confirmed);
  assert.equal(changed.data.changedSinceSummary, true, changed.text);
  assert.equal(changed.fake.paths().includes('/DataStorage/Set'), false);
});

// ------------------------------------------------------------------------------------------- arguments and the words

test('manage_data_storage refuses arguments that do not fit together, and any that would carry a secret, before a call', async () => {
  const fake = fakeClient({});
  await withClient(fake, async client => {
    for (const [args, expected] of [
      [{ action: 'list', scope: 'account' }, /list shows every rule and every connected storage, and takes no other argument\./],
      [{ action: 'list', location: 'istanbul' }, /takes no other argument/],
      [{ action: 'set', scope: 'account' }, /set needs what the rule asks for: location \(paris or istanbul\), storage \(a connected storage that gets a copy\), or both\. Ask the user when they did not say\. Nothing was changed\./],
      [{ action: 'set', location: 'istanbul' }, /Name the rule: scope with its target \(member, project, surface or agent\), or rule_guid from get_controls\./],
      [{ action: 'remove', scope: 'account', location: 'istanbul' }, /remove deletes the rule and takes no location, storage or copies\./],
      [{ action: 'set', scope: 'account', location: 'frankfurt' }, /location/],
      [{ action: 'set', scope: 'account', storage: 'Company archive', copies: 'inputs' }, /copies/],
      [{ action: 'set', scope: 'group', location: 'istanbul' }, /scope/],
      [{ action: 'connect', scope: 'account' }, /action/],
      [{ action: 'set', scope: 'surface', location: 'istanbul' }, /surface/],
      // A wrong name is answered with the right one.
      [{ action: 'set', scope: 'account', region: 'istanbul' }, /`region` \(use `location`\)/],
      [{ action: 'set', scope: 'account', storageGuid: BUCKET.guid }, /`storageGuid` \(use `storage`\)/],
      [{ action: 'set', scope: 'account', storage: 'Company archive', files: 'all' }, /`files` \(use `copies`\)/],
    ]) {
      const result = await client.callTool({ name: 'manage_data_storage', arguments: args });
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(result.content[0].text, expected, JSON.stringify(args));
    }
    for (const field of ['access_key_id', 'secret_access_key', 'password', 'private_key', 'passphrase', 'bucket', 'host', 'username']) {
      const result = await client.callTool({ name: 'manage_data_storage', arguments: { action: 'set', scope: 'account', [field]: 'wJalrXUtnFEMI' } });
      assert.equal(result.isError, true, field);
      assert.match(result.content[0].text, new RegExp(`Unknown argument \`${field}\`\\.`), field);
      assert.ok(result.content[0].text.endsWith(`Nothing was run. ${connect('https://wiro.ai/panel/controls/data-storage')} Refuse one that is offered in the chat.`), result.content[0].text);
      assert.doesNotMatch(result.content[0].text, /wJalrXUtnFEMI/, field);
    }
    assert.deepEqual(fake.calls, []);
  });
});

test('the texts say what a copy is, what Data Retention leaves alone, and that a chat is no place for a key', async () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  await withClient(fakeClient({}), async client => {
    const { tools } = await client.listTools();
    const tool = name => tools.find(candidate => candidate.name === name);
    const { description, inputSchema } = tool('manage_data_storage');
    assert.ok(description.length <= 2_048, `${description.length} characters: some clients cut a description there`);
    for (const pattern of [
      /A rule counts for files stored from then on\./,
      /links to files there begin with https:\/\/api\.wiro\.ai\./,
      /Only a person connects, changes, tries or disconnects a storage, at https:\/\/wiro\.ai\/panel\/controls\/data-storage\. No tool does, and none takes an access key, a password or a private key\./,
      /If the user offers one here, refuse it, say why \(a chat keeps it and others may read it;/,
      /Without `confirm: true` set and remove return a change summary\./,
    ]) assert.match(description, pattern);
    assert.deepEqual(Object.keys(inputSchema.properties).sort(), ['action', 'agent', 'confirm', 'copies', 'location', 'member', 'project', 'rule_guid', 'scope', 'storage', 'summary_id', 'surface', 'updated_at']);
    assert.match(inputSchema.properties.storage.description, /Never an access key, a password or an address: a person connects a storage on wiro\.ai\./);

    // The two sentences a person has to have read, in every place that speaks of either rule.
    assert.ok(description.includes(YOURS));
    assert.ok(tool('manage_data_retention').description.includes(RETENTION));
    assert.ok(tool('get_controls').description.includes(RETENTION));
    for (const text of [PLAYBOOKS.controls, readme]) {
      assert.ok(text.includes(YOURS));
      assert.ok(text.includes(RETENTION));
    }

    // Where files are stored is no region, and no promise of a second copy at Wiro or of data that stays in a country.
    const words = /region|backup|back up|zero[\s-]+data|data residency|(?:stays?|kept) in (?:Türkiye|Turkey|France)/i;
    assert.doesNotMatch(JSON.stringify(tool('manage_data_storage')), words);
    const section = PLAYBOOKS.controls.split('## Data Storage rules')[1].split('\n## ')[0];
    assert.doesNotMatch(section, words);
    assert.match(section, /Never promise that data stays in a country\./);
  });
  for (const pattern of [
    /No tool takes the access key, the password or the private key of a storage\. Never ask for one\. When the user offers one in the chat, refuse it, do not repeat it, and say why:/,
    /A run is still processed where its model runs, and a model's provider gets what the run was given\./,
    /a project cannot be taken out of a rule for the whole account\./,
  ]) assert.match(PLAYBOOKS.controls, pattern);
  assert.match(PLAYBOOKS['getting-started'], /No tool takes the access key, password or private key of a storage of the user's own: a person enters it at wiro\.ai\/panel\/controls\/data-storage\./);
  assert.match(SERVER_INSTRUCTIONS, /Refuse a key or password for the user's own storage: a chat keeps it\. A person enters it on wiro\.ai\./);
});

// ----------------------------------------------------------------------------------------- files stored in Istanbul

const FILE = 'https://api.wiro.ai/v1/File/0f3a9c1d-77b2e4d0-5a6b7c8d-9e0f1a2b/red%20fox.png';

test('a file stored in Istanbul comes through a run, a workflow and an agent\'s reply with the link Wiro gave it', async () => {
  const uris = result => result.content.filter(block => block.type === 'resource_link').map(block => block.uri);
  const output = { id: 'o-1', name: 'red fox.png', contenttype: 'image/png', size: '2048', url: FILE };
  const task = {
    id: '901', uuid: JANE, socketaccesstoken: 'task-token', status: 'task_postprocess_end', pexit: '0', createtime: '1798620000',
    elapsedseconds: '8', totalcost: '0.02', modelslugowner: 'acme', modelslugproject: 'fox', outputs: [output], debugoutput: '',
  };
  const fake = {
    ...fakeClient({
      '/Workflow/Run': { result: true, errors: [], workflowtoken: 'run-token-1' },
      '/Workflow/RunDetail': {
        result: true,
        errors: [],
        workflowrun: {
          workflowtoken: 'run-token-1', status: 'completed', outcome: 'completed', totalcost: '0.02', chargedcost: '0.02', elapsedseconds: 8, workflowslug: 'fox-maker-Ab3xZ',
          contents: {
            version: '1',
            nodes: {
              'node-a1': { type: 'run', id: 'node-a1', tool: 'acme/fox', depends: ['input'], input: {} },
              output: { type: 'display', id: 'output', depends: ['node-a1'], input: {}, fields: { image: '$node-a1.outputs' } },
            },
            output: { image: '$node-a1.outputs' },
            schema: { input: {}, output: {} },
          },
        },
        workflowrunnodes: [{ nodeId: 'node-a1', tool: 'acme/fox', kind: 'tool', status: 'completed', outputs: [output] }],
      },
      '/UserAgent/Message/Detail': {
        result: true,
        errors: [],
        data: {
          guid: 'm-1', useragentguid: AGENT, uuid: JANE, sessionkey: 'team', status: 'agent_end', content: 'Draw a fox', createdat: '1000', startedat: '1001', endedat: '1010',
          response: `Here it is.\n${FILE}\nOr in a sentence, ${FILE}.\nhttps://cdn1.wiro.ai/other.png`,
        },
      },
    }),
    getTask: async () => ({ result: true, errors: [], total: '1', tasklist: [task] }),
  };
  await withClient(fake, async client => {
    const run = await client.callTool({ name: 'get_task', arguments: { tasktoken: 'task-token' } });
    assert.notEqual(run.isError, true, textOf(run));
    assert.deepEqual(uris(run), [FILE]);
    assert.equal(run.structuredContent.outputs[0].url, FILE);
    assert.ok(textOf(run).includes(FILE), textOf(run));

    const workflow = await client.callTool({ name: 'run_workflow', arguments: { slug: 'fox-maker-Ab3xZ', wait_seconds: 5 } });
    assert.notEqual(workflow.isError, true, textOf(workflow));
    assert.deepEqual(uris(workflow), [FILE]);
    assert.equal(workflow.structuredContent.run.outputs.image[0].url, FILE);

    const reply = await client.callTool({ name: 'get_agent_message', arguments: { agent: AGENT, message_id: 'm-1', wait_seconds: 0 } });
    assert.notEqual(reply.isError, true, textOf(reply));
    assert.deepEqual(reply.structuredContent.message.mediaUrls, [FILE, 'https://cdn1.wiro.ai/other.png']);
    assert.deepEqual(uris(reply), [FILE, 'https://cdn1.wiro.ai/other.png']);
  });
});
