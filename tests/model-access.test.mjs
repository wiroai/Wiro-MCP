import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WiroClient } from '../dist/client.js';
import { PLAYBOOKS } from '../dist/playbooks.js';
import { createMcpServer } from '../dist/server.js';
import { registerRunModel } from '../dist/tools/run-model.js';
import { MODEL_ACCESS_CODE, modelAccessAdvice, modelAccessNote, spendLimitNote } from '../dist/utils/api.js';

// The notes as a server with the controls tools gives them (createMcpServer loads every group by default).
const MODEL_ACCESS_ADVICE = modelAccessAdvice({ controls: true });
const MODEL_ACCESS_NOTE = modelAccessNote({ controls: true });
const SPEND_LIMIT_NOTE = spendLimitNote("Your monthly spend limit is reached ($5.00 of $5.00). It resets on December 1, 2026 at 00:00 UTC.", { controls: true });

// Wiro's Model Access: a rule of the workspace (the whole wallet, a team member,
// an API key, a surface or an agent) that blocks a model refuses work with it
// with code 92 before anything runs, and the refusal names the rule. The tools
// say so, and that the rule is not to be tried again or worked around.

const RULE_TEXT = 'This API key can only use selected models, and openai/gpt-6-2-astra is not one of them. '
  + 'Model Access rules decide which models can run.';
const CATEGORY_TEXT = "MCP can't use Video Generation models, and ByteDance/seedance-v2-5-flash is one of them. "
  + 'Model Access rules decide which models can run.';
const AGENT_TEXT = "This agent can't use openai/gpt-6-2-astra. Model Access rules decide which models can run.";

const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');

async function withClient(fakeWiroClient, callback, options) {
  const server = createMcpServer({ authType: 'apikey-only', ...fakeWiroClient }, options);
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
    post: async (path, body) => handle(path, body),
    postForm: async (path, form) => handle(path, form),
  };
}

const refusal = (message, code = MODEL_ACCESS_CODE) => ({ result: false, errors: [{ code, message }] });

test('the Model Access code is 92 and its note says nothing ran, not to work around the rule, and where it changes', () => {
  assert.equal(MODEL_ACCESS_CODE, 92);
  assert.match(MODEL_ACCESS_NOTE, /^A Model Access rule of this workspace blocks this model, so nothing ran and nothing was charged\. /);
  assert.ok(MODEL_ACCESS_NOTE.endsWith(MODEL_ACCESS_ADVICE));
  assert.match(MODEL_ACCESS_ADVICE, /Do not try again, and do not work around the rule on your own/);
  assert.match(MODEL_ACCESS_ADVICE, /Tell the user which rule blocked the model \(the refusal names it; check_model_access shows every rule that blocks it and why\)/);
  assert.match(MODEL_ACCESS_ADVICE, /The account owner, a team admin or the organization's owner can change the rule with manage_model_access after a change summary/);
  assert.match(MODEL_ACCESS_ADVICE, /https:\/\/wiro\.ai\/panel\/controls\/model-access/);
  assert.match(MODEL_ACCESS_ADVICE, /or the user can pick another model\.$/);
  // An agent's owner cannot change its rule unless they manage the workspace.
  assert.doesNotMatch(MODEL_ACCESS_ADVICE, /agent's owner/);
  assert.doesNotMatch(MODEL_ACCESS_NOTE, /—|–/);
  // A server without the controls group points to the dashboard only.
  const alone = modelAccessNote();
  assert.ok(alone.endsWith(modelAccessAdvice()));
  assert.doesNotMatch(alone, /check_model_access|manage_model_access|get_controls/);
  assert.match(alone, /Tell the user which rule blocked the model \(the refusal names it\)\. The account owner, a team admin or the organization's owner can change the rule at https:\/\/wiro\.ai\/panel\/controls\/model-access, or the user can pick another model\.$/);
});

test('run_model passes a Model Access refusal on with its note, and not the spend-limit note', async () => {
  const originalFetch = globalThis.fetch;
  const answer = { current: null };
  globalThis.fetch = async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/v1/Run/Release') return new Response(JSON.stringify({ result: true, errors: [], released: false }), { status: 200 });
    if (path.startsWith('/v1/Run/')) return new Response(JSON.stringify(answer.current), { status: 200, headers: { 'Content-Type': 'application/json' } });
    throw new Error(`unexpected request to ${path}`);
  };
  try {
    const run = async body => {
      answer.current = body;
      const server = new McpServer({ name: 'test-server', version: '1.0.0' });
      registerRunModel(server, new WiroClient(`model-access-key-${Math.random()}`, undefined, 'https://api.example/v1'), { maxWaitMs: 600, retryAfterMs: 250, unansweredWindowMs: 5_000 }, undefined, { controls: true });
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        return await client.callTool({ name: 'run_model', arguments: { model: 'openai/gpt-6-2-astra', params: { prompt: 'hello' }, wait: false } });
      } finally {
        await client.close();
        await server.close();
      }
    };
    for (const code of [92, '92']) {
      const blocked = await run(refusal(RULE_TEXT, code));
      assert.equal(blocked.isError, true);
      assert.equal(textOf(blocked), `## Error\n\nFailed to run model: ${RULE_TEXT} ${MODEL_ACCESS_NOTE}`);
      assert.equal(textOf(blocked).includes(SPEND_LIMIT_NOTE), false);
    }
    const other = await run(refusal('Insufficient wallet balance.', 97));
    assert.equal(textOf(other), '## Error\n\nFailed to run model: Insufficient wallet balance.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('run_workflow and resume_workflow_run add the note to a Model Access refusal', async () => {
  const fake = fakeClient({
    '/Workflow/Run': refusal(CATEGORY_TEXT),
    '/Workflow/RunResume': refusal(CATEGORY_TEXT),
  });
  await withClient(fake, async client => {
    const started = await client.callTool({ name: 'run_workflow', arguments: { slug: 'fox-maker-Ab3xZ', wait_seconds: 0 } });
    assert.equal(started.isError, true);
    assert.ok(textOf(started).includes(`${CATEGORY_TEXT} ${MODEL_ACCESS_NOTE}`), textOf(started));
    assert.equal(textOf(started).includes(SPEND_LIMIT_NOTE), false);
    const resumed = await client.callTool({ name: 'resume_workflow_run', arguments: { workflowtoken: 'wf-token', wait_seconds: 0 } });
    assert.equal(resumed.isError, true);
    assert.ok(textOf(resumed).includes(`${CATEGORY_TEXT} ${MODEL_ACCESS_NOTE}`), textOf(resumed));
    assert.deepEqual(fake.calls.map(call => call.path), ['/Workflow/Run', '/Workflow/RunResume']);
  });
});

test('send_agent_message adds the note when Studio or the Workflow Agent refuses with code 92', async () => {
  for (const [agent, route] of [['studio', '/Studio/Message/Send'], ['workflow-agent', '/StudioWorkflow/Message/Send']]) {
    // Status cannot be read here, so only the note follows.
    const fake = fakeClient({ [route]: refusal(CATEGORY_TEXT) });
    await withClient(fake, async client => {
      const result = await client.callTool({ name: 'send_agent_message', arguments: { agent, message: 'make a clip' } });
      assert.equal(result.isError, true);
      assert.equal(textOf(result), `## Error\n\n${CATEGORY_TEXT}\n\n${MODEL_ACCESS_NOTE}`);
      assert.equal(fake.calls.filter(call => call.path === route).length, 1, 'nothing is sent again');
    });
  }
});

// Studio's and the Workflow Agent's chat model follows the caller's rules: Send refuses a blocked one with 92,
// the default included when the message names none. Status marks a blocked picker model selectable: false and
// says whether the default is blocked, so the refusal can list the chat models the user may pick instead.
const CHAT_TEXT = "This team can't use LLM & Chat models, and openai/gpt-5-6-sol is one of them. Model Access rules decide which models can run.";
const NAMED_TEXT = "This team can't use claude/sonnet-5. Model Access rules decide which models can run.";

function houseStatus(fields = {}) {
  return {
    result: true,
    errors: [],
    walletUsd: 50,
    tokenRates: {
      default_model: 'openai/gpt-5.6-terra',
      models: {
        'openai/gpt-5.6-sol': { selectable: false, blocked: true, label: 'GPT-5.6 Sol' },
        'openai/gpt-5.6-luna': { selectable: true, label: 'GPT-5.6 Luna' },
        'openai/gpt-5.6-terra': { selectable: true, label: 'GPT-5.6 Terra' },
        'openai/gpt-5.2': { selectable: false, label: 'GPT-5.2' },
      },
    },
    agentModel: { chatModel: 'openai/gpt-5.6-sol', cronModel: null, voicePrepModel: null, voicePostcallModel: null },
    blockedModels: ['openai/gpt-5.6-sol'],
    agentModelBlocked: true,
    agentModelMessage: CHAT_TEXT,
    ...fields,
  };
}

test('a chat model refusal from Studio or the Workflow Agent lists the chat models the rules allow', async () => {
  const targets = [
    ['studio', '/Studio/Message/Send', '/Studio/Status', 'Studio'],
    ['workflow-agent', '/StudioWorkflow/Message/Send', '/StudioWorkflow/Status', 'the Workflow Agent'],
  ];
  for (const [agent, route, statusRoute, label] of targets) {
    // The default chat model is blocked, and the message names none.
    const blockedDefault = fakeClient({ [route]: refusal(CHAT_TEXT), [statusRoute]: houseStatus() });
    await withClient(blockedDefault, async client => {
      const result = await client.callTool({ name: 'send_agent_message', arguments: { agent, message: 'make a clip' } });
      assert.equal(result.isError, true);
      assert.equal(textOf(result), `## Error\n\n${CHAT_TEXT}\n\n${MODEL_ACCESS_NOTE}\n\n`
        + `Chat models the rules allow for ${label}: openai/gpt-5.6-luna, openai/gpt-5.6-terra. Send again with the one the `
        + 'user picks as model, only once they pick it. The default chat model, openai/gpt-5.6-sol, is blocked, so leaving model out does not help.');
      assert.deepEqual(blockedDefault.calls.map(call => call.path), [route, statusRoute], 'nothing is sent again');
      assert.doesNotMatch(textOf(result), /openai\/gpt-5\.2/);
    });

    // A model the message named is blocked, and the default chat model is open.
    const named = fakeClient({
      [route]: refusal(NAMED_TEXT),
      [statusRoute]: houseStatus({ agentModel: { chatModel: 'openai/gpt-5.6-terra' }, agentModelBlocked: false, agentModelMessage: null }),
    });
    await withClient(named, async client => {
      const result = await client.callTool({ name: 'send_agent_message', arguments: { agent, message: 'make a clip', model: 'claude/sonnet-5' } });
      assert.equal(result.isError, true);
      assert.ok(textOf(result).endsWith(`Chat models the rules allow for ${label}: openai/gpt-5.6-luna, openai/gpt-5.6-terra. Send again with the one `
        + 'the user picks as model, only once they pick it. Leaving model out uses the default, openai/gpt-5.6-terra.'), textOf(result));
      assert.equal(named.calls.filter(call => call.path === route).length, 1);
    });

    // No chat model is left open.
    const none = fakeClient({
      [route]: refusal(CHAT_TEXT),
      [statusRoute]: houseStatus({ tokenRates: { default_model: 'openai/gpt-5.6-sol', models: { 'openai/gpt-5.6-sol': { selectable: false, blocked: true } } } }),
    });
    await withClient(none, async client => {
      const result = await client.callTool({ name: 'send_agent_message', arguments: { agent, message: 'make a clip' } });
      assert.ok(textOf(result).endsWith(`The rules leave ${label} no chat model to use, so it cannot take a message until a rule allows one.`), textOf(result));
    });
  }

  // A deployed agent's own rule decides its model: no Studio Status is read.
  const deployed = fakeClient({ '/UserAgent/Message/Send': refusal(AGENT_TEXT) });
  await withClient(deployed, async client => {
    const result = await client.callTool({ name: 'send_agent_message', arguments: { agent: 'ua-1', message: 'hi' } });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), `## Error\n\n${AGENT_TEXT}\n\n${MODEL_ACCESS_NOTE}`);
    assert.deepEqual(deployed.calls.map(call => call.path), ['/UserAgent/Message/Send']);
  });
});

test('an invalid model does not offer the default chat model when a rule blocks it', async () => {
  const fake = fakeClient({
    '/Studio/Message/Send': refusal('Invalid model: bad/model is not in the selectable model allowlist.', 0),
    '/Studio/Status': houseStatus(),
  });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'send_agent_message', arguments: { agent: 'studio', message: 'hi', model: 'bad/model' } });
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.match(text, /Models you can choose: openai\/gpt-5\.6-luna, openai\/gpt-5\.6-terra\.\n/);
    assert.match(text, /Send again with one of these\. A Model Access rule blocks the default chat model, so leaving model out does not help\.$/);
    assert.doesNotMatch(text, /default: |leave model out to use the default/);
  });
});

// A client tells a refusal by the workspace's controls by its code: the tool error carries Wiro's own error items as
// _meta['ai.wiro/errors'], each { code, message } with Wiro's sentence and none of this server's note. The text stays as it was.
const LIMIT_TEXT = "This API key's monthly spend limit is reached ($50.00 of $50.00). It resets on December 1, 2026 at 00:00 UTC.";
const AGENT_LIMIT_TEXT = "This agent's monthly spend limit is reached ($25.00 of $25.00). It resets on December 1, 2026 at 00:00 UTC.";
const errorItemsOf = result => result._meta?.['ai.wiro/errors'];

test('run_model hands the client Wiro\'s own error items with a 92 or 93 refusal', async () => {
  const originalFetch = globalThis.fetch;
  const answer = { current: null };
  globalThis.fetch = async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/v1/Run/Release') return new Response(JSON.stringify({ result: true, errors: [], released: false }), { status: 200 });
    if (path.startsWith('/v1/Run/')) return new Response(JSON.stringify(answer.current), { status: 200, headers: { 'Content-Type': 'application/json' } });
    throw new Error(`unexpected request to ${path}`);
  };
  try {
    const run = async body => {
      answer.current = body;
      const server = new McpServer({ name: 'test-server', version: '1.0.0' });
      registerRunModel(server, new WiroClient(`error-items-key-${Math.random()}`, undefined, 'https://api.example/v1'), { maxWaitMs: 600, retryAfterMs: 250, unansweredWindowMs: 5_000 }, undefined, { controls: true });
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        await client.listTools();
        return await client.callTool({ name: 'run_model', arguments: { model: 'openai/gpt-6-2-astra', params: { prompt: 'hello' }, wait: false } });
      } finally {
        await client.close();
        await server.close();
      }
    };
    for (const code of [92, '92']) {
      const blocked = await run(refusal(RULE_TEXT, code));
      assert.equal(blocked.isError, true);
      assert.deepEqual(errorItemsOf(blocked), [{ code: 92, message: RULE_TEXT }]);
      assert.equal(blocked.structuredContent, undefined);
      assert.equal(textOf(blocked), `## Error\n\nFailed to run model: ${RULE_TEXT} ${MODEL_ACCESS_NOTE}`);
    }
    const limited = await run(refusal(LIMIT_TEXT, 93));
    assert.deepEqual(errorItemsOf(limited), [{ code: 93, message: LIMIT_TEXT }]);
    assert.equal(limited.structuredContent, undefined);
    assert.equal(textOf(limited), `## Error\n\nFailed to run model: ${LIMIT_TEXT} ${spendLimitNote(LIMIT_TEXT, { controls: true })}`);
    // Only the items that have a code go along, each with Wiro's sentence trimmed.
    const mixed = await run({ result: false, errors: [{ message: 'Something else.' }, { code: 92, message: ` ${RULE_TEXT} ` }] });
    assert.deepEqual(errorItemsOf(mixed), [{ code: 92, message: RULE_TEXT }]);
    // Any other refusal carries none.
    const balance = await run(refusal('Insufficient wallet balance.', 97));
    assert.equal(balance.isError, true);
    assert.equal(balance._meta, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('send_agent_message hands the client Wiro\'s own error items with a 92 or 93 refusal', async () => {
  const cases = [
    // Studio's chat model is blocked: the text lists the chat models the rules allow, and the items stay Wiro's own.
    ['studio', { '/Studio/Message/Send': refusal(CHAT_TEXT), '/Studio/Status': houseStatus() }, [{ code: 92, message: CHAT_TEXT }]],
    ['workflow-agent', { '/StudioWorkflow/Message/Send': refusal(LIMIT_TEXT, 93) }, [{ code: 93, message: LIMIT_TEXT }]],
    // A deployed agent's own rule and its own limit.
    ['ua-1', { '/UserAgent/Message/Send': refusal(AGENT_TEXT) }, [{ code: 92, message: AGENT_TEXT }]],
    ['ua-1', { '/UserAgent/Message/Send': refusal(AGENT_LIMIT_TEXT, '93') }, [{ code: 93, message: AGENT_LIMIT_TEXT }]],
  ];
  for (const [agent, routes, items] of cases) {
    const fake = fakeClient(routes);
    await withClient(fake, async client => {
      const result = await client.callTool({ name: 'send_agent_message', arguments: { agent, message: 'make a clip' } });
      assert.equal(result.isError, true);
      assert.deepEqual(errorItemsOf(result), items, textOf(result));
      assert.equal(result.structuredContent, undefined);
      assert.ok(textOf(result).startsWith(`## Error\n\n${items[0].message}\n\n`), textOf(result));
    });
  }
  // Any other refusal carries none.
  const balance = fakeClient({ '/Studio/Message/Send': { result: false, errors: [{ code: 97, message: 'Insufficient wallet balance.' }], walletUsd: 2, minTopup: 10 } });
  await withClient(balance, async client => {
    const result = await client.callTool({ name: 'send_agent_message', arguments: { agent: 'studio', message: 'make a clip' } });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /needs at least \$10\.00/);
    assert.equal(result._meta, undefined);
  });
});

const AGENT_GUID = 'ua-1';
const AGENT_DETAIL = {
  result: true,
  errors: [],
  useragents: [{
    guid: AGENT_GUID,
    title: 'My Bot',
    tier: 'starter',
    status: 0,
    setuprequired: false,
    agent: { custom: true },
    skills: [],
    skillsmeta: {},
    credentials: {},
    communicationChannels: [],
    enabledChannels: [],
    customskills: [],
    scheduledskills: [],
  }],
};

test('update_agent says a Model Access rule kept the model setting from being saved', async () => {
  const alone = fakeClient({ '/UserAgent/Detail': AGENT_DETAIL, '/UserAgent/UpdateSettings': refusal(AGENT_TEXT) });
  await withClient(alone, async client => {
    const result = await client.callTool({ name: 'update_agent', arguments: { agent_guid: AGENT_GUID, chat_model: 'openai/gpt-6-2-astra' } });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), `## Error\n\n${AGENT_TEXT} ${MODEL_ACCESS_ADVICE}\n\nThe settings were not saved.`);
  });

  const withTitle = fakeClient({
    '/UserAgent/Detail': AGENT_DETAIL,
    '/UserAgent/Update': { result: true, errors: [], restarting: false, useragents: [] },
    '/UserAgent/UpdateSettings': refusal(AGENT_TEXT),
  });
  await withClient(withTitle, async client => {
    const result = await client.callTool({ name: 'update_agent', arguments: { agent_guid: AGENT_GUID, title: 'New name', chat_model: 'openai/gpt-6-2-astra' } });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), `## Error\n\n${AGENT_TEXT} ${MODEL_ACCESS_ADVICE}\n\nThe title change was saved; the settings were not.`);
  });

  // A server without the controls group (such as one that loads only models, workflows and agents) names no controls tool.
  const noControls = fakeClient({
    '/UserAgent/Detail': AGENT_DETAIL,
    '/UserAgent/UpdateSettings': refusal(AGENT_TEXT),
    '/Studio/Message/Send': refusal(CATEGORY_TEXT),
  });
  await withClient(noControls, async client => {
    const result = await client.callTool({ name: 'update_agent', arguments: { agent_guid: AGENT_GUID, chat_model: 'openai/gpt-6-2-astra' } });
    assert.equal(textOf(result), `## Error\n\n${AGENT_TEXT} ${modelAccessAdvice()}\n\nThe settings were not saved.`);
    const sent = await client.callTool({ name: 'send_agent_message', arguments: { agent: 'studio', message: 'make a clip' } });
    assert.equal(textOf(sent), `## Error\n\n${CATEGORY_TEXT}\n\n${modelAccessNote()}`);
    for (const answer of [result, sent]) assert.doesNotMatch(textOf(answer), /check_model_access|manage_model_access|get_controls/);
  }, { toolsets: ['models', 'workflows', 'agents'] });

  // Another settings refusal is passed on as before.
  const other = fakeClient({ '/UserAgent/Detail': AGENT_DETAIL, '/UserAgent/UpdateSettings': refusal('Invalid timezone: must be a valid IANA identifier.', 0) });
  await withClient(other, async client => {
    const result = await client.callTool({ name: 'update_agent', arguments: { agent_guid: AGENT_GUID, timezone: 'Mars/Base' } });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), '## Error\n\nInvalid timezone: must be a valid IANA identifier.');
  });
});

test('get_account says a Model Access rule can block a model', async () => {
  const wallet = { result: true, errors: [], wallet: [{ symbol: 'USD', uuid: 'user-1', amount: '40', giftedamount: '0', storeamount: '0' }] };
  const fake = fakeClient({
    '/Wallet/List': wallet,
    '/Organization/List': { result: true, errors: [], organizations: [] },
    '/SpendLimit/List': { result: true, errors: [], limits: [] },
  });
  await withClient(fake, async client => {
    const result = await client.callTool({ name: 'get_account', arguments: {} });
    assert.notEqual(result.isError, true, textOf(result));
    const lines = textOf(result).split('\n');
    assert.ok(lines.includes('A used-up spend limit refuses new work (error code 93) even when the wallet has money, '
      + 'and a Model Access rule can block a model (error code 92). A Data Retention rule can delete the content of a run some time after it ends, a PII Protection rule can hide personal data from text models, and a Data Storage rule can store files in Istanbul or copy them to a storage of your own.'), textOf(result));
    assert.doesNotMatch(textOf(result), /team's model rules/);
  });
});

test('the playbooks name code 92 and the Model Access page instead of the old team refusal', () => {
  for (const topic of ['models', 'billing']) {
    assert.match(PLAYBOOKS[topic], /refused with error code 92/, topic);
    assert.match(PLAYBOOKS[topic], /wiro\.ai\/panel\/controls\/model-access/, topic);
    assert.match(PLAYBOOKS[topic], /Do not try again or switch to another model on your own: tell the user which rule blocked it\./, topic);
  }
  const all = Object.values(PLAYBOOKS).join('\n');
  assert.doesNotMatch(all, /This model is not available for your team|Team spend limit has been reached/);
  assert.match(PLAYBOOKS.billing, /refuses the work it covers with error code 93/);
  // Only the account owner, a team admin or the organization's owner changes a rule: an agent's owner as such never does.
  assert.doesNotMatch(all, /also the agent's owner|agent's owner can|panel\/wallet\/limits/);
});
