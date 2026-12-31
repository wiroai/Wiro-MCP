import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TaskPollingError, WiroApiError, WiroClient } from '../dist/client.js';
import { createMcpServer } from '../dist/server.js';
import { errorText } from '../dist/utils/api.js';
import { keyAccessRefusal } from '../dist/utils/key-access.js';

// Key Access: a project's API key has Full, Run or Read Access, set on the project's page by someone signed in to
// wiro.ai. Wiro refuses any other call of a Run or Read Access key with HTTP 403 and one sentence, and a newer Wiro
// API names the level (caller.keyaccess) and the workspace in its lists. An older API sends none of it, and then
// every tool answers exactly as before.

const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const linesOf = result => textOf(result).split('\n');

const TEAM = '0d9aade4-d31b-4b97-88f3-a90482f080ea';
const MONTH_START = 1793491200; // 2026-11-01T00:00:00Z
const MONTH_END = 1796083200; // 2026-12-01T00:00:00Z
const SPEND_LIMITS_PAGE = `https://wiro.ai/panel/controls/spend-limits?workspace=${TEAM}`;
const MODEL_ACCESS_PAGE = `https://wiro.ai/panel/controls/model-access?workspace=${TEAM}`;
const DATA_RETENTION_PAGE = `https://wiro.ai/panel/controls/data-retention?workspace=${TEAM}`;
const PII_PROTECTION_PAGE = `https://wiro.ai/panel/controls/pii-protection?workspace=${TEAM}`;
const DATA_STORAGE_PAGE = `https://wiro.ai/panel/controls/data-storage?workspace=${TEAM}`;
const OWN_KEY = 'own-key-never-shown';

// Wiro's four sentences, with the endpoint as the path without /v1.
const RUN_CALL = endpoint => `This project's API key has Run access: it can find and run models and track its tasks, but it can't call ${endpoint}. A signed-in owner or admin can change the project's Key Access.`;
const READ_CALL = endpoint => `This project's API key has Read access: it can find models, read prices and read its own tasks and balance, but it can't call ${endpoint}. A signed-in owner or admin can change the project's Key Access.`;
const RUN_SEND = name => `This project's API key has Run access, so it can't send ${name}. A signed-in owner or admin can change the project's Key Access.`;
const RUN_ZIP = 'This project\'s API key has Run access, so it can\'t upload a zip archive: upload its files one by one. A signed-in owner or admin can change the project\'s Key Access.';

const refusalBody = message => JSON.stringify({ result: false, errors: [{ code: 0, message }] });
const refusedWith = message => () => { throw new WiroApiError(403, refusalBody(message)); };

const RUN_LINE = '**Key Access:** Run Access: this project\'s API key can find and run models and workflows and track its tasks. It can\'t use agents or Studio, edit workflows, read transactions or change settings.';
const READ_LINE = '**Key Access:** Read Access: this project\'s API key can find models, read prices and saved workflows, and read its own tasks and balance. It can\'t run or change anything.';
const CHANGER = 'Only someone signed in to wiro.ai can change the project\'s Key Access.';

const CATEGORIES = [
  ['image', 'Image Generation'], ['video', 'Video Generation'], ['audio', 'Audio & Speech'], ['music', 'Music Generation'],
  ['3d', '3D Generation'], ['llm', 'LLM & Chat'], ['utilities', 'Utilities'],
].map(([category, label]) => ({ category, label, values: [`${category}-value`] }));

const limitRow = fields => ({
  guid: 'l-1', scope: 'account', target: '', period: 'month', amountusd: 500, alertpct: 80,
  periodstart: MONTH_START, resetsat: MONTH_END, createdat: 100, updatedat: 100, targetlabel: null, spentusd: 248.7,
  ...fields,
});
const ruleRow = fields => ({
  guid: 'r-1', scope: 'account', target: '', access: 'allow', categories: [], models: [],
  createdat: 100, updatedat: 100, targetlabel: null,
  ...fields,
});
const category = (key, access) => ({ category: key, label: CATEGORIES.find(entry => entry.category === key).label, access });

const MEMBER = { type: 'team', teamguid: TEAM, canmanage: false };
const PERSONAL = { type: 'personal', teamguid: null, canmanage: true };
const CALLER = { surface: 'mcp', projectid: '48211' };
// A Run Access key in the team: Wiro says it cannot change the controls, whatever its creator's role.
const RUN_WORKSPACE = { type: 'team', teamguid: TEAM, canmanage: false };
const RUN_CALLER = { ...CALLER, keyaccess: 'run' };

const limitList = (limits, workspace, caller) => ({ result: true, errors: [], limits, workspace, ...(caller ? { caller } : {}) });
const ruleList = (rules, workspace, caller) => ({ result: true, errors: [], rules, categories: CATEGORIES, workspace, ...(caller ? { caller } : {}) });

const ORGS = role => ({ result: true, errors: [], organizations: [{ guid: 'org-1', name: 'Acme Inc', owneruuid: 'org-owner', teams: [{ guid: TEAM, name: 'Acme', role }] }] });
const TEAM_WALLET_ROWS = [{ symbol: 'USD', uuid: TEAM, amount: '50', giftedamount: '2', storeamount: '0' }];
const PERSONAL_WALLET_ROWS = [{ symbol: 'USD', uuid: 'user-uuid-1', amount: '5', giftedamount: '0', storeamount: '0' }];
// What a newer Wiro API adds to Wallet/List for the caller's own wallet.
const teamWallet = (role, keyaccess) => ({
  result: true,
  errors: [],
  wallet: TEAM_WALLET_ROWS,
  workspace: { type: 'team', teamguid: TEAM, teamname: 'Acme', organizationname: 'Acme Inc', role },
  caller: { projectid: '48211', keyaccess },
});
const personalWallet = keyaccess => ({
  result: true,
  errors: [],
  wallet: PERSONAL_WALLET_ROWS,
  workspace: { type: 'personal', teamguid: null, teamname: null, organizationname: null, role: null },
  caller: { projectid: '48211', keyaccess },
});

const ACCOUNT_RULE = ruleRow({ guid: 'r-acc', categories: [category('llm', 'block')] });
const KEY_RULE = ruleRow({ guid: 'r-key', scope: 'project', target: '48211', targetlabel: 'Production', access: 'block', categories: [category('image', 'allow')] });
const DECISIONS = [
  { rule: ACCOUNT_RULE, access: 'block', by: 'category', category: 'llm' },
  { rule: KEY_RULE, access: 'block', by: 'default', category: null },
];
const checkAnswer = decisions => ({ result: true, errors: [], check: { model: 'openai/gpt-6-2-astra', categories: ['llm'], allowed: false, message: 'Blocked by a rule.', rules: decisions } });

function runningDetail() {
  return {
    result: true,
    errors: [],
    total: '1',
    tasklist: [{
      id: '123', socketaccesstoken: 'task-token', parameters: {}, status: 'task_start', pexit: '', debugoutput: '',
      starttime: '', endtime: '', elapsedseconds: '3', totalcost: '0', outputs: [],
    }],
  };
}

function fakeClient(routes, methods = {}) {
  const calls = [];
  const handle = async (path, body) => {
    calls.push({ path, body });
    const route = routes[path];
    if (route === undefined) throw new Error(`Unexpected call to ${path}`);
    return typeof route === 'function' ? route(body) : structuredClone(route);
  };
  return {
    calls,
    paths: () => calls.map(call => call.path),
    post: async (path, body) => handle(path, body),
    postForm: async (path, form) => handle(path, form),
    isOwnApiKey: value => value === OWN_KEY,
    ...methods,
  };
}

async function withClient(fake, callback, options) {
  const server = createMcpServer({ authType: 'apikey-only', ...fake }, options);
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

function assertNoRawAnswer(result) {
  const text = textOf(result);
  assert.doesNotMatch(text, /\{"|Wiro API error|could not be read|Try again in a moment/, text);
}

// ------------------------------------------------------------------------------------------------------------- (a)

test('a Key Access refusal reads as Wiro\'s sentence in the error message, and nothing else of the answer', { concurrency: false }, async () => {
  const sentence = RUN_CALL('/Organization/List');
  const body = refusalBody(sentence);
  const error = new WiroApiError(403, body);
  assert.equal(error.message, `Wiro API error 403: ${sentence}`);
  assert.equal(error.responseBody, body);
  assert.equal(errorText(error), sentence);
  assert.deepEqual(keyAccessRefusal(error), { level: 'run', sentence });

  // Through the client, as Wiro answers it.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { status: 403, headers: { 'Content-Type': 'application/json' } });
  try {
    await assert.rejects(new WiroClient('api-key').post('/Organization/List', {}), thrown => {
      assert.ok(thrown instanceof WiroApiError);
      assert.equal(thrown.status, 403);
      assert.equal(thrown.message, `Wiro API error 403: ${sentence}`);
      assert.equal(thrown.responseBody, body);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  // The other three forms, each shown as it comes.
  for (const [message, level] of [[READ_CALL('/SpendLimit/List'), 'read'], [RUN_SEND('folderid'), 'run'], [RUN_ZIP, 'run']]) {
    const refusal = new WiroApiError(403, refusalBody(message));
    assert.equal(refusal.message, `Wiro API error 403: ${message}`);
    assert.equal(errorText(refusal), message);
    assert.deepEqual(keyAccessRefusal(refusal), { level, sentence: message });
  }

  // A message that starts like a refusal but has no known form gets this server's own sentence, so no other text of
  // the answer reaches a tool's message.
  const odd = new WiroApiError(403, refusalBody('This project\'s API key has Read access: key-1234-secret cannot call it.'));
  assert.equal(errorText(odd), `This project's API key has Read Access, so it can't make this call. ${CHANGER}`);
  assert.doesNotMatch(errorText(odd), /key-1234-secret/);

  // Other refusals, statuses and bodies are no Key Access refusal and read as before.
  assert.equal(keyAccessRefusal(new WiroApiError(403, refusalBody('Forbidden for this team.'))), undefined);
  assert.equal(keyAccessRefusal(new WiroApiError(401, body)), undefined);
  assert.equal(keyAccessRefusal(new WiroApiError(403, 'Forbidden')), undefined);
  assert.equal(new WiroApiError(403, 'Forbidden').message, 'Wiro API error 403: Forbidden');
  assert.equal(new WiroApiError(403, '{"result":false}').message, 'Wiro API error 403: {"result":false}');
  assert.equal(new WiroApiError(403, '{"result":fal').message, 'Wiro API error 403: the answer could not be read');

  // A task wait that a refusal ended counts by it.
  const ended = new TaskPollingError('Task status request failed with HTTP 403', runningDetail(), error);
  assert.deepEqual(keyAccessRefusal(ended), { level: 'run', sentence });
  assert.equal(keyAccessRefusal(new TaskPollingError('Task status request failed with HTTP 403', runningDetail(), new WiroApiError(403, 'Forbidden'))), undefined);
});

// ------------------------------------------------------------------------------------------------------------- (b)

test('get_account with a Run Access key names the team from Wallet/List and gives the Key Access, with no team reads', async () => {
  const fake = fakeClient({
    '/Wallet/List': teamWallet('member', 'run'),
    '/SpendLimit/List': limitList([limitRow()], RUN_WORKSPACE, RUN_CALLER),
    '/Organization/List': refusedWith(RUN_CALL('/Organization/List')),
    '/Team/List': refusedWith(RUN_CALL('/Team/List')),
    '/Wallet/TransactionList': refusedWith(RUN_CALL('/Wallet/TransactionList')),
  });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: { recent_transactions: 5 } });
    assert.notEqual(result.isError, true, textOf(result));
    const lines = linesOf(result);
    assert.deepEqual(lines.slice(0, 6), [
      '## Wiro account',
      '',
      '**Workspace:** team `Acme` (`Acme Inc`)',
      '**Role in this team:** member',
      RUN_LINE,
      '**Balance:** $52',
    ], textOf(result));
    for (const line of [
      '- Monthly limit for the whole wallet: $248.7 of $500 (resets 2026-12-01T00:00:00.000Z)',
      `This project's API key has Run Access, so it can't change Spend Limits, Model Access, Data Retention, PII Protection and Data Storage rules. ${CHANGER} get_controls shows them all.`,
      'This project\'s API key has Run Access, so it can\'t see the wallet\'s transactions.',
    ]) assert.ok(lines.includes(line), `missing line: ${line}\n\n${textOf(result)}`);
    assertNoRawAnswer(result);
    assert.deepEqual(result.structuredContent.workspace, { kind: 'team', teamName: 'Acme', organizationName: 'Acme Inc', role: 'member' });
    assert.equal(result.structuredContent.keyAccess, 'run');
    assert.deepEqual(result.structuredContent.controls, { canManage: false });
    assert.equal(result.structuredContent.transactionsError, 'This project\'s API key has Run Access, so it can\'t see the wallet\'s transactions.');
    assert.equal(result.structuredContent.spendLimits.length, 1);
    // Wallet/List named the workspace, so the teams were not read.
    assert.deepEqual(fake.paths(), ['/Wallet/List', '/SpendLimit/List', '/Wallet/TransactionList']);
  });

  // A personal project's Run Access key: no team, the same Key Access line.
  const personal = fakeClient({
    '/Wallet/List': personalWallet('run'),
    '/SpendLimit/List': limitList([], { type: 'personal', teamguid: null, canmanage: false }, RUN_CALLER),
  });
  await withClient(personal, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: {} });
    assert.deepEqual(result.structuredContent.workspace, { kind: 'personal' });
    assert.equal(linesOf(result)[3], RUN_LINE, textOf(result));
    assert.deepEqual(personal.paths(), ['/Wallet/List', '/SpendLimit/List']);
  });

  // A Full Access key gets its line, and today's text for who changes the controls.
  const full = fakeClient({
    '/Wallet/List': teamWallet('admin', 'full'),
    '/SpendLimit/List': limitList([], { type: 'team', teamguid: TEAM, canmanage: true }, { ...CALLER, keyaccess: 'full' }),
  });
  await withClient(full, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: {} });
    const lines = linesOf(result);
    assert.equal(lines[4], '**Key Access:** Full Access: this project\'s API key can do everything an API key can.', textOf(result));
    assert.ok(lines.includes('This connection can change them with manage_spend_limit, manage_model_access, manage_data_retention, manage_pii_protection and manage_data_storage, after a change summary; get_controls shows the rules and what each limit used.'), textOf(result));
    // A Full Access key keeps today's structured answer: no keyAccess field.
    assert.equal('keyAccess' in result.structuredContent, false);
    assert.deepEqual(full.paths(), ['/Wallet/List', '/SpendLimit/List']);
  });
});

// ------------------------------------------------------------------------------------------------------------- (c)

test('get_account with a Read Access key says in plain lines that it cannot see the spend limits or the transactions', async () => {
  const fake = fakeClient({
    '/Wallet/List': personalWallet('read'),
    '/SpendLimit/List': refusedWith(READ_CALL('/SpendLimit/List')),
    '/Wallet/TransactionList': refusedWith(READ_CALL('/Wallet/TransactionList')),
  });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: { recent_transactions: 5 } });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(textOf(result), [
      '## Wiro account',
      '',
      '**Workspace:** personal',
      READ_LINE,
      '**Balance:** $5',
      '- Deposits: $5',
      '',
      'This project\'s API key has Read Access, so it can\'t see spend limits.',
      '',
      'A used-up spend limit refuses new work (error code 93) even when the wallet has money, and a Model Access rule can block a model (error code 92). A Data Retention rule can delete the content of a run some time after it ends, a PII Protection rule can hide personal data from text models, and a Data Storage rule can store files in Istanbul or copy them to a storage of your own.',
      `This project's API key has Read Access, so it can't change Spend Limits, Model Access, Data Retention, PII Protection and Data Storage rules. ${CHANGER}`,
      '',
      'This project\'s API key has Read Access, so it can\'t see the wallet\'s transactions.',
    ].join('\n'));
    assert.equal(result.structuredContent.keyAccess, 'read');
    assert.equal(result.structuredContent.spendLimitsError, 'This project\'s API key has Read Access, so it can\'t see spend limits.');
    assert.equal(result.structuredContent.transactionsError, 'This project\'s API key has Read Access, so it can\'t see the wallet\'s transactions.');
    assert.deepEqual(result.structuredContent.controls, { canManage: false });
    assert.equal(result.structuredContent.spendLimits, undefined);
  });

  // Wallet/List without the new fields: the refusal alone names the level.
  const older = fakeClient({
    '/Wallet/List': { result: true, errors: [], wallet: PERSONAL_WALLET_ROWS },
    '/Organization/List': refusedWith(READ_CALL('/Organization/List')),
    '/SpendLimit/List': refusedWith(READ_CALL('/SpendLimit/List')),
  });
  await withClient(older, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: {} });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(result.structuredContent.keyAccess, 'read');
    assert.ok(linesOf(result).includes(READ_LINE), textOf(result));
    assert.ok(linesOf(result).includes('This project\'s API key has Read Access, so it can\'t see spend limits.'), textOf(result));
    assertNoRawAnswer(result);
  });
});

// ------------------------------------------------------------------------------------------------------------- (d)

test('get_controls with a Read Access key answers cleanly, with the workspace from Wallet/List and the dashboard links', async () => {
  const fake = fakeClient({
    '/SpendLimit/List': refusedWith(READ_CALL('/SpendLimit/List')),
    '/ModelAccess/List': refusedWith(READ_CALL('/ModelAccess/List')),
    '/DataRetention/List': refusedWith(READ_CALL('/DataRetention/List')),
    '/PiiProtection/List': refusedWith(READ_CALL('/PiiProtection/List')),
    '/DataStorage/List': refusedWith(READ_CALL('/DataStorage/List')),
    '/Organization/List': refusedWith(READ_CALL('/Organization/List')),
    '/Wallet/List': teamWallet('admin', 'read'),
    '/SpendLimit/Usage': refusedWith(READ_CALL('/SpendLimit/Usage')),
    '/Team/Member/List': refusedWith(READ_CALL('/Team/Member/List')),
  });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'get_controls', arguments: { usage: 'month', members: true } });
    assert.notEqual(result.isError, true, textOf(result));
    const lines = linesOf(result);
    assert.deepEqual(lines.slice(0, 5), [
      '## Controls of this workspace',
      '',
      '**Workspace:** team `Acme` (`Acme Inc`); this connection acts as a team admin',
      READ_LINE,
      `**Changes:** this project's API key has Read Access, so it can't read or change Spend Limits, Model Access, Data Retention, PII Protection and Data Storage rules. ${CHANGER}`,
    ], textOf(result));
    for (const line of [
      'This project\'s API key has Read Access, so it can\'t see spend limits.',
      'This project\'s API key has Read Access, so it can\'t see Model Access rules.',
      'This project\'s API key has Read Access, so it can\'t see Data Retention rules.',
      'This project\'s API key has Read Access, so it can\'t see PII Protection rules.',
      'This project\'s API key has Read Access, so it can\'t see Data Storage rules.',
      'This project\'s API key has Read Access, so it can\'t see the spending.',
      'This project\'s API key has Read Access, so it can\'t list the team\'s members. Name members by user id; a limit or a rule names its member\'s user id.',
      `Dashboard: ${SPEND_LIMITS_PAGE}, ${MODEL_ACCESS_PAGE}, ${DATA_RETENTION_PAGE}, ${PII_PROTECTION_PAGE} and ${DATA_STORAGE_PAGE}`,
    ]) assert.ok(lines.includes(line), `missing line: ${line}\n\n${textOf(result)}`);
    assertNoRawAnswer(result);
    const data = result.structuredContent;
    assert.deepEqual(data.workspace, { kind: 'team', teamGuid: TEAM, teamName: 'Acme', organizationName: 'Acme Inc', role: 'admin', canManage: false });
    assert.equal(data.keyAccess, 'read');
    assert.equal(data.spendLimits, undefined);
    assert.equal(data.modelAccessRules, undefined);
    assert.equal(data.spendLimitsError, 'This project\'s API key has Read Access, so it can\'t see spend limits.');
    assert.equal(data.modelAccessError, 'This project\'s API key has Read Access, so it can\'t see Model Access rules.');
    assert.equal(data.dataRetentionError, 'This project\'s API key has Read Access, so it can\'t see Data Retention rules.');
    assert.equal(data.piiProtectionError, 'This project\'s API key has Read Access, so it can\'t see PII Protection rules.');
    assert.equal(data.dataStorageError, 'This project\'s API key has Read Access, so it can\'t see Data Storage rules.');
    assert.equal(data.usageError, 'This project\'s API key has Read Access, so it can\'t see the spending.');
    assert.deepEqual(data.dashboard, { spendLimits: SPEND_LIMITS_PAGE, modelAccess: MODEL_ACCESS_PAGE });
  });
});

test('get_controls with a Run Access key in a team names the team from Wallet/List and says its members cannot be listed', async () => {
  const fake = fakeClient({
    '/SpendLimit/List': limitList([limitRow({ guid: 'l-acc' })], RUN_WORKSPACE, RUN_CALLER),
    '/ModelAccess/List': ruleList([], RUN_WORKSPACE, RUN_CALLER),
    '/DataRetention/List': ruleList([], RUN_WORKSPACE, RUN_CALLER),
    '/PiiProtection/List': ruleList([], RUN_WORKSPACE, RUN_CALLER),
    '/DataStorage/List': { ...ruleList([], RUN_WORKSPACE, RUN_CALLER), storages: [{ guid: 's-1', kind: 's3', name: 'Archive', state: 'ok' }] },
    '/Organization/List': refusedWith(RUN_CALL('/Organization/List')),
    '/Wallet/List': teamWallet('member', 'run'),
    '/Team/Member/List': refusedWith(RUN_CALL('/Team/Member/List')),
  });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'get_controls', arguments: { members: true } });
    assert.notEqual(result.isError, true, textOf(result));
    const lines = linesOf(result);
    assert.deepEqual(lines.slice(0, 6), [
      '## Controls of this workspace',
      '',
      '**Workspace:** team `Acme` (`Acme Inc`); this connection acts as a team member',
      RUN_LINE,
      `**Changes:** this project's API key has Run Access, so it can't change Spend Limits, Model Access, Data Retention, PII Protection and Data Storage rules. ${CHANGER}`,
      '**This connection\'s runs count as:** surface `mcp` (the hosted MCP server at mcp.wiro.ai, and this server when you run it yourself), with the API key of project id `48211`',
    ], textOf(result));
    assert.ok(lines.includes('This project\'s API key has Run Access, so it can\'t list the team\'s members. Name members by user id; a limit or a rule names its member\'s user id.'), textOf(result));
    assertNoRawAnswer(result);
    const data = result.structuredContent;
    assert.deepEqual(data.workspace, { kind: 'team', teamGuid: TEAM, teamName: 'Acme', organizationName: 'Acme Inc', role: 'member', canManage: false });
    assert.deepEqual(data.caller, { surface: 'mcp', projectId: '48211' });
    assert.equal(data.keyAccess, 'run');
    assert.equal(data.spendLimits.length, 1);
    assert.deepEqual(data.modelAccessRules, []);
    assert.deepEqual(data.dataRetentionRules, []);
    assert.deepEqual(data.piiProtectionRules, []);
    assert.deepEqual(data.dataStorageRules, []);
    assert.deepEqual(data.storages, [{ guid: 's-1', name: 'Archive', kind: 's3', state: 'ok' }]);
  });
});

test('check_model_access with a Read Access key refuses in one sentence, and a Run Access key is told who changes the rules', async () => {
  const read = fakeClient({ '/ModelAccess/List': refusedWith(READ_CALL('/ModelAccess/List')) });
  await withClient(read, async client => {
    const result = await client.callTool({ name: 'check_model_access', arguments: { model: 'openai/gpt-6-2-astra' } });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), `## Error\n\nThis project's API key has Read Access, so it can't check Model Access rules. ${CHANGER}`);
    assert.deepEqual(read.paths(), ['/ModelAccess/List']);
  });

  const run = fakeClient({
    '/ModelAccess/List': ruleList([ACCOUNT_RULE, KEY_RULE], RUN_WORKSPACE, RUN_CALLER),
    '/ModelAccess/Check': checkAnswer(DECISIONS),
  });
  await withClient(run, async client => {
    const result = await client.callTool({ name: 'check_model_access', arguments: { model: 'openai/gpt-6-2-astra' } });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(result.structuredContent.canManage, false);
    assert.equal(result.structuredContent.nextAction, undefined);
    assert.ok(linesOf(result).includes(`This project's API key has Run Access, so it can't change the rules. ${CHANGER} Model Access page: ${MODEL_ACCESS_PAGE}. Or the user can pick another model.`), textOf(result));
  });
});

// ------------------------------------------------------------------------------------------------------------- (e)

test('the manage tools tell a Run Access key that it cannot change controls, and change nothing', async () => {
  const limits = fakeClient({ '/SpendLimit/List': limitList([limitRow({ guid: 'l-acc' })], RUN_WORKSPACE, RUN_CALLER) });
  await withClient(limits, async client => {
    for (const args of [
      { action: 'set', scope: 'account', amount_usd: 900 },
      { action: 'remove', limit_guid: 'l-acc' },
      { action: 'set', scope: 'account', amount_usd: 900, confirm: true, updated_at: 100 },
    ]) {
      const result = await client.callTool({ name: 'manage_spend_limit', arguments: args });
      assert.notEqual(result.isError, true, textOf(result));
      assert.equal(textOf(result), `## Not changed\n\nThis project's API key has Run Access, so it can't change spend limits. Nothing was changed. ${CHANGER} Spend Limits page: ${SPEND_LIMITS_PAGE}.`);
      assert.equal(result.structuredContent.outcome, 'refused');
      assert.equal(result.structuredContent.nextAction, undefined);
      assert.deepEqual(result.structuredContent.workspace, { kind: 'team', canManage: false });
    }
    assert.deepEqual([...new Set(limits.paths())], ['/SpendLimit/List']);
  });

  const rules = fakeClient({ '/ModelAccess/List': ruleList([], RUN_WORKSPACE, RUN_CALLER) });
  await withClient(rules, async client => {
    const result = await client.callTool({ name: 'manage_model_access', arguments: { action: 'update', scope: 'account', categories: [{ category: 'video', access: 'block' }] } });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(textOf(result), `## Not changed\n\nThis project's API key has Run Access, so it can't change Model Access rules. Nothing was changed. ${CHANGER} Model Access page: ${MODEL_ACCESS_PAGE}.`);
    assert.equal(result.structuredContent.outcome, 'refused');
    assert.deepEqual(rules.paths(), ['/ModelAccess/List']);
  });

  // A Read Access key may not even read them: the same answer, and the page of whichever workspace the browser is on.
  const read = fakeClient({
    '/SpendLimit/List': refusedWith(READ_CALL('/SpendLimit/List')),
    '/ModelAccess/List': refusedWith(READ_CALL('/ModelAccess/List')),
  });
  await withClient(read, async client => {
    const limit = await client.callTool({ name: 'manage_spend_limit', arguments: { action: 'set', scope: 'account', amount_usd: 900 } });
    assert.notEqual(limit.isError, true, textOf(limit));
    assert.equal(textOf(limit), `## Not changed\n\nThis project's API key has Read Access, so it can't change spend limits. Nothing was changed. ${CHANGER} Spend Limits page: https://wiro.ai/panel/controls/spend-limits.`);
    assert.deepEqual(limit.structuredContent.workspace, { kind: 'unknown', canManage: false });
    const rule = await client.callTool({ name: 'manage_model_access', arguments: { action: 'remove', scope: 'account' } });
    assert.equal(textOf(rule), `## Not changed\n\nThis project's API key has Read Access, so it can't change Model Access rules. Nothing was changed. ${CHANGER} Model Access page: https://wiro.ai/panel/controls/model-access.`);
    assert.deepEqual(read.paths(), ['/SpendLimit/List', '/ModelAccess/List']);
  });

  // Should Wiro refuse the change summary itself, its sentence shows once, with no advice to try again.
  const preview = fakeClient({
    '/SpendLimit/List': limitList([], PERSONAL, CALLER),
    '/SpendLimit/Preview': refusedWith(RUN_CALL('/SpendLimit/Preview')),
  });
  await withClient(preview, async client => {
    const result = await client.callTool({ name: 'manage_spend_limit', arguments: { action: 'set', scope: 'account', amount_usd: 900 } });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), `## Error\n\n${RUN_CALL('/SpendLimit/Preview')} Nothing was changed.`);
    assert.equal(preview.paths().includes('/SpendLimit/Set'), false);
  });
});

// ------------------------------------------------------------------------------------------------------------- (f)

test('wait_for_task stops on a Key Access refusal with Wiro\'s sentence and no advice to retry', async () => {
  const sentence = READ_CALL('/Task/Detail');
  const refusal = () => new TaskPollingError('Task status request failed with HTTP 403', runningDetail(), new WiroApiError(403, refusalBody(sentence)));
  const fake = fakeClient({}, {
    waitForTask: async () => { throw refusal(); },
    getTask: async () => { throw new WiroApiError(403, refusalBody(sentence)); },
  });
  await withClient(fake, async client => {
    const byId = await client.callTool({ name: 'wait_for_task', arguments: { taskid: '123', timeout_seconds: 10 } });
    assert.equal(byId.isError, true);
    assert.equal(textOf(byId), `## Task Status Error\n\n**Task ID:** 123\n\n${sentence}`);

    const byToken = await client.callTool({ name: 'wait_for_task', arguments: { tasktoken: 'task-token', timeout_seconds: 10 } });
    assert.equal(textOf(byToken), `## Task Status Error\n\n**Task Token:** task-token\n\n${sentence}`);
    assert.doesNotMatch(textOf(byToken), /Retry|Try again|HTTP 403/);

    const read = await client.callTool({ name: 'get_task', arguments: { taskid: '123' } });
    assert.equal(read.isError, true);
    assert.match(textOf(read), new RegExp(`${sentence.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    assert.doesNotMatch(textOf(read), /\{"|Wiro API error/);
  });
});

test('run_model and resume_workflow_run do not tell the caller to wait when the Key Access refuses the status read', async () => {
  const sentence = RUN_CALL('/Task/Detail');
  const fake = fakeClient({}, {
    runModel: async () => ({ result: true, errors: [], taskid: '123', socketaccesstoken: 'task-token' }),
    waitForTask: async () => {
      throw new TaskPollingError('Task status request failed with HTTP 403', runningDetail(), new WiroApiError(403, refusalBody(sentence)));
    },
  });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'run_model', arguments: { model: 'owner/model', params: { prompt: 'a fox' } } });
    assert.notEqual(result.isError, true, textOf(result));
    const text = textOf(result);
    assert.ok(text.includes(sentence), text);
    assert.match(text, /The task is still active and may still be billed when it completes\./);
    assert.match(text, /This connection cannot read its status, so do not wait for it here\. Do not call `run_model` again\./);
    assert.doesNotMatch(text, /Call `wait_for_task`/);
    assert.equal(result.structuredContent.nextAction, undefined);
    assert.equal(result.structuredContent.error, sentence);
    assert.equal(result.structuredContent.task.id, '123');
  });

  const runSentence = RUN_CALL('/Workflow/RunDetail');
  const workflow = fakeClient({
    '/Workflow/RunResume': { result: true, errors: [] },
    '/Workflow/RunDetail': refusedWith(runSentence),
  });
  await withClient(workflow, async client => {
    const result = await client.callTool({ name: 'resume_workflow_run', arguments: { workflowtoken: 'wf-token', wait_seconds: 5 } });
    assert.notEqual(result.isError, true, textOf(result));
    const text = textOf(result);
    assert.ok(text.includes(runSentence), text);
    assert.match(text, /so do not wait for it here\. Do not resume it again\./);
    assert.doesNotMatch(text, /Call `wait_for_workflow_run`/);
    assert.equal(result.structuredContent.run.status, 'running');
    assert.equal(result.structuredContent.nextAction, undefined);
  });
});

// ----------------------------------------------------------------------------------------------------- agent tools

// A Run or Read Access key may call no agent or Studio endpoint, so the session list that delete_agent_session reads
// first is refused, and so would the deletion be: the refusal is the answer, not a deletion to confirm.
test('delete_agent_session gives the Key Access refusal on its first call instead of asking to confirm a deletion', async () => {
  const agents = [
    ['studio', '/Studio/Message/Sessions', '/Studio/Message/ClearSession', ['s1', 'default']],
    ['workflow-agent', '/StudioWorkflow/Message/Sessions', '/StudioWorkflow/Message/DeleteSession', ['s1']],
    ['agent-guid-1', '/UserAgent/Message/Sessions', '/UserAgent/Message/DeleteSession', ['s1', 'default']],
  ];
  for (const [agent, sessions, remove, names] of agents) {
    for (const [refused, call] of [[RUN_CALL, 'run'], [READ_CALL, 'read']]) {
      const fake = fakeClient({ [sessions]: refusedWith(refused(sessions)), [remove]: refusedWith(refused(remove)) });
      await withClient(fake, async client => {
        for (const session of names) {
          for (const confirm of [false, true]) {
            const label = `${agent} ${session} ${call} confirm=${confirm}`;
            const result = await client.callTool({ name: 'delete_agent_session', arguments: { agent, session, confirm } });
            assert.equal(result.isError, true, label);
            assert.equal(textOf(result), `## Error\n\n${refused(sessions)}`, label);
            assert.equal(result.structuredContent, undefined, label);
          }
        }
        // One refused read per call, and never the deletion.
        assert.deepEqual([...new Set(fake.paths())], [sessions], agent);
      });
    }
  }

  // A session list that fails another way still leads to the change summary, as before.
  const unavailable = fakeClient({ '/UserAgent/Message/Sessions': () => { throw new WiroApiError(503, 'Service Unavailable'); } });
  await withClient(unavailable, async client => {
    const result = await client.callTool({ name: 'delete_agent_session', arguments: { agent: 'agent-guid-1', session: 's1' } });
    assert.notEqual(result.isError, true, textOf(result));
    assert.match(textOf(result), /^## Confirm deletion\n/);
    assert.deepEqual(result.structuredContent.nextAction, {
      tool: 'delete_agent_session',
      arguments: { agent: 'agent-guid-1', session: 's1', confirm: true },
      reason: 'Ask the user to confirm this permanent deletion first.',
    });
  });
});

// ------------------------------------------------------------------------------------------------------------- (g)

test('an older Wiro API, with no Key Access fields, gets exactly today\'s texts', async () => {
  const member = fakeClient({
    '/Wallet/List': { result: true, errors: [], wallet: TEAM_WALLET_ROWS },
    '/Organization/List': ORGS('member'),
    '/SpendLimit/List': limitList([limitRow({ spentusd: 500 })], MEMBER, CALLER),
  });
  await withClient(member, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: {} });
    assert.equal(textOf(result), '## Wiro account\n\n**Workspace:** team `Acme` (`Acme Inc`)\n**Role in this team:** member\n**Balance:** $52\n- Deposits: $50\n- Coupon credit: $2 (may be limited to certain models)\n\n**Spend limits:**\n- Monthly limit for the whole wallet: $500 of $500, used up: new work it covers is refused until it resets (resets 2026-12-01T00:00:00.000Z)\n\nA used-up spend limit refuses new work (error code 93) even when the wallet has money, and a Model Access rule can block a model (error code 92). A Data Retention rule can delete the content of a run some time after it ends, a PII Protection rule can hide personal data from text models, and a Data Storage rule can store files in Istanbul or copy them to a storage of your own.\nThis connection can only read the Spend Limits, Model Access, Data Retention, PII Protection and Data Storage rules: a team admin or the organization\'s owner changes them. get_controls shows them all.\nOnly a team admin can deploy an agent in this team. Starting, changing or paying for a team agent needs a team admin or the person who deployed it (for payments also the organization\'s owner).');
    assert.deepEqual(Object.keys(result.structuredContent).sort(), ['authMode', 'balance', 'controls', 'spendLimits', 'workspace']);
    assert.deepEqual(member.paths(), ['/Wallet/List', '/Organization/List', '/SpendLimit/List']);
  });

  const personal = fakeClient({
    '/Wallet/List': { result: true, errors: [], wallet: PERSONAL_WALLET_ROWS },
    '/Organization/List': ORGS('member'),
    '/Team/List': { result: true, errors: [], team: [{ guid: 'other-team', name: 'Other', status: 1 }] },
    '/SpendLimit/List': limitList([limitRow()], PERSONAL, CALLER),
  });
  await withClient(personal, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: {} });
    assert.equal(textOf(result), '## Wiro account\n\n**Workspace:** personal\n**Balance:** $5\n- Deposits: $5\n\n**Spend limits:**\n- Monthly limit for the whole wallet: $248.7 of $500 (resets 2026-12-01T00:00:00.000Z)\n\nA used-up spend limit refuses new work (error code 93) even when the wallet has money, and a Model Access rule can block a model (error code 92). A Data Retention rule can delete the content of a run some time after it ends, a PII Protection rule can hide personal data from text models, and a Data Storage rule can store files in Istanbul or copy them to a storage of your own.\nThis connection can change them with manage_spend_limit, manage_model_access, manage_data_retention, manage_pii_protection and manage_data_storage, after a change summary; get_controls shows the rules and what each limit used.');
    assert.equal(result.structuredContent.keyAccess, undefined);
  });

  // A workspace or a level in a form this version does not know counts as not said: the teams are read as before.
  const unknownForms = fakeClient({
    '/Wallet/List': { result: true, errors: [], wallet: TEAM_WALLET_ROWS, workspace: { type: 'org', teamguid: TEAM }, caller: { projectid: '48211', keyaccess: 'owner' } },
    '/Organization/List': ORGS('member'),
    '/SpendLimit/List': limitList([limitRow({ spentusd: 500 })], MEMBER, { ...CALLER, keyaccess: 'RUN' }),
  });
  await withClient(unknownForms, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: {} });
    assert.equal(textOf(result).split('\n').slice(0, 5).join('\n'), '## Wiro account\n\n**Workspace:** team `Acme` (`Acme Inc`)\n**Role in this team:** member\n**Balance:** $52');
    assert.ok(linesOf(result).includes('This connection can only read the Spend Limits, Model Access, Data Retention, PII Protection and Data Storage rules: a team admin or the organization\'s owner changes them. get_controls shows them all.'), textOf(result));
    assert.equal(result.structuredContent.keyAccess, undefined);
    assert.deepEqual(unknownForms.paths(), ['/Wallet/List', '/Organization/List', '/SpendLimit/List']);
  });

  const controls = fakeClient({
    '/SpendLimit/List': limitList([limitRow({ guid: 'l-acc' })], MEMBER, CALLER),
    '/ModelAccess/List': { result: false, errors: [{ code: 0, message: 'Model Access rules could not be read. Try again in a moment.' }] },
    // That API has no Data Retention, PII Protection or Data Storage rules either.
    '/DataRetention/List': () => { throw new WiroApiError(404, refusalBody('Parsing url error.')); },
    '/PiiProtection/List': { result: false, errors: [{ code: 0, message: 'Parsing url error.' }] },
    '/DataStorage/List': () => { throw new WiroApiError(404, refusalBody('Parsing url error.')); },
    '/Organization/List': ORGS('member'),
    '/SpendLimit/Usage': { result: false, errors: [{ code: 0, message: 'Spending could not be read. Try again in a moment.' }] },
  });
  await withClient(controls, async client => {
    const result = await client.callTool({ name: 'get_controls', arguments: { usage: 'day' } });
    assert.equal(textOf(result), `## Controls of this workspace\n\n**Workspace:** team \`Acme\` (\`Acme Inc\`); this connection acts as a team member\n**Changes:** this connection can only read them: a team admin or the organization's owner changes them, with their own connection or in the Wiro dashboard.\n**This connection's runs count as:** surface \`mcp\` (the hosted MCP server at mcp.wiro.ai, and this server when you run it yourself), with the API key of project id \`48211\`\n\n### Spend limits (1)\n\n- Monthly limit for the whole team: $248.70 of $500.00 used, $251.30 left, alert email at 80%, resets December 1, 2026 at 00:00 UTC (limit_guid \`l-acc\`)\n\n### Model Access rules\n\nThe Model Access rules could not be read: Model Access rules could not be read. Try again in a moment.\n\nEvery limit and every rule that applies to a run must allow it, so a narrower one cannot open what a wider one blocks. Periods are in UTC.\nCategories a rule can name: \`image\` (Image Generation), \`video\` (Video Generation), \`audio\` (Audio & Speech), \`music\` (Music Generation), \`3d\` (3D Generation), \`llm\` (LLM & Chat), \`utilities\` (Utilities).\n\nThe Data Retention, PII Protection and Data Storage rules cannot be shown right now.\n\nThe spending could not be read: Spending could not be read. Try again in a moment.\n\nDashboard: ${SPEND_LIMITS_PAGE} and ${MODEL_ACCESS_PAGE}`);
    assert.equal(result.structuredContent.keyAccess, undefined);
    assert.deepEqual(result.structuredContent.caller, { surface: 'mcp', projectId: '48211' });
    // No Key Access refusal came, so Wallet/List was not read.
    assert.deepEqual(controls.paths().sort(), ['/DataRetention/List', '/DataStorage/List', '/ModelAccess/List', '/Organization/List', '/PiiProtection/List', '/SpendLimit/List', '/SpendLimit/Usage']);
  });

  const limits = fakeClient({ '/SpendLimit/List': limitList([limitRow({ guid: 'l-acc' })], MEMBER, CALLER) });
  await withClient(limits, async client => {
    const result = await client.callTool({ name: 'manage_spend_limit', arguments: { action: 'set', scope: 'account', amount_usd: 900 } });
    assert.equal(textOf(result), `## Not changed\n\nOnly a team admin or the organization's owner can change this team's spend limits, and this connection acts as a team member without those rights. Nothing was changed. Ask a team admin to do it, with their own connection or at ${SPEND_LIMITS_PAGE}.`);
  });

  const rules = fakeClient({ '/ModelAccess/List': ruleList([], MEMBER, CALLER) });
  await withClient(rules, async client => {
    const result = await client.callTool({ name: 'manage_model_access', arguments: { action: 'update', scope: 'account', categories: [{ category: 'video', access: 'block' }] } });
    assert.equal(textOf(result), `## Not changed\n\nOnly a team admin or the organization's owner can change this team's Model Access rules, and this connection acts as a team member without those rights. Nothing was changed. Ask a team admin to do it, with their own connection or at ${MODEL_ACCESS_PAGE}.`);
  });

  // A list that says the key has Full Access changes none of these texts either.
  const full = fakeClient({ '/SpendLimit/List': limitList([limitRow({ guid: 'l-acc' })], MEMBER, { ...CALLER, keyaccess: 'full' }) });
  await withClient(full, async client => {
    const result = await client.callTool({ name: 'manage_spend_limit', arguments: { action: 'set', scope: 'account', amount_usd: 900 } });
    assert.equal(textOf(result), `## Not changed\n\nOnly a team admin or the organization's owner can change this team's spend limits, and this connection acts as a team member without those rights. Nothing was changed. Ask a team admin to do it, with their own connection or at ${SPEND_LIMITS_PAGE}.`);
  });

  // Other 403s keep today's handling: a wait still offers to retry, a change still says what failed.
  const forbidden = fakeClient({}, {
    waitForTask: async () => {
      throw new TaskPollingError('Task status request failed with HTTP 403', runningDetail(), new WiroApiError(403, refusalBody('Forbidden for this team.')));
    },
  });
  await withClient(forbidden, async client => {
    const result = await client.callTool({ name: 'wait_for_task', arguments: { taskid: '123', timeout_seconds: 10 } });
    assert.equal(textOf(result), '## Task Status Error\n\n**Task ID:** 123\n\nTask status request failed with HTTP 403\n\nThe task was not submitted again. Retry `wait_for_task` with the same identifier.');
  });
});

// ------------------------------------------------------------------------------------------------------- listings

// An MCP client keeps each tool's output schema from its listing and refuses a result with a key the listing lacks
// (tests/output-schema-new-keys.test.mjs). keyAccess comes only when Wiro says the level, so a client that listed an
// earlier version keeps working until then; a listing of this version also takes keys a later version adds.
test('get_account and get_controls list loose top objects, and a listing without keyAccess takes today\'s answers', async () => {
  const fake = fakeClient({
    '/Wallet/List': { result: true, errors: [], wallet: PERSONAL_WALLET_ROWS },
    '/Organization/List': ORGS('member'),
    '/Team/List': { result: true, errors: [], team: [] },
    '/SpendLimit/List': limitList([], PERSONAL, CALLER),
    '/ModelAccess/List': ruleList([], PERSONAL, CALLER),
  });
  const server = createMcpServer({ authType: 'apikey-only', ...fake });
  const client = new Client({ name: 'listed-before', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    const { tools } = await client.listTools();
    for (const name of ['get_account', 'get_controls']) {
      const schema = tools.find(tool => tool.name === name).outputSchema;
      assert.notEqual(schema.additionalProperties, false, `${name} takes added keys`);
      assert.ok(schema.properties.keyAccess, name);
    }
    // The listing as an earlier version gave it: strict, and without keyAccess.
    const earlier = structuredClone(tools);
    for (const name of ['get_account', 'get_controls']) {
      const schema = earlier.find(tool => tool.name === name).outputSchema;
      delete schema.properties.keyAccess;
      schema.additionalProperties = false;
    }
    client.cacheToolMetadata(earlier);
    const account = await client.callTool({ name: 'get_account', arguments: {} });
    assert.notEqual(account.isError, true, textOf(account));
    assert.equal('keyAccess' in account.structuredContent, false);
    const controls = await client.callTool({ name: 'get_controls', arguments: {} });
    assert.notEqual(controls.isError, true, textOf(controls));
    assert.equal('keyAccess' in controls.structuredContent, false);
  } finally {
    await client.close();
    await server.close();
  }
});
