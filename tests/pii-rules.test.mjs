import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WiroApiError } from '../dist/client.js';
import { PLAYBOOKS } from '../dist/playbooks.js';
import { createMcpServer } from '../dist/server.js';

// PII Protection rules of the workspace: get_controls lists them and manage_pii_protection sets or removes one, after a
// change summary. pii-protection.test.mjs has the level one run or one message asks for itself.

const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const linesOf = result => textOf(result).split('\n');

const TEAM = '0d9aade4-d31b-4b97-88f3-a90482f080ea';
const JANE = '4b7d6c1e-2f3a-4c5d-9e8f-0a1b2c3d4e01';
const ADMIN = { type: 'team', teamguid: TEAM, canmanage: true };
const MEMBER = { type: 'team', teamguid: TEAM, canmanage: false };
const CALLER = { surface: 'mcp', projectid: '48211' };
const PAGE = `https://wiro.ai/panel/controls/pii-protection?workspace=${TEAM}`;
const WORDS = 'every text model run hides personal data from the model, at level ai or higher';

const row = fields => ({
  guid: 'p-1', scope: 'account', target: '', level: 'ai', createdat: 100, updatedat: 100, updatedby: null, targetlabel: null, ...fields,
});
const list = (rules, workspace = ADMIN, caller = CALLER) => ({ result: true, errors: [], rules, workspace, ...(caller ? { caller } : {}) });
const ACCOUNT = row({ guid: 'p-acc' });
const MCP_RULE = row({ guid: 'p-mcp', scope: 'surface', target: 'mcp' });
const PROJECTS = { result: true, errors: [], project: [{ id: '48211', name: 'Production', teamguid: TEAM }] };
const MEMBERS = {
  result: true,
  errors: [],
  member: [{ useruuid: JANE, role: 'member', status: 'active', user: { firstname: 'Jane', lastname: 'Doe', email: 'jane@acme.test' } }],
};

const refusal = (status, message) => () => { throw new WiroApiError(status, JSON.stringify({ result: false, errors: [{ code: 0, message }] })); };
const NOT_FOUND_ROUTE = refusal(404, 'Parsing url error.');
/** What PiiProtection/Set answers. */
const saved = body => ({ result: true, errors: [], rule: row({ guid: 'p-new', scope: body.scope, target: body.target, level: body.level, updatedat: 200 }) });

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
async function call(routes, args, name = 'manage_pii_protection') {
  const fake = fakeClient(routes);
  let result;
  await withClient(fake, async client => {
    result = await client.callTool({ name, arguments: args });
  });
  return { result, fake, text: textOf(result), lines: linesOf(result), data: result.structuredContent };
}

test('get_controls lists the PII Protection rules and says what they leave out', async () => {
  const lists = {
    '/SpendLimit/List': { result: true, errors: [], limits: [], workspace: ADMIN, caller: CALLER },
    '/ModelAccess/List': { result: true, errors: [], rules: [], categories: [], workspace: ADMIN, caller: CALLER },
    '/DataRetention/List': list([]),
    '/DataStorage/List': list([]),
    '/Organization/List': { result: true, errors: [], organizations: [] },
  };
  const { result, text, lines, data } = await call({ ...lists, '/PiiProtection/List': list([ACCOUNT, MCP_RULE]) }, {}, 'get_controls');
  assert.notEqual(result.isError, true, text);
  for (const line of [
    '### Data Retention rules (0)',
    'No Data Retention rules: what runs were given and what they made stays as usual.',
    '### PII Protection rules (2)',
    `- Rule for the whole team: ${WORDS} (rule_guid \`p-acc\`)`,
    `- Rule for MCP (surface \`mcp\`), the way in this connection counts as: ${WORDS} (rule_guid \`p-mcp\`)`,
    'They do not cover deployed agents, Studio, the Workflow Agent or workflows. A deployed agent has a PII Protection setting of its own.',
  ]) assert.ok(lines.includes(line), `missing line: ${line}\n\n${text}`);
  assert.deepEqual(data.piiProtectionRules, [
    { guid: 'p-acc', scope: 'account', updatedAt: 100, level: 'ai', summary: WORDS },
    { guid: 'p-mcp', scope: 'surface', target: 'mcp', thisConnection: true, updatedAt: 100, level: 'ai', summary: WORDS },
  ]);
  assert.equal(data.piiProtectionUrl, PAGE);

  const older = await call({ ...lists, '/DataRetention/List': NOT_FOUND_ROUTE, '/PiiProtection/List': NOT_FOUND_ROUTE }, {}, 'get_controls');
  assert.notEqual(older.result.isError, true, older.text);
  assert.ok(older.lines.includes('The Data Retention and PII Protection rules cannot be shown right now.'), 'one line for both');
  assert.doesNotMatch(older.text, /### (?:Data Retention|PII Protection)|manage_pii_protection|manage_data_retention/);
  assert.equal(older.data.piiProtectionRules, undefined);
  assert.equal(older.data.piiProtectionError, 'The PII Protection rules cannot be shown right now.');
});

test('a set shows what the rule does and what it leaves alone, and the confirm saves it', async () => {
  const routes = { '/PiiProtection/List': list([]), '/PiiProtection/Set': saved };
  const summary = await call(routes, { action: 'set', scope: 'account' });
  assert.notEqual(summary.result.isError, true, summary.text);
  for (const line of [
    '## Set a PII Protection rule? (nothing changed yet)',
    '**Rule for:** the whole team',
    '**Before:** no rule, so a run hides personal data only when its own request asks for it',
    `**After:** ${WORDS}`,
    '- Names, email addresses, phone numbers, ID and card numbers and addresses reach the model as placeholders such as [PERSON_1]. Wiro keeps the values, so the answer comes back with them.',
    '- It counts for text model runs that start from now on. A run that asks for a lower level, or for nothing, runs at the rule\'s level; one that asks for a higher level keeps it.',
    '- It covers text models (LLMs) only: any other model, such as one that makes pictures, video or sound, gets its prompt as it was written. It does not cover deployed agents, Studio, the Workflow Agent or workflows; a deployed agent has a PII Protection setting of its own. Files are not checked.',
    '- It covers runs through this connection too.',
    'Nothing has changed yet. Show this to the user and wait for a clear yes.',
  ]) assert.ok(summary.lines.includes(line), `missing line: ${line}\n\n${summary.text}`);
  assert.equal(summary.data.outcome, 'preview');
  assert.equal(summary.data.dashboardUrl, PAGE);
  assert.deepEqual(summary.fake.paths(), ['/PiiProtection/List']);
  const { summary_id: summaryId, ...next } = summary.data.nextAction.arguments;
  assert.match(summaryId, /^[0-9a-f]{32}$/);
  assert.deepEqual(next, { action: 'set', scope: 'account', level: 'ai', confirm: true, updated_at: 0 });

  const done = await call(routes, summary.data.nextAction.arguments);
  assert.equal(done.data.outcome, 'saved', done.text);
  assert.deepEqual(done.fake.bodyOf('/PiiProtection/Set'), { scope: 'account', target: '', level: 'ai' });
  assert.ok(done.lines.includes('## PII Protection rule saved'));
  assert.ok(done.lines.includes(`**Now:** ${WORDS}`));
  assert.equal(done.data.after.guid, 'p-new');

  // Saved, though Wiro could not show it: there is nothing to save again.
  const unshown = await call({ ...routes, '/PiiProtection/Set': { result: false, errors: [{ code: 0, message: 'The rule is saved, but it could not be shown. List the rules to see it.' }], rule: null } }, summary.data.nextAction.arguments);
  assert.equal(unshown.result.isError, true);
  assert.equal(unshown.text, '## Error\n\nThe rule is saved, but it could not be shown. List the rules to see it. get_controls lists them.');

  // A confirm that comes from no summary only asks for the summary, and a yes for one target is none for another.
  for (const args of [{ action: 'set', scope: 'account', confirm: true }, { ...summary.data.nextAction.arguments, scope: 'surface', surface: 'api' }]) {
    const other = await call(routes, args);
    assert.equal(other.data.outcome, 'preview', JSON.stringify(args));
    assert.equal(other.fake.paths().includes('/PiiProtection/Set'), false, JSON.stringify(args));
  }
});

test('a rule for one member or key names it, and one that changes nothing says so', async () => {
  const jane = await call({ '/PiiProtection/List': list([]), '/Team/Member/List': MEMBERS }, { action: 'set', scope: 'member', member: 'jane@acme.test' });
  assert.ok(jane.lines.includes(`**Rule for:** team member \`Jane Doe\` (user id \`${JANE}\`)`), jane.text);
  assert.equal(jane.data.nextAction.arguments.member, JANE);
  assert.doesNotMatch(jane.text, /through this connection/);

  const own = await call({ '/PiiProtection/List': list([ACCOUNT]), '/Project/List': PROJECTS }, { action: 'set', scope: 'project', project: 'Production' });
  assert.deepEqual(own.data.warnings, ['The rule for the whole team already covers these runs, so this rule changes nothing while that one is there.']);
  assert.equal(own.data.nextAction.arguments.project, '48211');

  const same = await call({ '/PiiProtection/List': list([ACCOUNT]) }, { action: 'set', scope: 'account' });
  assert.equal(same.data.outcome, 'unchanged');
  assert.equal(same.text, `## Nothing to change\n\nThe rule for the whole team already reads: ${WORDS}. Nothing was changed.`);
});

test('a rule at a browser level says where it counts, and a change of level shows both', async () => {
  const higher = level => `every text model run hides personal data from the model, at level ${level} or higher on wiro.ai, and at level ai or higher from anywhere else`;
  const routes = { '/PiiProtection/List': list([ACCOUNT]), '/PiiProtection/Set': saved };
  const summary = await call(routes, { action: 'set', scope: 'account', level: 'client' });
  for (const line of [
    `**Before:** ${WORDS}`,
    `**After:** ${higher('client')}`,
    '- Names, email addresses, phone numbers, ID and card numbers and addresses reach the model as placeholders such as [PERSON_1]. On wiro.ai the values stay in the browser they were typed in: Wiro keeps none, and the answers show them in that browser only. A run from anywhere else goes at level ai, and Wiro keeps its values.',
  ]) assert.ok(summary.lines.includes(line), `missing line: ${line}\n\n${summary.text}`);
  assert.equal(summary.data.nextAction.arguments.level, 'client');
  const done = await call(routes, summary.data.nextAction.arguments);
  assert.equal(done.data.outcome, 'saved', done.text);
  assert.deepEqual(done.fake.bodyOf('/PiiProtection/Set'), { scope: 'account', target: '', level: 'client' });

  // A yes for one level is none for another.
  const other = await call(routes, { ...summary.data.nextAction.arguments, level: 'live' });
  assert.equal(other.data.outcome, 'preview');
  assert.ok(other.lines.includes(`**After:** ${higher('live')}`), other.text);
  assert.match(other.text, /only while the page is open: after a reload the answers show the placeholders\./);

  // A rule of the site itself has no other place to speak of.
  const web = await call({ '/PiiProtection/List': list([]) }, { action: 'set', scope: 'surface', surface: 'web', level: 'live' });
  assert.ok(web.lines.includes('**After:** every text model run hides personal data from the model, at level live or higher'), web.text);
});

test('a set without a level never lowers the rule that is there', async () => {
  const strict = row({ guid: 'p-acc', level: 'live' });
  const left = await call({ '/PiiProtection/List': list([strict]) }, { action: 'set', scope: 'account' });
  assert.equal(left.data.outcome, 'unchanged', left.text);
  const lower = await call({ '/PiiProtection/List': list([strict]) }, { action: 'set', scope: 'account', level: 'ai' });
  assert.equal(lower.data.outcome, 'preview', lower.text);
  assert.ok(lower.lines.includes(`**After:** ${WORDS}`), lower.text);
});

test('client and live are refused where no browser keeps the values', async () => {
  for (const [args, rules] of [
    [{ scope: 'surface', surface: 'mcp' }, []],
    [{ scope: 'project', project: 'Production' }, []],
    [{ rule_guid: 'p-mcp' }, [MCP_RULE]],
  ]) {
    const refused = await call({ '/PiiProtection/List': list(rules), '/Project/List': PROJECTS }, { action: 'set', level: 'client', ...args });
    assert.equal(refused.result.isError, true, refused.text);
    assert.match(refused.text, /At level client the person's own browser keeps the values, so it is for scope account, scope member or surface web\./);
    assert.equal(refused.fake.paths().includes('/PiiProtection/Set'), false);
  }
});

test('the whole wallet\'s rule makes a narrower one idle only when its level is as high', async () => {
  const warned = async (walletLevel, level) => (await call(
    { '/PiiProtection/List': list([row({ guid: 'p-acc', level: walletLevel })]), '/Team/Member/List': MEMBERS },
    { action: 'set', scope: 'member', member: 'jane@acme.test', level },
  )).data.warnings.length;
  assert.equal(await warned('ai', 'ai'), 1);
  assert.equal(await warned('client', 'ai'), 1);
  assert.equal(await warned('ai', 'client'), 0);
  assert.equal(await warned('client', 'live'), 0);
  assert.equal(await warned('live', 'client'), 1);
});

test('a removal says what is left, then removes by guid', async () => {
  const routes = { '/PiiProtection/List': list([ACCOUNT, MCP_RULE]), '/PiiProtection/Remove': { result: true, errors: [] } };
  const summary = await call(routes, { action: 'remove', scope: 'surface', surface: 'mcp' });
  assert.ok(summary.lines.includes('## Remove a PII Protection rule? (nothing changed yet)'), summary.text);
  assert.ok(summary.lines.includes(`**It reads:** ${WORDS}`));
  assert.ok(summary.lines.includes('- Once it is removed, a run hides personal data only when its own request asks for it, unless another rule covers it.'));
  assert.ok(summary.lines.some(line => line.startsWith('- The rule for the whole team still applies:')), summary.text);
  assert.deepEqual(summary.fake.paths(), ['/PiiProtection/List']);

  const done = await call(routes, summary.data.nextAction.arguments);
  assert.equal(done.data.outcome, 'removed');
  assert.deepEqual(done.fake.bodyOf('/PiiProtection/Remove'), { guid: 'p-mcp' });
  assert.ok(done.lines.includes('- From now on a run hides personal data only when its own request asks for it, unless another rule covers it.'), done.text);

  const none = await call({ '/PiiProtection/List': list([ACCOUNT]) }, { action: 'remove', rule_guid: 'p-mcp' });
  assert.equal(none.data.outcome, 'unchanged');
  assert.deepEqual(none.fake.paths(), ['/PiiProtection/List']);
});

test('a connection that may not change rules, or an older Wiro API, changes nothing and points to the dashboard', async () => {
  const args = { action: 'set', scope: 'account' };
  const member = await call({ '/PiiProtection/List': list([], MEMBER) }, args);
  assert.equal(member.data.outcome, 'refused');
  assert.equal(member.text, `## Not changed\n\nOnly a team admin or the organization's owner can change this team's PII Protection rules, and this connection acts as a team member without those rights. Nothing was changed. Ask a team admin to do it, with their own connection or at ${PAGE}.`);

  const run = await call({ '/PiiProtection/List': list([], MEMBER, { ...CALLER, keyaccess: 'run' }) }, args);
  assert.equal(run.data.outcome, 'refused');
  assert.match(run.text, /Run Access, so it can't change PII Protection rules/);

  const older = await call({ '/PiiProtection/List': NOT_FOUND_ROUTE }, args);
  assert.equal(older.result.isError, true);
  assert.equal(older.text, '## Error\n\nThis change cannot be previewed right now, so it was not made and nothing was changed. It can be made on the PII Protection page of the Wiro dashboard: https://wiro.ai/panel/controls/pii-protection.');

  const summary = await call({ '/PiiProtection/List': list([]) }, args);
  const refused = await call({ '/PiiProtection/List': list([]), '/PiiProtection/Set': { result: false, errors: [{ code: 0, message: 'Only a team admin or the organization owner can change this rule.' }] } }, summary.data.nextAction.arguments);
  assert.equal(refused.result.isError, true);
  assert.equal(refused.text, '## Error\n\nOnly a team admin or the organization owner can change this rule. Nothing was changed.');
  const lost = await call({ '/PiiProtection/List': list([]), '/PiiProtection/Set': refusal(502, 'Bad Gateway') }, summary.data.nextAction.arguments);
  assert.match(lost.text, /The outcome is not known: the rule may or may not have changed\./);
});

test('manage_pii_protection takes no agent, no level Wiro does not have and no way in that a rule cannot cover', async () => {
  const fake = fakeClient({});
  await withClient(fake, async client => {
    for (const [args, expected] of [
      [{ action: 'set' }, /Name the rule: scope with its target \(member, project or surface\), or rule_guid from get_controls\./],
      [{ action: 'set', scope: 'agent', agent: 'Sales Bot' }, /scope|agent/],
      [{ action: 'set', scope: 'account', level: 'off' }, /level/],
      [{ action: 'remove', scope: 'account', level: 'client' }, /remove deletes the rule and takes no level\./],
      [{ action: 'set', scope: 'surface', surface: 'studio' }, /surface/],
      [{ action: 'set', scope: 'surface', surface: 'workflow' }, /surface/],
      [{ action: 'set', scope: 'surface' }, /surface/],
      [{ action: 'set', scope: 'account', project: '7' }, /project/],
    ]) {
      const result = await client.callTool({ name: 'manage_pii_protection', arguments: args });
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(result.content[0].text, expected, JSON.stringify(args));
    }
    assert.deepEqual(fake.calls, []);

    const { tools } = await client.listTools();
    const tool = tools.find(candidate => candidate.name === 'manage_pii_protection');
    assert.match(tool.description, /A rule makes every text model run it covers hide personal data /);
    assert.match(tool.description, /Runs of other models, such as image models, and those of agents, Studio, the Workflow Agent and workflows are not covered; for one run use run_model's `pii_protection` instead\./);
    assert.deepEqual(tool.inputSchema.properties.surface.enum, ['web', 'api', 'mcp', 'llm-gateway', 'extension', 'apps']);
    assert.match(tools.find(candidate => candidate.name === 'run_model').inputSchema.properties.pii_protection.description,
      /A PII Protection rule of the workspace can raise a text model run that sends "off" or nothing to "ai"; get_controls lists those rules\./);
  });
  // A rule leaves an image model's prompt as it was written (it would draw the placeholder); one run can still ask for it.
  assert.match(PLAYBOOKS.controls, /It covers text models \(LLMs\) only\. Any other model gets its prompt as it was written/);
  assert.match(PLAYBOOKS.models, /It works with LLMs and with models whose form has a textarea, such as an image model's prompt;/);
  assert.match(PLAYBOOKS.models, /A model that makes pictures, video or sound may draw or say a placeholder in place of a name\./);
  assert.match(PLAYBOOKS.models, /A PII Protection rule of the workspace can raise an LLM run that sends/);
});
