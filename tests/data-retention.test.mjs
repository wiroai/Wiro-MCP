import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WiroApiError } from '../dist/client.js';
import { PLAYBOOKS } from '../dist/playbooks.js';
import { createMcpServer } from '../dist/server.js';
import { goesText, keepWords, runRetention, staysUntilText } from '../dist/utils/retention.js';

// Data Retention rules of the workspace: get_controls lists them and manage_data_retention changes one, after a change
// summary made from Wiro's Preview route. data-retention-results.test.mjs has what a run says about its own content.

const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const linesOf = result => textOf(result).split('\n');

const TEAM = '0d9aade4-d31b-4b97-88f3-a90482f080ea';
const JANE = '4b7d6c1e-2f3a-4c5d-9e8f-0a1b2c3d4e01';
const AGENT = '35c1ed58-0a1b-4c2d-8e3f-405162738495';
const CHANGED_AT = 1795096920; // 2026-11-19T14:02:00Z
const DAY = 86_400;

const ADMIN = { type: 'team', teamguid: TEAM, canmanage: true };
const MEMBER = { type: 'team', teamguid: TEAM, canmanage: false };
const PERSONAL = { type: 'personal', teamguid: null, canmanage: true };
const CALLER = { surface: 'mcp', projectid: '48211' };
const PAGE = `https://wiro.ai/panel/controls/data-retention?workspace=${TEAM}`;

const row = fields => ({
  guid: 'd-1', scope: 'account', target: '', keepseconds: 7 * DAY, createdat: 100, updatedat: 100, updatedby: null, targetlabel: null, ...fields,
});
const list = (rules, workspace = ADMIN, caller = CALLER) => ({
  result: true, errors: [], rules, choices: [{ keepseconds: 0, label: 'Right away' }], agentkeepseconds: DAY, workspace, ...(caller ? { caller } : {}),
});
const ACCOUNT = row({ guid: 'd-acc' });
const KEY = row({ guid: 'd-key', scope: 'project', target: '48211', targetlabel: 'Production', keepseconds: 300 });
const BOT = row({ guid: 'd-bot', scope: 'agent', target: AGENT, targetlabel: 'Sales Bot', keepseconds: 0 });

const ORGS = { result: true, errors: [], organizations: [{ guid: 'org-1', name: 'Acme Inc', teams: [{ guid: TEAM, name: 'Acme', role: 'admin' }] }] };
const PROJECTS = { result: true, errors: [], project: [{ id: '7', name: 'Staging', teamguid: TEAM }, { id: '48211', name: 'Production', teamguid: TEAM, uuid: JANE }] };
const AGENTS = { result: true, errors: [], useragents: [{ guid: AGENT, title: 'Sales Bot' }] };
const MEMBERS = {
  result: true,
  errors: [],
  member: [{ useruuid: JANE, role: 'member', status: 'active', user: { firstname: 'Jane', lastname: 'Doe', email: 'jane@acme.test' } }],
};

const refusal = (status, message) => () => { throw new WiroApiError(status, JSON.stringify({ result: false, errors: [{ code: 0, message }] })); };
const NOT_FOUND_ROUTE = refusal(404, 'Parsing url error.');

/**
 * What DataRetention/Preview answers: the rule Set would replace, the finished runs that still hold their content, and
 * what is past its time already of the chats and records that go by their own age. capped: Wiro stopped counting there.
 */
const preview = (replaces, runs, { capped = false, records = {} } = {}) => ({
  result: true, errors: [], replaces, earlier: { runs, capped }, records: { agentmessages: 0, agentchats: 0, teamactivity: 0, capped: false, ...records },
});
/** What DataRetention/Set answers: its count does not say where it stopped. */
const saved = (existing = null, runs = 0) => body => ({
  result: true,
  errors: [],
  rule: row({ guid: existing?.guid ?? 'd-new', scope: body.scope, target: body.target, targetlabel: existing?.targetlabel ?? null, keepseconds: body.keepseconds, updatedat: 200 }),
  earlier: { runs: body.earlier ? runs : 0 },
});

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
async function call(routes, args, name = 'manage_data_retention') {
  const fake = fakeClient(routes);
  let result;
  await withClient(fake, async client => {
    result = await client.callTool({ name, arguments: args });
  });
  return { result, fake, text: textOf(result), lines: linesOf(result), data: result.structuredContent };
}

// ------------------------------------------------------------------------------------------------------- the words

test('a time reads in the largest unit that holds it whole', () => {
  for (const [seconds, words] of [
    [0, 'right away'], [1, '1 second'], [90, '90 seconds'], [60, '1 minute'], [300, '5 minutes'], [3600, '1 hour'], [5400, '90 minutes'],
    [DAY, '1 day'], [7 * DAY, '7 days'], [90 * DAY, '90 days'], [365 * DAY, '1 year'],
  ]) assert.equal(keepWords(seconds), words, String(seconds));
  assert.equal(goesText(0, 'after a run ends'), 'right away, about half a minute after a run ends');
  assert.equal(goesText(300, 'after the run ended'), '5 minutes after the run ended');
  assert.equal(staysUntilText(0), 'about half a minute after the run ends');
});

test('a run\'s keepseconds and erasetime are read as numbers or strings, and nothing else counts', () => {
  assert.deepEqual(runRetention({ keepseconds: 300, erasetime: null }), { keepSeconds: 300 });
  assert.deepEqual(runRetention({ keepseconds: '0', erasetime: '1797802500' }), { keepSeconds: 0, deletedAt: 1797802500 });
  for (const row of [undefined, null, {}, { keepseconds: null, erasetime: null }, { keepseconds: '', erasetime: 0 }, { keepseconds: -5, erasetime: 'soon' }]) {
    assert.deepEqual(runRetention(row), {}, JSON.stringify(row));
  }
});

// ----------------------------------------------------------------------------------------------------- get_controls

const LISTS = {
  '/SpendLimit/List': { result: true, errors: [], limits: [], workspace: ADMIN, caller: CALLER },
  '/ModelAccess/List': { result: true, errors: [], rules: [], categories: [], workspace: ADMIN, caller: CALLER },
  '/PiiProtection/List': { result: true, errors: [], rules: [], workspace: ADMIN, caller: CALLER },
  '/DataStorage/List': { result: true, errors: [], rules: [], storages: [], workspace: ADMIN, caller: CALLER },
  '/Organization/List': ORGS,
};

test('get_controls lists the Data Retention rules in plain words, with what they do to records and agents', async () => {
  const jane = row({ guid: 'd-jane', scope: 'member', target: JANE, targetlabel: 'Jane Doe', keepseconds: 0, updatedat: CHANGED_AT, updatedby: { useruuid: JANE, label: 'Jane Doe' } });
  const { result, text, lines, data } = await call({
    ...LISTS,
    '/DataRetention/List': list([
      ACCOUNT, KEY, BOT, jane,
      row({ guid: 'd-apps', scope: 'surface', target: 'apps', keepseconds: 30 * DAY }),
      row({ guid: 'd-odd', scope: 'galaxy', target: 'x' }),
    ]),
    '/Project/List': PROJECTS,
  }, {}, 'get_controls');
  assert.notEqual(result.isError, true, text);
  for (const line of [
    '**Changes:** this connection can change these Spend Limits, Model Access, Data Retention, PII Protection and Data Storage rules, with manage_spend_limit, manage_model_access, manage_data_retention, manage_pii_protection and manage_data_storage. Every change shows a summary first and waits for the user\'s yes.',
    '### Data Retention rules (5)',
    '- Rule for the whole team: content is deleted 7 days after a run ends; chats with agents, Studio and the Workflow Agent after 7 days; agents\' activity logs after 7 days; the team\'s records in Wiro\'s apps after 7 days (rule_guid `d-acc`)',
    '- Rule for the API key of project `Production` (id `48211`), the key this connection uses: content is deleted 5 minutes after a run ends; the key\'s chats with agents, Studio and the Workflow Agent after 1 day (rule_guid `d-key`)',
    `- Rule for agent \`Sales Bot\` (guid \`${AGENT}\`): content is deleted 1 day after a run ends (the rule says right away, and agents, Studio and the Workflow Agent keep theirs at least 1 day); the agent's chats after 1 day; the agent's activity log after 1 day (rule_guid \`d-bot\`)`,
    `- Rule for team member \`Jane Doe\` (user id \`${JANE}\`), the person this connection acts as: content is deleted right away, about half a minute after a run ends; the member's chats with agents, Studio and the Workflow Agent after 1 day (rule_guid \`d-jane\`; last changed by \`Jane Doe\`, the person this connection acts as, on November 19, 2026 at 14:02 UTC)`,
    '- Rule for Wiro\'s apps (surface `apps`): content is deleted 30 days after a run ends; the team\'s records in Wiro\'s apps after 30 days (rule_guid `d-apps`)',
    'Every rule that applies to a run counts, and the shortest time wins. Agents, Studio and the Workflow Agent keep their chats and the content of their runs at least 1 day. Deleted content cannot be brought back; the run itself stays. Data Retention deletes files from Wiro\'s servers and CDN. A copy in a storage of your own stays there until you delete it.',
    'No PII Protection rules: a run hides personal data only when its own request asks for it.',
  ]) assert.ok(lines.includes(line), `missing line: ${line}\n\n${text}`);
  assert.match(text, new RegExp(`^Dashboard: .*, ${PAGE.replace(/[?.]/g, '\\$&')}, https://wiro\\.ai/panel/controls/pii-protection\\?workspace=${TEAM} and https://wiro\\.ai/panel/controls/data-storage\\?workspace=${TEAM}$`, 'm'));
  assert.deepEqual(data.dataRetentionRules[1], {
    guid: 'd-key', scope: 'project', target: '48211', targetName: 'Production', thisConnection: true, updatedAt: 100,
    keepSeconds: 300, summary: 'content is deleted 5 minutes after a run ends; the key\'s chats with agents, Studio and the Workflow Agent after 1 day',
  });
  assert.equal(data.dataRetentionRules.length, 5, 'a scope this version does not know is left out');
  assert.equal(data.dataRetentionUrl, PAGE);
  assert.equal(data.dataRetentionError, undefined);
  assert.deepEqual(Object.keys(data.dashboard), ['spendLimits', 'modelAccess'], 'a listing of an earlier version refuses another key there');
});

test('get_controls leaves out a kind Wiro cannot give, says so in one line, and answers the rest', async () => {
  const older = await call({ ...LISTS, '/DataRetention/List': NOT_FOUND_ROUTE }, {}, 'get_controls');
  assert.notEqual(older.result.isError, true, older.text);
  assert.ok(older.lines.includes('The Data Retention rules cannot be shown right now.'), older.text);
  assert.ok(older.lines.includes('### PII Protection rules (0)'));
  assert.doesNotMatch(older.text, /manage_data_retention|controls\/data-retention/);
  assert.match(older.text, /rules, with manage_spend_limit, manage_model_access, manage_pii_protection and manage_data_storage\./);
  assert.equal(older.data.dataRetentionRules, undefined);
  assert.equal(older.data.dataRetentionUrl, undefined);
  assert.equal(older.data.dataRetentionError, 'The Data Retention rules cannot be shown right now.');

  const failing = await call({ ...LISTS, '/DataRetention/List': { result: false, errors: [{ code: 0, message: 'Data Retention rules could not be read. Try again in a moment.' }] } }, {}, 'get_controls');
  assert.notEqual(failing.result.isError, true, failing.text);
  assert.ok(failing.lines.includes('Data Retention rules could not be read. Try again in a moment.'), failing.text);
  const broken = await call({ ...LISTS, '/DataRetention/List': refusal(503, 'Service Unavailable') }, {}, 'get_controls');
  assert.match(broken.text, /^The Data Retention rules could not be read: .*503/m);

  // The rules alone still name the workspace when the two older lists fail.
  const down = refusal(503, 'Service Unavailable');
  const alone = await call({ ...LISTS, '/SpendLimit/List': down, '/ModelAccess/List': down, '/DataRetention/List': list([ACCOUNT]) }, {}, 'get_controls');
  assert.notEqual(alone.result.isError, true, alone.text);
  assert.ok(alone.lines.includes('**Workspace:** team `Acme` (`Acme Inc`); this connection acts as a team admin'), alone.text);
  assert.equal(alone.data.workspace.canManage, true);

  const nothing = await call({ ...LISTS, '/SpendLimit/List': down, '/ModelAccess/List': down, '/DataRetention/List': down, '/PiiProtection/List': down, '/DataStorage/List': down }, {}, 'get_controls');
  assert.equal(nothing.result.isError, true);
  assert.match(nothing.text, /^## Error\n\nThe controls could not be read: /);
});

// ------------------------------------------------------------------------------------------------------------- set

test('a set shows whose runs, the time in words, the rule it replaces and the earlier runs, and saves nothing', async () => {
  const { result, fake, text, lines, data } = await call(
    { '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Preview': preview(ACCOUNT, 1234) },
    { action: 'set', scope: 'account', keep_seconds: 30 * DAY },
  );
  assert.notEqual(result.isError, true, text);
  for (const line of [
    '## Change a Data Retention rule? (nothing changed yet)',
    '**Rule for:** the whole team',
    '**Before:** content is deleted 7 days after a run ends; chats with agents, Studio and the Workflow Agent after 7 days; agents\' activity logs after 7 days; the team\'s records in Wiro\'s apps after 7 days',
    '**After:** content is deleted 30 days after a run ends; chats with agents, Studio and the Workflow Agent after 30 days; agents\' activity logs after 30 days; the team\'s records in Wiro\'s apps after 30 days',
    '**Earlier runs:** 1,234 finished runs this rule covers still hold their content, and this change leaves it there. Set `earlier` to true only when the user asks for it to be deleted too',
    '- What goes: the prompt, the settings and the files a run was given, its answer and its output files. Files that were uploaded and used in a run go too, also from Uploaded Files: with the last run that used them, at the earliest 15 minutes after it.',
    '- In a chat with an agent, Studio or the Workflow Agent each message goes by its own age, with everything before it in the chat, the runs the agent started for it and the files in it, and the agent forgets it too. Newer messages stay.',
    '- What stays: each run with its model, time, status and price; uploaded files that no run ever used; saved workflows and their files; training runs and the models they made; an agent\'s memory and the files it keeps; and what was published.',
    '- It counts for runs that start from now on. Deleted content cannot be brought back, so save what a run made before its time is up.',
    '- Runs that already ended and still wait for their time follow the longer time too.',
    '- The steps of a workflow go together, counted from the end of the whole run.',
    '- Every rule that applies to a run counts, and the shortest time wins.',
    '- Data Retention deletes files from Wiro\'s servers and CDN. A copy in a storage of your own stays there until you delete it.',
    '- A model\'s provider, such as OpenAI or Google, keeps its own copy by its own rules.',
    '- It covers runs through this connection too.',
    'Nothing has changed yet. Show this to the user and wait for a clear yes.',
  ]) assert.ok(lines.includes(line), `missing line: ${line}\n\n${text}`);
  assert.equal(data.outcome, 'preview');
  assert.deepEqual(data.earlierRuns, { count: 1234, deleted: false });
  assert.deepEqual(data.warnings, []);
  assert.equal(data.before.keepSeconds, 7 * DAY);
  assert.equal(data.after.keepSeconds, 30 * DAY);
  assert.equal(data.dashboardUrl, PAGE);
  const { summary_id: summaryId, ...next } = data.nextAction.arguments;
  assert.match(summaryId, /^[0-9a-f]{32}$/);
  assert.deepEqual(next, { action: 'set', scope: 'account', keep_seconds: 30 * DAY, confirm: true, updated_at: 100 });
  assert.deepEqual(fake.paths(), ['/DataRetention/List', '/DataRetention/Preview'], 'Set is not called');
  assert.deepEqual(fake.bodyOf('/DataRetention/Preview'), { scope: 'account', target: '', keepseconds: 30 * DAY });
});

test('a confirm saves exactly what its summary showed, without earlier runs unless they were asked for', async () => {
  const routes = { '/DataRetention/List': list([]), '/Project/List': PROJECTS, '/DataRetention/Preview': preview(null, 1), '/DataRetention/Set': saved(null, 1) };
  const plain = await call(routes, { action: 'set', scope: 'project', project: 'Staging', keep_seconds: 0 });
  assert.ok(plain.lines.includes('## Set a Data Retention rule? (nothing changed yet)'), plain.text);
  assert.ok(plain.lines.includes('**Before:** no rule, so the content of these runs stays as usual'));
  assert.ok(plain.lines.includes('**After:** content is deleted right away, about half a minute after a run ends; the key\'s chats with agents, Studio and the Workflow Agent after 1 day'), plain.text);
  assert.ok(plain.lines.includes('**Earlier runs:** 1 finished run this rule covers still holds its content, and this change leaves it there. Set `earlier` to true only when the user asks for it to be deleted too'));
  assert.deepEqual(plain.data.warnings, [
    'A result is there for only about half a minute after its run ended. What nobody saved by then is gone, and making it again is a new charge.',
    'Soon after this change the rule also deletes what is older than 1 day in the key\'s chats with agents, Studio and the Workflow Agent, from before this change too. That cannot be undone.',
  ]);
  assert.ok(plain.data.notes.includes('Agents, Studio and the Workflow Agent keep their chats and the content of their runs at least 1 day, because an agent answers from what was said before.'));
  assert.ok(plain.data.notes.includes('Messages from before January 2027 do not say which API key sent them, so this rule leaves those alone.'));
  assert.equal(Object.hasOwn(plain.data.nextAction.arguments, 'earlier'), false);

  const done = await call(routes, plain.data.nextAction.arguments);
  assert.notEqual(done.result.isError, true, done.text);
  assert.deepEqual(done.fake.bodyOf('/DataRetention/Set'), { scope: 'project', target: '7', keepseconds: 0, earlier: false });
  assert.equal(done.data.outcome, 'saved');
  assert.equal(done.data.after.guid, 'd-new');
  assert.deepEqual(done.data.earlierRuns, { count: 1, deleted: false });
  assert.deepEqual(done.lines.slice(0, 4), [
    '## Data Retention rule saved', '',
    '**Rule for:** the API key of project id `7`',
    '**Now:** content is deleted right away, about half a minute after a run ends; the key\'s chats with agents, Studio and the Workflow Agent after 1 day',
  ]);
  assert.doesNotMatch(done.text, /Earlier runs|What goes/);
  assert.deepEqual(done.data.notes, ['It counts for runs that start from now on. Deleted content cannot be brought back, so save what a run made before its time is up.']);

  // The yes was for that summary: another time, or earlier runs on top, is a new summary.
  for (const changed of [{ keep_seconds: 60 }, { earlier: true }]) {
    const other = await call(routes, { ...plain.data.nextAction.arguments, ...changed });
    assert.equal(other.data.outcome, 'preview', JSON.stringify(changed));
    assert.equal(other.fake.paths().includes('/DataRetention/Set'), false, JSON.stringify(changed));
  }
});

test('earlier runs go only when asked for, and the summary says that it cannot be undone', async () => {
  const routes = { '/DataRetention/List': list([ACCOUNT, KEY]), '/DataRetention/Preview': preview(ACCOUNT, 12), '/DataRetention/Set': saved(ACCOUNT, 12) };
  const asked = await call(routes, { action: 'set', rule_guid: 'd-acc', keep_seconds: DAY, earlier: true });
  assert.ok(asked.lines.includes('**Earlier runs:** 12 finished runs this rule covers still hold their content, and it is deleted too'), asked.text);
  assert.ok(asked.data.warnings.includes('The content of those 12 earlier runs cannot be brought back. It is deleted soon after this change where a run\'s time is already up, and otherwise once it is.'), asked.text);
  assert.deepEqual(asked.data.earlierRuns, { count: 12, deleted: true });
  const applies = 'It counts for runs that start from now on, and for earlier ones too. Deleted content cannot be brought back, so save what a run made before its time is up.';
  assert.ok(asked.data.notes.includes(applies), asked.text);
  assert.equal(asked.data.nextAction.arguments.earlier, true);

  const done = await call(routes, asked.data.nextAction.arguments);
  assert.deepEqual(done.fake.bodyOf('/DataRetention/Set'), { scope: 'account', target: '', keepseconds: DAY, earlier: true });
  assert.ok(done.lines.includes('**Earlier runs:** the content of 12 finished runs is deleted too, each once its time is up'), done.text);
  assert.deepEqual(done.data.earlierRuns, { count: 12, deleted: true });
  assert.deepEqual(done.data.notes, [applies, 'It covers runs through this connection too.']);

  // Without `earlier`, a shorter time leaves the runs that wait alone, and the summary says so.
  const shorter = await call(routes, { action: 'set', scope: 'account', keep_seconds: DAY });
  assert.ok(shorter.data.notes.includes('Runs that already ended and still wait for their time keep the time they have: only `earlier` makes it shorter.'), shorter.text);

  // Nothing to delete is said as such, and warns about nothing.
  const none = await call({ ...routes, '/DataRetention/Preview': preview(ACCOUNT, 0) }, { action: 'set', scope: 'account', keep_seconds: DAY, earlier: true });
  assert.ok(none.lines.includes('**Earlier runs:** none that this rule covers still holds its content'), none.text);
  assert.deepEqual(none.data.earlierRuns, { count: 0, deleted: false });
  assert.doesNotMatch(none.text, /cannot be brought back\. It is deleted/);
});

test('a count that Wiro stopped reads as at least that many, and none counted in time as an unknown number', async () => {
  const routes = { '/DataRetention/List': list([KEY]), '/DataRetention/Preview': preview(null, 10000, { capped: true }), '/DataRetention/Set': saved(null, 10000) };
  const left = await call(routes, { action: 'set', scope: 'account', keep_seconds: DAY });
  assert.ok(left.lines.includes('**Earlier runs:** at least 10,000 finished runs this rule covers still hold their content, and this change leaves it there. '
    + 'Set `earlier` to true only when the user asks for it to be deleted too'), left.text);
  assert.deepEqual(left.data.earlierRuns, { count: 10000, atLeast: true, deleted: false });

  const asked = await call(routes, { action: 'set', scope: 'account', keep_seconds: DAY, earlier: true });
  assert.ok(asked.data.warnings.some(warning => warning.startsWith('The content of those earlier runs cannot be brought back.')), asked.text);
  const done = await call(routes, asked.data.nextAction.arguments);
  assert.ok(done.lines.includes('**Earlier runs:** the content of at least 10,000 finished runs is deleted too, each once its time is up'), done.text);
  assert.deepEqual(done.data.earlierRuns, { count: 10000, atLeast: true, deleted: true });

  // The rule is there already: runs that could not be counted are still runs, so asking for them is a change to confirm.
  const uncounted = await call({ '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Preview': preview(ACCOUNT, 0, { capped: true }) },
    { action: 'set', scope: 'account', keep_seconds: 7 * DAY, earlier: true });
  assert.equal(uncounted.data.outcome, 'preview', uncounted.text);
  assert.ok(uncounted.lines.includes('**Earlier runs:** an unknown number of finished runs this rule covers still hold their content, and it is deleted too'), uncounted.text);
  assert.deepEqual(uncounted.data.earlierRuns, { count: 0, atLeast: true, deleted: true });
});

test('the summary counts what is past its time already in chats and records', async () => {
  const older = async (records, args = { scope: 'account' }) => (await call(
    { '/DataRetention/List': list([]), '/UserAgent/MyAgents': AGENTS, '/DataRetention/Preview': preview(null, 0, { records }) },
    { action: 'set', keep_seconds: 30 * DAY, ...args },
  )).data.warnings;
  assert.deepEqual(await older({ agentmessages: 1240, agentchats: 37, teamactivity: 1 }), [
    'Soon after this change the rule also deletes what is older than 30 days in chats with agents, Studio and the Workflow Agent, from before this change too: 1,240 messages in 37 chats now. That cannot be undone.',
    'Every day the rule also deletes agents\' activity logs from more than 30 days ago, from before this change too. That cannot be undone.',
    'Every day the rule also deletes the team\'s records in Wiro\'s apps from more than 30 days ago, from before this change too: 1 record the first day. That cannot be undone.',
  ]);
  assert.deepEqual(await older({ agentmessages: 10000, agentchats: 1, capped: true }, { scope: 'agent', agent: 'Sales Bot' }), [
    'Soon after this change the rule also deletes what is older than 30 days in the agent\'s chats, from before this change too: at least 10,000 messages in 1 chat now. That cannot be undone.',
    'Every day the rule also deletes the agent\'s activity log from more than 30 days ago, from before this change too. That cannot be undone.',
  ]);
});

test('a rule of more than 180 days says nothing of an agent\'s activity log, which never goes back further', async () => {
  const set = days => call({ '/DataRetention/List': list([]), '/DataRetention/Preview': preview(null, 0) }, { action: 'set', scope: 'account', keep_seconds: days * DAY });
  const half = await set(180);
  assert.ok(half.lines.includes('**After:** content is deleted 180 days after a run ends; chats with agents, Studio and the Workflow Agent after 180 days; agents\' activity logs after 180 days; the team\'s records in Wiro\'s apps after 180 days'), half.text);
  assert.ok((await set(3650)).lines.some(line => line.startsWith('**After:** content is deleted 10 years after a run ends;')), 'the longest time Wiro takes');
  const year = await set(365);
  assert.ok(year.lines.includes('**After:** content is deleted 1 year after a run ends; chats with agents, Studio and the Workflow Agent after 1 year; the team\'s records in Wiro\'s apps after 1 year'), year.text);
  assert.ok(year.data.warnings.includes('Soon after this change the rule also deletes what is older than 1 year in chats with agents, Studio and the Workflow Agent, from before this change too. That cannot be undone.'), year.text);
  assert.doesNotMatch(year.text, /activity log/);
});

test('asking for the time a rule already has changes nothing, unless earlier runs are to go as well', async () => {
  const same = await call({ '/DataRetention/List': list([ACCOUNT]) }, { action: 'set', scope: 'account', keep_seconds: 7 * DAY });
  assert.equal(same.data.outcome, 'unchanged');
  assert.match(same.text, /^## Nothing to change\n\nThe rule for the whole team already reads: content is deleted 7 days after a run ends;/);
  assert.deepEqual(same.fake.paths(), ['/DataRetention/List']);

  const routes = { '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Preview': preview(ACCOUNT, 40) };
  const earlier = await call(routes, { action: 'set', scope: 'account', keep_seconds: 7 * DAY, earlier: true });
  assert.equal(earlier.data.outcome, 'preview');
  assert.deepEqual(earlier.data.earlierRuns, { count: 40, deleted: true });

  const nothingLeft = await call({ ...routes, '/DataRetention/Preview': preview(ACCOUNT, 0) }, { action: 'set', scope: 'account', keep_seconds: 7 * DAY, earlier: true });
  assert.equal(nothingLeft.data.outcome, 'unchanged');
  assert.deepEqual(nothingLeft.data.notes, ['No finished run that it covers still holds its content.']);
});

test('a rule that changed after the summary is shown again, and nothing is saved', async () => {
  const first = await call({ '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Preview': preview(ACCOUNT, 3) }, { action: 'set', scope: 'account', keep_seconds: DAY });
  const changed = { ...ACCOUNT, keepseconds: 3600, updatedat: 150 };
  const again = await call({ '/DataRetention/List': list([changed]), '/DataRetention/Preview': preview(changed, 3) }, first.data.nextAction.arguments);
  assert.equal(again.data.outcome, 'preview');
  assert.equal(again.data.changedSinceSummary, true);
  assert.ok(again.lines.includes('## The rule changed since the summary (nothing saved)'), again.text);
  assert.equal(again.data.before.keepSeconds, 3600);
  assert.equal(again.data.nextAction.arguments.updated_at, 150);

  // Preview is read last, so the rule it names is the one the summary is about, also where List still had the one before.
  const between = await call({ '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Preview': preview(changed, 3) }, first.data.nextAction.arguments);
  assert.equal(between.data.changedSinceSummary, true, between.text);
  assert.equal(between.data.before.keepSeconds, 3600);

  // A confirm that comes from no summary is one more way to ask for the summary.
  const bare = await call({ '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Preview': preview(ACCOUNT, 3) }, { action: 'set', scope: 'account', keep_seconds: DAY, confirm: true });
  assert.equal(bare.data.outcome, 'preview');
  assert.deepEqual(bare.fake.paths(), ['/DataRetention/List', '/DataRetention/Preview']);
});

test('the summary warns when another rule already decides, and when this one decides for narrower rules', async () => {
  // A narrower rule that keeps longer than the whole wallet's changes nothing.
  const idle = await call(
    { '/DataRetention/List': list([row({ guid: 'd-acc', keepseconds: 3600 })]), '/DataRetention/Preview': preview(null, 0) },
    { action: 'set', scope: 'surface', surface: 'api', keep_seconds: DAY },
  );
  assert.deepEqual(idle.data.warnings, ['The rule for the whole team already deletes this content 1 hour after a run ends, and the shortest time wins, so this rule changes nothing while that one is there.']);

  // For an agent both rules come to the 1 day it keeps at least.
  const floor = await call(
    { '/DataRetention/List': list([row({ guid: 'd-acc', keepseconds: 3600 })]), '/UserAgent/MyAgents': AGENTS, '/DataRetention/Preview': preview(null, 0) },
    { action: 'set', scope: 'agent', agent: 'Sales Bot', keep_seconds: 60 },
  );
  assert.ok(floor.lines.includes('**After:** content is deleted 1 day after a run ends (the rule says 1 minute, and agents, Studio and the Workflow Agent keep theirs at least 1 day); the agent\'s chats after 1 day; the agent\'s activity log after 1 day'), floor.text);
  assert.deepEqual(floor.data.warnings, ['The rule for the whole team already deletes this content 1 day after a run ends, and the shortest time wins, so this rule changes nothing while that one is there.'], 'and nothing about chats and records that rule deletes already');
  // An answer that does not say how long agents keep theirs stands for the same day.
  const { agentkeepseconds: _said, ...unsaid } = list([]);
  const silent = await call(
    { '/DataRetention/List': unsaid, '/UserAgent/MyAgents': AGENTS, '/DataRetention/Preview': preview(null, 0) },
    { action: 'set', scope: 'agent', agent: 'Sales Bot', keep_seconds: 60 },
  );
  assert.match(silent.data.after.summary, /^content is deleted 1 day after a run ends \(the rule says 1 minute, /);

  // A short rule for everything also decides for a project that was to keep its content longer.
  const wide = await call(
    { '/DataRetention/List': list([row({ guid: 'd-key', scope: 'project', target: '7', targetlabel: 'Archive', keepseconds: 90 * DAY }), BOT]), '/DataRetention/Preview': preview(null, 0) },
    { action: 'set', scope: 'account', keep_seconds: 300 },
  );
  assert.ok(wide.data.warnings.includes('A narrower rule keeps content longer: the API key of project `Archive` (id `7`). The shortest time wins, so this rule decides for those runs too.'), wide.text);
  assert.ok(wide.data.warnings.includes('Soon after this change the rule also deletes what is older than 1 day in chats with agents, Studio and the Workflow Agent, from before this change too. That cannot be undone.'), wide.text);
  assert.ok(wide.data.warnings.includes('Every day the rule also deletes agents\' activity logs from more than 1 day ago, from before this change too. That cannot be undone.'), wide.text);
  assert.ok(wide.data.warnings.includes('Every day the rule also deletes the team\'s records in Wiro\'s apps from more than 7 days ago, from before this change too. That cannot be undone.'), wide.text);
});

test('the rule for all agents is a wider one for each of them, like the whole wallet\'s', async () => {
  const setFor = async (rules, args) => (await call(
    { '/DataRetention/List': list(rules), '/UserAgent/MyAgents': AGENTS, '/DataRetention/Preview': preview(null, 0) },
    { action: 'set', ...args },
  )).data.warnings;
  const agents = days => row({ guid: 'd-agents', scope: 'surface', target: 'agent', keepseconds: days * DAY });
  const one = days => ({ scope: 'agent', agent: 'Sales Bot', keep_seconds: days * DAY });

  assert.deepEqual(await setFor([agents(40)], one(60)), [
    'The rule for agents (surface `agent`) already deletes this content 40 days after a run ends, and the shortest time wins, so this rule changes nothing while that one is there.',
  ]);
  // Of two wider rules the shorter one is named.
  assert.deepEqual(await setFor([row({ keepseconds: 50 * DAY }), agents(40)], one(60)), await setFor([agents(40)], one(60)));
  // This rule is the shorter one, also for the chats and the log.
  assert.deepEqual(await setFor([agents(60), row({ keepseconds: 90 * DAY })], one(40)), [
    'Soon after this change the rule also deletes what is older than 40 days in the agent\'s chats, from before this change too. That cannot be undone.',
    'Every day the rule also deletes the agent\'s activity log from more than 40 days ago, from before this change too. That cannot be undone.',
  ]);
  assert.deepEqual(await setFor([row({ ...BOT, keepseconds: 60 * DAY }), KEY], { scope: 'surface', surface: 'agent', keep_seconds: 40 * DAY }), [
    `A narrower rule keeps content longer: agent \`Sales Bot\` (guid \`${AGENT}\`). The shortest time wins, so this rule decides for those runs too.`,
    'Soon after this change the rule also deletes what is older than 40 days in agents\' chats, from before this change too. That cannot be undone.',
    'Every day the rule also deletes agents\' activity logs from more than 40 days ago, from before this change too. That cannot be undone.',
  ]);
  // No other way in is covered by the rule for agents.
  assert.deepEqual(await setFor([agents(40)], { scope: 'surface', surface: 'studio', keep_seconds: 60 * DAY }), [
    'Soon after this change the rule also deletes what is older than 60 days in chats with Studio, from before this change too. That cannot be undone.',
  ]);
  assert.deepEqual(await setFor([], { scope: 'surface', surface: 'api', keep_seconds: 60 * DAY }), [], 'and a chat counts on one of these three ways in only');
});

test('a personal account has no team records, and a member of the team can have a rule', async () => {
  const personal = await call({ '/DataRetention/List': list([], PERSONAL), '/DataRetention/Preview': preview(null, 0) }, { action: 'set', scope: 'account', keep_seconds: DAY });
  assert.ok(personal.lines.includes('**Rule for:** the whole account'), personal.text);
  assert.ok(personal.lines.includes('**After:** content is deleted 1 day after a run ends; chats with agents, Studio and the Workflow Agent after 1 day; agents\' activity logs after 1 day'), personal.text);
  assert.doesNotMatch(personal.text, /records in Wiro/);
  assert.equal(personal.data.dashboardUrl, 'https://wiro.ai/panel/controls/data-retention?workspace=personal');

  const jane = await call(
    { '/DataRetention/List': list([]), '/Team/Member/List': MEMBERS, '/DataRetention/Preview': preview(null, 0) },
    { action: 'set', scope: 'member', member: 'jane@acme.test', keep_seconds: DAY },
  );
  assert.ok(jane.lines.includes(`**Rule for:** team member \`Jane Doe\` (user id \`${JANE}\`)`), jane.text);
  assert.deepEqual(jane.fake.bodyOf('/DataRetention/Preview'), { scope: 'member', target: JANE, keepseconds: DAY });
  assert.doesNotMatch(jane.text, /jane@acme\.test/);
});

// ---------------------------------------------------------------------------------------------------------- remove

test('a removal says what stays kept and which rule still applies, then removes by guid', async () => {
  const routes = { '/DataRetention/List': list([ACCOUNT, KEY]), '/DataRetention/Remove': { result: true, errors: [] } };
  const summary = await call(routes, { action: 'remove', scope: 'project' });
  for (const line of [
    '## Remove a Data Retention rule? (nothing changed yet)',
    '**Rule for:** the API key of project `Production` (id `48211`), the key this connection uses',
    '**It reads:** content is deleted 5 minutes after a run ends; the key\'s chats with agents, Studio and the Workflow Agent after 1 day',
    '- Once it is removed, new runs keep their content as usual, and so do runs that still wait for their time, unless another rule covers them.',
    '- The rule for the whole team still applies: content is deleted 7 days after a run ends; chats with agents, Studio and the Workflow Agent after 7 days; agents\' activity logs after 7 days; the team\'s records in Wiro\'s apps after 7 days.',
    '- The key\'s chats with agents, Studio and the Workflow Agent stay as usual too, unless another rule covers them.',
    '- Content that is deleted already cannot be brought back.',
  ]) assert.ok(summary.lines.includes(line), `missing line: ${line}\n\n${summary.text}`);
  // A key's rule covers nothing of an agent as a whole.
  assert.doesNotMatch(summary.text, /activity logs stay/);
  assert.deepEqual(summary.fake.paths(), ['/DataRetention/List']);

  const done = await call(routes, summary.data.nextAction.arguments);
  assert.equal(done.data.outcome, 'removed');
  assert.deepEqual(done.fake.bodyOf('/DataRetention/Remove'), { guid: 'd-key' });

  const gone = await call({ ...routes, '/DataRetention/Remove': { result: false, errors: [{ code: 0, message: 'Rule not found in this workspace.' }] } }, summary.data.nextAction.arguments);
  assert.equal(gone.data.outcome, 'unchanged');
  assert.match(gone.text, /it was removed already\. Nothing was changed\.$/);

  // The records that such a rule deletes by their age stay as well then.
  const records = [
    'Chats with agents, Studio and the Workflow Agent stay as usual too, unless another rule covers them.',
    'Agents\' activity logs stay as usual too, unless another rule covers them.',
    'The team\'s records in Wiro\'s apps stay as usual too, unless another rule covers them.',
    'Content that is deleted already cannot be brought back.',
  ];
  const wide = { '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Remove': { result: true, errors: [] } };
  const all = await call(wide, { action: 'remove', scope: 'account' });
  assert.deepEqual(all.data.notes.slice(1), records);
  const allDone = await call(wide, all.data.nextAction.arguments);
  assert.equal(allDone.data.outcome, 'removed');
  assert.deepEqual(allDone.data.notes.slice(1), records);

  const none = await call({ '/DataRetention/List': list([]) }, { action: 'remove', scope: 'account' });
  assert.equal(none.data.outcome, 'unchanged');
  assert.match(none.text, /There is no rule for the whole team, so there is nothing to remove\./);
});

// ------------------------------------------------------------------------------------- who may not, and what fails

test('a connection that may not change rules is told who can, and reaches no other route', async () => {
  const args = { action: 'set', scope: 'account', keep_seconds: DAY };
  const member = await call({ '/DataRetention/List': list([ACCOUNT], MEMBER) }, args);
  assert.equal(member.data.outcome, 'refused');
  assert.equal(member.text, `## Not changed\n\nOnly a team admin or the organization's owner can change this team's Data Retention rules, and this connection acts as a team member without those rights. Nothing was changed. Ask a team admin to do it, with their own connection or at ${PAGE}.`);
  assert.deepEqual(member.fake.paths(), ['/DataRetention/List']);

  const run = await call({ '/DataRetention/List': list([ACCOUNT], MEMBER, { ...CALLER, keyaccess: 'run' }) }, args);
  assert.equal(run.data.outcome, 'refused');
  assert.match(run.text, /Run Access, so it can't change Data Retention rules/);

  const read = await call({
    '/DataRetention/List': refusal(403, 'This project\'s API key has Read access: it can find models, read prices and read its own tasks and balance, but it can\'t call /DataRetention/List. A signed-in owner or admin can change the project\'s Key Access.'),
  }, args);
  assert.equal(read.data.outcome, 'refused', read.text);
  assert.match(read.text, /Read Access, so it can't change Data Retention rules/);
  assert.doesNotMatch(read.text, /DataRetention\/List/);
});

test('an older Wiro API, or an answer that is no preview, changes nothing and points to the dashboard', async () => {
  const args = { action: 'set', scope: 'account', keep_seconds: DAY };
  const older = await call({ '/DataRetention/List': NOT_FOUND_ROUTE }, args);
  assert.equal(older.result.isError, true);
  assert.equal(older.text, '## Error\n\nThis change cannot be previewed right now, so it was not made and nothing was changed. It can be made on the Data Retention page of the Wiro dashboard: https://wiro.ai/panel/controls/data-retention.');

  // Nothing is saved on a yes to a summary that could not count the earlier runs.
  for (const answer of [{ result: true, errors: [], replaces: null }, { result: true, errors: [], replaces: null, earlier: {} }, { result: true, errors: [], replaces: null, earlier: { runs: null } }]) {
    const odd = await call({ '/DataRetention/List': list([]), '/DataRetention/Preview': answer }, { ...args, confirm: true });
    assert.equal(odd.result.isError, true, JSON.stringify(answer));
    assert.match(odd.text, /cannot be previewed right now/, JSON.stringify(answer));
    assert.deepEqual(odd.fake.paths(), ['/DataRetention/List', '/DataRetention/Preview']);
  }

  const message = 'keepseconds is how long a run\'s content is kept after the run ends, in whole seconds: 0 deletes it right away, 315360000 (10 years) is the most.';
  const refused = await call({ '/DataRetention/List': list([]), '/DataRetention/Preview': { result: false, errors: [{ code: 0, message }] } }, args);
  assert.equal(refused.result.isError, true);
  assert.equal(refused.text, `## Error\n\n${message} Nothing was changed.`);
});

test('a save whose answer is lost is not known, and one Wiro refuses changed nothing', async () => {
  const routes = { '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Preview': preview(ACCOUNT, 0) };
  const summary = await call(routes, { action: 'set', scope: 'account', keep_seconds: DAY });
  const lost = await call({ ...routes, '/DataRetention/Set': refusal(502, 'Bad Gateway') }, summary.data.nextAction.arguments);
  assert.equal(lost.result.isError, true);
  assert.match(lost.text, /The outcome is not known: the rule may or may not have changed\. get_controls shows the rule as it is now, and repeating this same call is safe/);
  const capped = await call({ ...routes, '/DataRetention/Set': { result: false, errors: [{ code: 0, message: 'Too many changes to Controls in the last hour. Try again later.' }] } }, summary.data.nextAction.arguments);
  assert.equal(capped.text, '## Error\n\nToo many changes to Controls in the last hour. Try again later. Nothing was changed.');
});

test('a rule that is saved but not applied says so, and the same call saves it again', async () => {
  const half = message => ({ result: false, errors: [{ code: 0, message }], rule: null });
  const routes = { '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Preview': preview(ACCOUNT, 2) };
  const summary = await call(routes, { action: 'set', scope: 'account', keep_seconds: 30 * DAY });
  const cut = await call({ ...routes, '/DataRetention/Set': half('The rule is saved, but it could not be applied to earlier runs. Save it again.') }, summary.data.nextAction.arguments);
  assert.equal(cut.result.isError, true);
  assert.equal(cut.text, '## Error\n\nThe rule is saved, but it could not be applied to earlier runs. Save it again. Repeat this same call to do that.');

  // The rule has the new time by now, so a call without confirm has nothing to change; the confirmed one is sent again.
  const now = { ...ACCOUNT, keepseconds: 30 * DAY, updatedat: 200 };
  const later = { '/DataRetention/List': list([now]), '/DataRetention/Preview': preview(now, 2), '/DataRetention/Set': saved(now) };
  const again = await call(later, summary.data.nextAction.arguments);
  assert.equal(again.data.outcome, 'saved', again.text);
  assert.deepEqual(again.fake.bodyOf('/DataRetention/Set'), { scope: 'account', target: '', keepseconds: 30 * DAY, earlier: false });
  assert.equal((await call(later, { action: 'set', scope: 'account', keep_seconds: 30 * DAY })).data.outcome, 'unchanged');
  // Earlier runs go only after a summary of their own, also in a repeat.
  assert.equal((await call(later, { ...summary.data.nextAction.arguments, earlier: true })).data.outcome, 'preview');

  const removal = await call({ '/DataRetention/List': list([ACCOUNT]) }, { action: 'remove', rule_guid: 'd-acc' });
  const text = 'The rule is removed, but it could not be taken off the runs that still wait for their time. Set the rule again and remove it once more.';
  const left = await call({ '/DataRetention/List': list([ACCOUNT]), '/DataRetention/Remove': half(text) }, removal.data.nextAction.arguments);
  assert.equal(left.text, `## Error\n\n${text}`);
});

// ------------------------------------------------------------------------------------------------------- arguments

test('manage_data_retention refuses arguments that do not fit together before any call', async () => {
  const fake = fakeClient({});
  await withClient(fake, async client => {
    for (const [args, expected] of [
      [{ action: 'set', scope: 'account' }, /set needs keep_seconds: how long the content is kept after a run ends, in seconds, 0 for right away\. Ask the user when they named no time\. Nothing was changed\./],
      [{ action: 'set', keep_seconds: 60 }, /Name the rule: scope with its target \(member, project, surface or agent\), or rule_guid from get_controls\./],
      [{ action: 'remove', scope: 'account', keep_seconds: 60 }, /remove deletes the rule and takes no keep_seconds or earlier\./],
      [{ action: 'remove', rule_guid: 'd-1', earlier: true }, /remove deletes the rule and takes no keep_seconds or earlier\./],
      [{ action: 'set', scope: 'account', keep_seconds: -1 }, /keep_seconds/],
      [{ action: 'set', scope: 'account', keep_seconds: 1.5 }, /keep_seconds/],
      [{ action: 'set', scope: 'account', keep_seconds: 315_360_001 }, /keep_seconds/],
      [{ action: 'set', scope: 'group', keep_seconds: 60 }, /scope/],
      [{ action: 'update', scope: 'account', keep_seconds: 60 }, /action/],
      [{ action: 'set', scope: 'surface', keep_seconds: 60 }, /surface/],
      // A wrong name is answered with the right one, and with the unit.
      [{ action: 'set', scope: 'account', days: 7 }, /`days` \(use `keep_seconds`\).* keep_seconds is in seconds: a day is 86400\./],
      [{ action: 'set', scope: 'account', keep_seconds: 60, retroactive: true }, /`retroactive` \(use `earlier`\)/],
      [{ action: 'remove', guid: 'd-1' }, /`guid` \(use `rule_guid`\)/],
    ]) {
      const result = await client.callTool({ name: 'manage_data_retention', arguments: args });
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(result.content[0].text, expected, JSON.stringify(args));
    }
    assert.deepEqual(fake.calls, []);
  });
});

test('the tool says when earlier runs go, and nothing here promises more than the setting does', async () => {
  await withClient(fakeClient({}), async client => {
    const { tools } = await client.listTools();
    const tool = tools.find(candidate => candidate.name === 'manage_data_retention');
    assert.match(tool.description, /Every rule that applies to a run counts and the shortest time wins/);
    assert.match(tool.description, /Without `confirm: true` it returns a change summary/);
    assert.match(tool.inputSchema.properties.earlier.description, /Only when the user asked for earlier runs too: left out, they stay as they are\./);
    assert.match(tool.inputSchema.properties.keep_seconds.description, /0 is right away, about half a minute\./);
    const texts = [
      ...tools.map(candidate => [candidate.name, JSON.stringify(candidate)]),
      ...Object.entries(PLAYBOOKS).map(([topic, text]) => [`playbook ${topic}`, text]),
    ];
    for (const [label, text] of texts) {
      assert.doesNotMatch(text, /zero[\s-]+data/i, label);
      assert.doesNotMatch(text, /backup/i, label);
    }
  });
  const guide = PLAYBOOKS.controls;
  for (const pattern of [
    /Files that were uploaded and used in a run go too, also from Uploaded Files/,
    /uploaded files that no run ever used/,
    /Any other whole number of seconds up to 315360000 \(ten years\) works too/,
    /An LLM turn that ended with tool calls waits for the turn that answers them, an hour at most, and the turns before it wait with it\./,
    /`earlier` true also deletes the content of finished runs it covers, each once its time is up\. Set it only when the user asked for earlier runs too/,
    /Agents, Studio and the Workflow Agent keep their chats and the content of their runs at least 1 day/,
    /A model's provider, such as OpenAI or Google, keeps its own copy by its own rules\./,
  ]) assert.match(guide, pattern);
  for (const topic of ['getting-started', 'models', 'workflows', 'studio', 'agents', 'billing']) assert.match(PLAYBOOKS[topic], /Data Retention rule/, topic);
});
