import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../dist/server.js';

// Departments: a team's spend limits of scope group. Some of the team's members, under a name, share one monthly
// amount. get_controls and get_account list them apart from the other limits, so that a client with an older tool
// listing keeps working, and manage_spend_limit makes, changes and deletes them.

const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const linesOf = result => textOf(result).split('\n');

const TEAM = '0d9aade4-d31b-4b97-88f3-a90482f080ea';
const JANE = '4b7d6c1e-2f3a-4c5d-9e8f-0a1b2c3d4e01';
const BOB = '7c7d6c1e-2f3a-4c5d-9e8f-0a1b2c3d4e02';
const EVE = '8d7d6c1e-2f3a-4c5d-9e8f-0a1b2c3d4e03';
const GONE = '9e7d6c1e-2f3a-4c5d-9e8f-0a1b2c3d4e04';
const DESIGN = 'd1111111-1111-4111-8111-111111111111';
const SALES = 'd2222222-2222-4222-8222-222222222222';
const MONTH_START = 1793491200; // 2026-11-01T00:00:00Z
const MONTH_END = 1796083200; // 2026-12-01T00:00:00Z
const PEOPLE = { [JANE]: 'Jane Doe', [BOB]: 'Bob Roe', [EVE]: 'Eve Poe' };
const EMAILS = { [JANE]: 'jane@acme.test', [BOB]: 'bob@acme.test', [EVE]: 'eve@acme.test' };
const MANAGERS = 'the team\'s admins and the organization\'s owner';

/** Wiro's Spend Limit endpoints with a team's departments in memory, as the Wiro API answers them. */
function fakeTeam({ departments = [], limits = [], spent = { [JANE]: 100, [BOB]: 20, [EVE]: 5 }, type = 'team', routes = {} } = {}) {
  const calls = [];
  const saved = new Map(departments.map(row => [row.guid, { amountusd: 500, alertpct: 80, updatedat: 100, ...row }]));
  let clock = 200;
  const workspace = type === 'team' ? { type, teamguid: TEAM, canmanage: true } : { type, teamguid: null, canmanage: true };
  const total = members => Math.round(members.reduce((sum, uuid) => sum + (spent[uuid] ?? 0), 0) * 100) / 100;
  const rowOf = department => ({
    guid: department.guid,
    scope: 'group',
    target: department.guid ?? '',
    targetlabel: department.name,
    members: department.members.map(useruuid => ({ useruuid, label: PEOPLE[useruuid] ?? null, spentusd: spent[useruuid] ?? 0 })),
    period: 'month',
    amountusd: department.amountusd,
    alertpct: department.alertpct,
    periodstart: MONTH_START,
    resetsat: MONTH_END,
    createdat: department.updatedat ?? null,
    updatedat: department.updatedat ?? null,
    updatedby: null,
    spentusd: total(department.members),
  });
  const refuse = message => ({ result: false, errors: [{ code: 0, message }] });
  const change = body => {
    assert.equal(body.scope, 'group');
    assert.equal(body.period, 'month');
    const existing = body.target ? saved.get(body.target) : null;
    if (body.target && !existing) return { error: 'That department is not in this workspace.' };
    if (!body.target && (!body.name || !body.members)) return { error: 'name and members are required for a department.' };
    const name = body.name ?? existing.name;
    const members = body.members ?? existing.members;
    if ([...saved.values()].some(other => other !== existing && other.name.toLowerCase() === name.toLowerCase())) {
      return { error: `This team already has a department called ${name}.` };
    }
    if (members.some(uuid => !existing?.members.includes(uuid) && !PEOPLE[uuid])) return { error: 'Only active members of this team can join a department.' };
    return { existing, after: { guid: existing?.guid ?? null, updatedat: existing?.updatedat ?? null, name, members, amountusd: body.amountusd, alertpct: body.alertpct } };
  };
  const answers = {
    '/SpendLimit/List': () => ({
      result: true, errors: [], workspace, caller: { surface: 'mcp', projectid: '48211' }, limits: [...limits, ...[...saved.values()].map(rowOf)],
    }),
    '/ModelAccess/List': () => ({ result: true, errors: [], rules: [], categories: [], workspace, caller: { surface: 'mcp', projectid: '48211' } }),
    '/Organization/List': () => ({ result: true, errors: [], organizations: [{ guid: 'org-1', name: 'Acme Inc', teams: [{ guid: TEAM, name: 'Acme', role: 'admin' }] }] }),
    '/Project/List': () => ({ result: true, errors: [], project: [{ id: '48211', name: 'Production', apikey: 'own-key', teamguid: TEAM, uuid: BOB }] }),
    '/Wallet/List': () => ({ result: true, errors: [], wallet: [{ symbol: 'USD', uuid: TEAM, amount: '40', giftedamount: '0', storeamount: '0' }] }),
    '/Team/Member/List': () => ({
      result: true,
      errors: [],
      member: Object.keys(PEOPLE).map(useruuid => ({
        useruuid, role: 'member', status: 'active', user: { firstname: PEOPLE[useruuid].split(' ')[0], lastname: PEOPLE[useruuid].split(' ')[1], email: EMAILS[useruuid] },
      })),
    }),
    '/SpendLimit/Preview': body => {
      const { error, existing, after } = change(body);
      if (error) return refuse(error);
      return { result: true, errors: [], preview: true, workspace, limit: rowOf(after), existing: existing ? rowOf(existing) : null };
    },
    '/SpendLimit/Set': body => {
      const { error, existing, after } = change(body);
      if (error) return refuse(error);
      clock += 1;
      const row = { ...after, guid: existing?.guid ?? SALES, updatedat: clock };
      saved.set(row.guid, row);
      return { result: true, errors: [], limit: rowOf(row) };
    },
    '/SpendLimit/Remove': body => {
      if (!saved.delete(body.guid)) return refuse('That limit is not in this workspace.');
      return { result: true, errors: [] };
    },
    ...routes,
  };
  const handle = async (path, body) => {
    calls.push({ path, body: structuredClone(body) });
    if (!answers[path]) throw new Error(`Unexpected call to ${path}`);
    return structuredClone(answers[path](body, calls));
  };
  return {
    saved,
    calls,
    paths: () => calls.map(call => call.path),
    bodies: path => calls.filter(call => call.path === path).map(call => call.body),
    post: handle,
    postForm: handle,
    isOwnApiKey: value => value === 'own-key',
  };
}

async function withClient(fake, callback, { listing } = {}) {
  const server = createMcpServer({ authType: 'apikey-only', ...fake });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  // listTools first, so the client checks every structuredContent against the tool's output schema.
  const { tools } = await client.listTools();
  // cacheToolMetadata is what listTools stores: with it the client holds the listing of an earlier version.
  if (listing) client.cacheToolMetadata(listing(structuredClone(tools)));
  try {
    await callback(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const manage = (client, args) => client.callTool({ name: 'manage_spend_limit', arguments: args });
const design = fields => ({ guid: DESIGN, name: 'Design', members: [JANE, BOB], ...fields });

function assertLines(result, lines) {
  for (const line of lines) assert.ok(linesOf(result).includes(line), `missing line: ${line}\n\n${textOf(result)}`);
}

// ------------------------------------------------------------------ the lists

const ACCOUNT_LIMIT = {
  guid: 'l-acc', scope: 'account', target: '', period: 'month', amountusd: 500, alertpct: 80, periodstart: MONTH_START, resetsat: MONTH_END,
  createdat: 100, updatedat: 100, targetlabel: null, spentusd: 125,
};

test('get_controls lists a department with its people and what each spent, apart from the other limits', async () => {
  const fake = fakeTeam({ limits: [ACCOUNT_LIMIT], departments: [design({ members: [BOB, JANE, GONE] })], spent: { [JANE]: 100, [BOB]: 20, [GONE]: 7.5 } });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'get_controls', arguments: {} });
    assert.notEqual(result.isError, true, textOf(result));
    assertLines(result, [
      '### Spend limits (2)',
      // This connection's key belongs to a project Bob made, so its runs count in his department.
      `- Monthly limit for department \`Design\`, which includes the person this connection acts as: $127.50 of $500.00 used, $372.50 left, alert email at 80%, resets December 1, 2026 at 00:00 UTC (limit_guid \`${DESIGN}\`)`,
      `  - 3 members, with what each spent: \`Jane Doe\` $100.00, \`Bob Roe\` $20.00, user id \`${GONE}\`, no longer in the team $7.50`,
    ]);
    assert.match(textOf(result), new RegExp(`as team member \`Bob Roe\` \\(user id \`${BOB}\`\\)`));
    assert.deepEqual(result.structuredContent.spendLimits.map(row => row.scope), ['account']);
    assert.deepEqual(result.structuredContent.departments, [{
      guid: DESIGN,
      scope: 'group',
      target: DESIGN,
      targetName: 'Design',
      members: [{ useruuid: BOB, name: 'Bob Roe', spentUsd: 20 }, { useruuid: JANE, name: 'Jane Doe', spentUsd: 100 }, { useruuid: GONE, spentUsd: 7.5 }],
      thisConnection: true,
      period: 'month',
      amountUsd: 500,
      spentUsd: 127.5,
      leftUsd: 372.5,
      usedUp: false,
      alertPercent: 80,
      periodStart: '2026-11-01T00:00:00Z',
      resetsAt: '2026-12-01T00:00:00Z',
      updatedAt: 100,
    }]);
  });

  // A team without departments has no such key, and nothing to look the connection's person up for.
  const none = fakeTeam({ limits: [ACCOUNT_LIMIT] });
  await withClient(none, async client => {
    const result = await client.callTool({ name: 'get_controls', arguments: {} });
    assert.equal('departments' in result.structuredContent, false);
    assert.equal(none.paths().includes('/Project/List'), false);
  });
});

test('get_controls names at most 20 people of a department in the text, and all of them in the data', async () => {
  const many = Array.from({ length: 23 }, (_, index) => `aa7d6c1e-2f3a-4c5d-9e8f-0a1b2c3d4e${String(index + 10)}`);
  const fake = fakeTeam({ departments: [design({ members: many })], spent: {} });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'get_controls', arguments: {} });
    assert.match(textOf(result), /- 23 members, with what each spent: .*, and 3 more$/m);
    assert.equal(result.structuredContent.departments[0].members.length, 23);
  });
});

test('get_account lists the departments too, and says when one is used up', async () => {
  const fake = fakeTeam({ limits: [ACCOUNT_LIMIT], departments: [design({ amountusd: 100 })] });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: {} });
    assert.notEqual(result.isError, true, textOf(result));
    assertLines(result, ['- Monthly limit for department `Design`: $120 of $100, used up: new work it covers is refused until it resets (resets 2026-12-01T00:00:00.000Z)']);
    assert.deepEqual(result.structuredContent.spendLimits.map(row => row.scope), ['account']);
    assert.deepEqual(result.structuredContent.departments, [{
      scope: 'group', target: DESIGN, targetName: 'Design', period: 'month', amountUsd: 100, spentUsd: 120, usedUp: true, resetsAt: '2026-12-01T00:00:00.000Z',
    }]);
  });
});

test('a client that listed the tools before departments takes the answers of a team that has them', async () => {
  // Version 2.12.0's listing: no departments, no scope group, and limits that take no other key.
  const listing = tools => {
    for (const name of ['get_controls', 'get_account']) {
      const schema = tools.find(tool => tool.name === name).outputSchema;
      delete schema.properties.departments;
      const limit = schema.properties.spendLimits.items;
      delete limit.properties.members;
      limit.properties.scope.enum = limit.properties.scope.enum.filter(scope => scope !== 'group');
      limit.additionalProperties = false;
    }
    return tools;
  };
  await withClient(fakeTeam({ limits: [ACCOUNT_LIMIT], departments: [design()] }), async client => {
    for (const name of ['get_controls', 'get_account']) {
      const result = await client.callTool({ name, arguments: {} });
      assert.notEqual(result.isError, true, textOf(result));
      assert.equal(result.structuredContent.departments.length, 1, name);
      assert.match(textOf(result), /Monthly limit for department `Design`/);
    }
  }, { listing });
});

// ------------------------------------------------------------- making one

test('manage_spend_limit makes a department after a summary that names its people', async () => {
  const fake = fakeTeam({ departments: [design()] });
  await withClient(fake, async client => {
    const preview = await manage(client, { action: 'set', scope: 'group', group: '  Sales   Team ', amount_usd: 300, add_members: ['Bob@acme.test', EVE, 'eve@acme.test'] });
    assert.notEqual(preview.isError, true, textOf(preview));
    assertLines(preview, [
      '## Make a department? (nothing changed yet)',
      '**Covers:** department `Sales Team`',
      '**Members:** 2: `Eve Poe`, `Bob Roe`',
      '**Before:** no such department',
      '**After:** $300.00 a month, alert email at 80%',
      '**This month so far:** $25.00 of $300.00 used, $275.00 left; resets December 1, 2026 at 00:00 UTC',
      `**Emails:** an alert at 80% and an email when the limit is used up go to ${MANAGERS}`,
      '- Also in department `Design`: `Bob Roe`. Both departments\' limits apply to them.',
      '- It counts all of this month\'s spending since November 1, 2026 at 00:00 UTC, also what was spent before the limit was set.',
    ]);
    const data = preview.structuredContent;
    assert.equal(data.outcome, 'preview');
    assert.equal(data.message, 'Make department `Sales Team` with 2 members and a limit of $300.00 a month? Nothing has changed yet.');
    assert.deepEqual(data.target, { scope: 'group', targetName: 'Sales Team' });
    assert.equal(data.before, null);
    assert.deepEqual(data.after.members.map(member => member.useruuid), [EVE, BOB]);
    const { summary_id: summary, updated_at: version, ...repeat } = data.nextAction.arguments;
    assert.deepEqual(repeat, { action: 'set', scope: 'group', group: 'Sales Team', add_members: [EVE, BOB], amount_usd: 300, alert_percent: 80, confirm: true });
    assert.ok(summary);
    assert.equal(version, 0);
    assert.deepEqual(fake.bodies('/SpendLimit/Preview'), [
      { scope: 'group', target: '', period: 'month', amountusd: 300, alertpct: 80, name: 'Sales Team', members: [EVE, BOB] },
    ]);
    // One read of the members finds every e-mail, and nothing is saved yet.
    assert.equal(fake.bodies('/Team/Member/List').length, 1);
    assert.equal(fake.bodies('/SpendLimit/Set').length, 0);

    const saved = await manage(client, data.nextAction.arguments);
    assert.notEqual(saved.isError, true, textOf(saved));
    assertLines(saved, ['## Department saved', '**Covers:** department `Sales Team`', '**Members:** 2: `Eve Poe`, `Bob Roe`', '**Limit:** $300.00 a month, alert email at 80%']);
    assert.equal(saved.structuredContent.outcome, 'saved');
    assert.deepEqual(saved.structuredContent.target, { scope: 'group', target: SALES, targetName: 'Sales Team' });
    assert.deepEqual(fake.bodies('/SpendLimit/Set'), fake.bodies('/SpendLimit/Preview').slice(0, 1));

    // The same call again, as after an unknown outcome, makes no second one.
    const again = await manage(client, data.nextAction.arguments);
    assert.equal(again.structuredContent.outcome, 'unchanged');
    assertLines(again, ['## Nothing to change', 'Department `Sales Team` is like that already: $300.00 a month, alert email at 80%, 2 members. Nothing was changed.']);
    assert.equal(fake.bodies('/SpendLimit/Set').length, 1);
  });
});

test('a name the team does not have makes nothing without an amount and people, and names the departments there are', async () => {
  const fake = fakeTeam({ departments: [design()] });
  await withClient(fake, async client => {
    const text = 'No department called `Desing` is in this team (it has `Design`). A new one needs amount_usd, its limit in USD a month, '
      + 'and add_members, the people in it. Nothing was changed.';
    for (const args of [
      { amount_usd: 50 },
      { add_members: ['eve@acme.test'] },
      { amount_usd: 50, add_members: ['eve@acme.test'], remove_members: [BOB] },
      { amount_usd: 50, add_members: ['eve@acme.test'], new_name: 'Design EU' },
      { alert_percent: 50 },
    ]) {
      const result = await manage(client, { action: 'set', scope: 'group', group: 'Desing', ...args });
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.ok(textOf(result).includes(text), textOf(result));
    }
    // A guid never becomes a department's name.
    const guid = await manage(client, { action: 'set', scope: 'group', group: SALES, amount_usd: 50, add_members: [EVE] });
    assert.equal(guid.isError, true);
    assert.match(textOf(guid), new RegExp(`No department with guid \`${SALES}\` is in this team\\. get_controls lists the limits with their guids\\.`));
    assert.deepEqual([...new Set(fake.paths())], ['/SpendLimit/List']);
  });
});

// ------------------------------------------------------------ changing one

test('manage_spend_limit puts people in a department and takes them out, and keeps the rest of it', async () => {
  const fake = fakeTeam({ departments: [design({ alertpct: 90 })] });
  await withClient(fake, async client => {
    const preview = await manage(client, { action: 'set', scope: 'group', group: 'design', add_members: ['eve@acme.test', 'jane@acme.test'], remove_members: [BOB] });
    assert.notEqual(preview.isError, true, textOf(preview));
    assertLines(preview, [
      '## Change a department? (nothing changed yet)',
      '**Joins:** `Eve Poe`',
      '**Leaves:** `Bob Roe`',
      '**Members after:** 2: `Jane Doe`, `Eve Poe`',
      '**Before:** $500.00 a month, alert email at 90%',
      '**After:** $500.00 a month, alert email at 90%',
      '**This month so far:** $105.00 of $500.00 used, $395.00 left; resets December 1, 2026 at 00:00 UTC',
      '- The amount stays $500.00.',
      '- Who joins brings along what they spent in the team this month, also from before they joined.',
      '- Who leaves takes what they spent this month out of the department\'s total. They stay in the team.',
      '- Already in it: `Jane Doe`.',
    ]);
    const data = preview.structuredContent;
    assert.equal(data.message, 'Change department `Design`: put in `Eve Poe`; take out `Bob Roe`? Nothing has changed yet.');
    // The name stays, so it is left out; the members go as the whole list Wiro takes.
    assert.deepEqual(fake.bodies('/SpendLimit/Preview'), [{ scope: 'group', target: DESIGN, period: 'month', amountusd: 500, alertpct: 90, members: [JANE, EVE] }]);
    assert.deepEqual({ ...data.nextAction.arguments, summary_id: undefined }, {
      action: 'set', limit_guid: DESIGN, add_members: [EVE], remove_members: [BOB], amount_usd: 500, alert_percent: 90, confirm: true, updated_at: 100, summary_id: undefined,
    });

    const saved = await manage(client, data.nextAction.arguments);
    assert.equal(saved.structuredContent.outcome, 'saved', textOf(saved));
    assert.deepEqual(fake.saved.get(DESIGN).members, [JANE, EVE]);
    assert.equal(fake.saved.get(DESIGN).name, 'Design');
    const again = await manage(client, data.nextAction.arguments);
    assert.equal(again.structuredContent.outcome, 'unchanged', textOf(again));
    assert.deepEqual(again.structuredContent.notes, ['Already in it: `Eve Poe`.', `Not in it, so not taken out: \`${BOB}\`.`]);
  });
});

test('manage_spend_limit renames a department, or changes only its amount or alert', async () => {
  const fake = fakeTeam({ departments: [design()] });
  await withClient(fake, async client => {
    const rename = await manage(client, { action: 'set', scope: 'group', group: 'Design', new_name: 'Product Design' });
    assert.equal(rename.structuredContent.message, 'Change department `Design`: rename it to `Product Design`? Nothing has changed yet.');
    assertLines(rename, ['**Covers:** department `Design`', '**New name:** `Product Design`', '**Members:** 2: `Jane Doe`, `Bob Roe`']);
    assert.equal(rename.structuredContent.nextAction.arguments.new_name, 'Product Design');
    const saved = await manage(client, rename.structuredContent.nextAction.arguments);
    assertLines(saved, ['**Covers:** department `Product Design`']);

    const amount = await manage(client, { action: 'set', limit_guid: DESIGN, amount_usd: 110 });
    assert.equal(amount.structuredContent.message, 'Change department `Product Design`: set its limit to $110.00 a month? Nothing has changed yet.');
    assert.match(textOf(amount), /Warning: .*used up/i);
    const alert = await manage(client, { action: 'set', limit_guid: DESIGN, alert_percent: null });
    assert.equal(alert.structuredContent.message, 'Change department `Product Design`: turn its alert email off? Nothing has changed yet.');
    assert.deepEqual(fake.bodies('/SpendLimit/Preview').slice(-3), [
      { scope: 'group', target: DESIGN, period: 'month', amountusd: 500, alertpct: 80, name: 'Product Design' },
      { scope: 'group', target: DESIGN, period: 'month', amountusd: 110, alertpct: 80 },
      { scope: 'group', target: DESIGN, period: 'month', amountusd: 500, alertpct: null },
    ].slice(-3));
  });
});

test('a department that changes between the list and the summary keeps what a colleague put in it', async () => {
  const fake = fakeTeam({ departments: [design({ members: [JANE] })] });
  let listed = false;
  const post = fake.post;
  // A colleague adds Eve right after this call read the list.
  fake.post = async (path, body) => {
    const answer = await post(path, body);
    if (path === '/SpendLimit/List' && !listed) {
      listed = true;
      fake.saved.set(DESIGN, { ...fake.saved.get(DESIGN), members: [JANE, EVE], updatedat: 150 });
    }
    return answer;
  };
  await withClient(fake, async client => {
    const preview = await manage(client, { action: 'set', scope: 'group', group: 'Design', add_members: [BOB] });
    assert.notEqual(preview.isError, true, textOf(preview));
    assert.deepEqual(fake.bodies('/SpendLimit/Preview').map(body => body.members), [[JANE, BOB], [JANE, EVE, BOB]]);
    assertLines(preview, ['**Joins:** `Bob Roe`', '**Members after:** 3: `Jane Doe`, `Eve Poe`, `Bob Roe`']);
    assert.equal(preview.structuredContent.nextAction.arguments.updated_at, 150);
    await manage(client, preview.structuredContent.nextAction.arguments);
    assert.deepEqual(fake.saved.get(DESIGN).members, [JANE, EVE, BOB]);
  });
});

test('a department that changed after the summary gets a new summary, and an edited confirm saves nothing', async () => {
  const fake = fakeTeam({ departments: [design()] });
  await withClient(fake, async client => {
    const preview = await manage(client, { action: 'set', scope: 'group', group: 'Design', add_members: [EVE] });
    const confirm = preview.structuredContent.nextAction.arguments;
    // Another person than the summary showed.
    const edited = await manage(client, { ...confirm, add_members: undefined, remove_members: [BOB] });
    assert.equal(edited.structuredContent.outcome, 'preview');
    assert.equal(fake.bodies('/SpendLimit/Set').length, 0);

    fake.saved.set(DESIGN, { ...fake.saved.get(DESIGN), amountusd: 900, updatedat: 170 });
    const changed = await manage(client, confirm);
    assert.equal(changed.structuredContent.outcome, 'preview');
    assertLines(changed, ['## The limit changed since the summary (nothing saved)', '**Before:** $900.00 a month, alert email at 80%']);
    assert.equal(fake.bodies('/SpendLimit/Set').length, 0);
  });
});

// ------------------------------------------------------------ deleting one

test('manage_spend_limit deletes a department with its limit, after a summary', async () => {
  const fake = fakeTeam({ limits: [ACCOUNT_LIMIT], departments: [design({ members: [JANE] })] });
  await withClient(fake, async client => {
    const preview = await manage(client, { action: 'remove', scope: 'group', group: 'Design' });
    assertLines(preview, [
      '## Delete a department? (nothing changed yet)',
      '**Limit:** the monthly limit of $500.00 for department `Design`, alert email at 80%',
      '**Members:** 1: `Jane Doe`',
      '- The department is deleted with its limit. Its 1 member stays in the team.',
      '- Still in place: the monthly limit of $500.00 for the whole team.',
    ]);
    assert.equal(fake.saved.size, 1);
    const removed = await manage(client, preview.structuredContent.nextAction.arguments);
    assert.equal(removed.structuredContent.outcome, 'removed', textOf(removed));
    assertLines(removed, ['## Department deleted']);
    assert.deepEqual(fake.bodies('/SpendLimit/Remove'), [{ guid: DESIGN }]);
    const again = await manage(client, { action: 'remove', scope: 'group', group: 'Design' });
    assert.equal(again.structuredContent.outcome, 'unchanged');
    assertLines(again, ['There is no department `Design` in this team, so there is nothing to delete. Nothing was changed.']);
  });
});

test('removing a member\'s own limit says their department\'s limit still applies', async () => {
  const own = { ...ACCOUNT_LIMIT, guid: 'l-jane', scope: 'member', target: JANE, targetlabel: 'Jane Doe', amountusd: 50 };
  await withClient(fakeTeam({ limits: [own], departments: [design()] }), async client => {
    const preview = await manage(client, { action: 'remove', limit_guid: 'l-jane' });
    assertLines(preview, ['- Still in place: the monthly limit of $500.00 for department `Design`.']);
  });
});

// ---------------------------------------------------------------- refusals

test('arguments that do not fit a department are refused before any call', async () => {
  const fake = fakeTeam({ departments: [design()] });
  await withClient(fake, async client => {
    for (const [args, expected] of [
      [{ action: 'set', scope: 'group', amount_usd: 5 }, /Scope group needs `group`: the department's name, as get_controls shows it, or the name of a new one\./],
      [{ action: 'set', scope: 'group', group: 'Design', period: 'day', amount_usd: 5 }, /A department's limit is for a month: leave out period\./],
      [{ action: 'set', scope: 'member', member: JANE, amount_usd: 5, add_members: [BOB] }, /`add_members` goes with a department: scope group, with its name in `group`\./],
      [{ action: 'set', scope: 'account', new_name: 'All' }, /`new_name` goes with a department/],
      [{ action: 'set', scope: 'account', group: 'Design', amount_usd: 5 }, /Scope account covers the whole wallet and takes no `group`\. For one department, use scope group\./],
      [{ action: 'remove', scope: 'group', group: 'Design', remove_members: [BOB] }, /To take people out of a department, use action set with remove_members\./],
      [{ action: 'set', amount_usd: 5 }, /scope with its target \(member, group, project, surface or agent\)/],
    ]) {
      const result = await manage(client, args);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(textOf(result), expected, JSON.stringify(args));
      assert.match(textOf(result), /Nothing was changed\./);
    }
    assert.deepEqual(fake.calls, []);
  });
});

test('people who cannot be found, or are named twice, are refused before a summary', async () => {
  const fake = fakeTeam({ limits: [ACCOUNT_LIMIT], departments: [design()] });
  await withClient(fake, async client => {
    for (const [args, expected] of [
      [{ add_members: ['who@acme.test', 'eve@acme.test', 'huh@acme.test'] }, /No active member of this team has the e-mail `who@acme\.test` or `huh@acme\.test`\./],
      [{ add_members: ['Eve Poe'] }, /`add_members` takes team members' e-mails or user ids, and `Eve Poe` is neither\./],
      [{ add_members: ['eve@acme.test'], remove_members: [EVE] }, /is in add_members and in remove_members: name each person in one of them\./],
      [{ remove_members: [JANE, BOB] }, /That would leave nobody in department `Design`, and a department has at least one member\. To delete it, use action remove\./],
    ]) {
      const result = await manage(client, { action: 'set', scope: 'group', group: 'Design', ...args });
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(textOf(result), expected, JSON.stringify(args));
      assert.match(textOf(result), /Nothing was changed\./);
    }
    // The department fields say so when limit_guid names another limit.
    const other = await manage(client, { action: 'set', limit_guid: 'l-acc', add_members: [EVE] });
    assert.match(textOf(other), /`add_members` goes with a department, and limit_guid names the monthly limit of \$500\.00 for the whole team\./);
    const daily = await manage(client, { action: 'set', limit_guid: DESIGN, period: 'day', amount_usd: 5 });
    assert.match(textOf(daily), /limit_guid already names the monthly limit of \$500\.00 for department `Design`: leave out scope, its target and period, or name the same ones\. Nothing was changed\./);
    assert.equal(fake.bodies('/SpendLimit/Preview').length, 0);
  });
});

test('Wiro\'s own refusals of a department are passed on, and a personal account has none', async () => {
  await withClient(fakeTeam({ departments: [design(), { guid: SALES, name: 'Sales', members: [EVE] }] }), async client => {
    const taken = await manage(client, { action: 'set', scope: 'group', group: 'Design', new_name: 'sales' });
    assert.equal(taken.isError, true);
    assert.match(textOf(taken), /This team already has a department called sales\./);
    const outsider = await manage(client, { action: 'set', scope: 'group', group: 'Design', add_members: [GONE] });
    assert.equal(outsider.isError, true);
    assert.match(textOf(outsider), /Only active members of this team can join a department\./);
  });

  const personal = fakeTeam({ type: 'personal' });
  await withClient(personal, async client => {
    const result = await manage(client, { action: 'set', scope: 'group', group: 'Design', amount_usd: 5, add_members: [EVE] });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /Departments exist only in a team workspace, and the connected project is personal\. Nothing was changed\./);
    assert.deepEqual(personal.paths(), ['/SpendLimit/List']);
  });
});

test('the department arguments take the names assistants try for them', async () => {
  const fake = fakeTeam({});
  await withClient(fake, async client => {
    for (const [args, expected] of [
      [{ department: 'Design' }, /`department` \(use `group`\)/],
      [{ group: 'Design', addMembers: [BOB] }, /`addMembers` \(use `add_members`\)/],
      [{ group: 'Design', members: [BOB] }, /`members` \(use `add_members`\)/],
      [{ group: 'Design', rename: 'Sales' }, /`rename` \(use `new_name`\)/],
    ]) {
      const result = await manage(client, { action: 'set', scope: 'group', ...args });
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(textOf(result), expected, JSON.stringify(args));
    }
    assert.deepEqual(fake.calls, []);
  });
});
