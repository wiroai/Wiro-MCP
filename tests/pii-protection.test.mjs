import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { RUN_KEY_HEADER, WiroClient } from '../dist/client.js';
import { createMcpServer } from '../dist/server.js';
import { registerRunModel } from '../dist/tools/run-model.js';
import { piiProtectionNote } from '../dist/utils/pii.js';

// PII Protection: run_model and send_agent_message pass `pii_protection` to Wiro as `piiprotection`, and a result
// says what it did when Wiro's answer says it was on.

const TIMING = { maxWaitMs: 600, retryAfterMs: 250, unansweredWindowMs: 5_000 };

function json(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function textOf(result) {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

/** The Wiro API for run_model: a run starts a task that has ended by the first read. */
function fakeRunApi(runAnswer = {}) {
  const api = { runs: [] };
  api.fetch = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(init.body ?? '{}');
    if (path === '/v1/Run/Release') return json({ result: true, errors: [], released: false });
    if (path.startsWith('/v1/Run/')) {
      api.runs.push({ path, body, runKey: new Headers(init.headers).get(RUN_KEY_HEADER) });
      const n = api.runs.length;
      return json({ result: true, errors: [], taskid: String(2000 + n), socketaccesstoken: `token-${n}`, ...runAnswer });
    }
    if (path === '/v1/Task/Detail') {
      return json({
        result: true,
        errors: [],
        total: '1',
        tasklist: [{
          id: '2001',
          socketaccesstoken: body.tasktoken,
          parameters: {},
          status: 'task_postprocess_end',
          pexit: '0',
          debugoutput: 'Dear Ayşe Yılmaz, thank you.',
          starttime: '',
          endtime: '',
          elapsedseconds: '1',
          totalcost: '0.001',
          modelslugowner: 'owner',
          modelslugproject: 'llm',
          outputs: [],
        }],
      });
    }
    throw new Error(`unexpected request to ${path}`);
  };
  return api;
}

async function withFetch(fetchImpl, callback) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await callback();
  } finally {
    globalThis.fetch = original;
  }
}

let keys = 0;
async function connectRunModel() {
  keys += 1;
  const wiro = new WiroClient(`pii-test-key-${keys}`, undefined, 'https://api.example/v1');
  const server = new McpServer({ name: 'test-server', version: '1.0.0' });
  registerRunModel(server, wiro, TIMING);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

const PARAMS = { prompt: 'Write a thank-you note to Ayşe Yılmaz', session_id: 'notes-1' };

test('run_model sends pii_protection as piiprotection, and a run with it is not the same run as one without', async () => {
  const api = fakeRunApi();
  await withFetch(api.fetch, async () => {
    const { client, close } = await connectRunModel();
    try {
      for (const pii of [undefined, true, false]) {
        const result = await client.callTool({
          name: 'run_model',
          arguments: { model: 'owner/llm', params: PARAMS, wait: false, ...(pii === undefined ? {} : { pii_protection: pii }) },
        });
        assert.notEqual(result.isError, true, textOf(result));
      }
    } finally {
      await close();
    }
  });
  assert.equal(api.runs.length, 3);
  assert.deepEqual(api.runs[0].body, PARAMS, 'a plain run sends what it always sent');
  assert.deepEqual(api.runs[1].body, { ...PARAMS, piiprotection: true });
  assert.deepEqual(api.runs[2].body, { ...PARAMS, piiprotection: false });
  const runKeys = new Set(api.runs.map(run => run.runKey));
  assert.equal(runKeys.size, 3, 'each one is its own run to the ledger');
  for (const key of runKeys) assert.match(key, /^[0-9a-f]{64}$/);
});

test("run_model says what PII Protection did when Wiro's answer says it was on", async () => {
  const warning = 'PII Protection checked the first 50,000 characters of this run\'s text for names and addresses; the rest was checked for other personal data only.';
  const api = fakeRunApi({ piiprotection: true, piimasked: 2, piiwarning: warning });
  await withFetch(api.fetch, async () => {
    const { client, close } = await connectRunModel();
    try {
      const submitted = await client.callTool({ name: 'run_model', arguments: { model: 'owner/llm', params: PARAMS, wait: false, pii_protection: true } });
      assert.match(textOf(submitted), /PII Protection was on: the model read 2 placeholders in place of personal data/);
      assert.ok(textOf(submitted).includes(warning));
      const finished = await client.callTool({ name: 'run_model', arguments: { model: 'owner/llm', params: { ...PARAMS, prompt: 'Again' }, wait: true, timeout_seconds: 10, pii_protection: true } });
      assert.notEqual(finished.isError, true, textOf(finished));
      assert.match(textOf(finished), /PII Protection was on/);
      assert.match(textOf(finished), /Ayşe Yılmaz/, 'the answer carries the real values Wiro gave back');
    } finally {
      await close();
    }
  });
  const plain = fakeRunApi();
  await withFetch(plain.fetch, async () => {
    const { client, close } = await connectRunModel();
    try {
      const result = await client.callTool({ name: 'run_model', arguments: { model: 'owner/llm', params: PARAMS, wait: false } });
      assert.doesNotMatch(textOf(result), /PII Protection/);
    } finally {
      await close();
    }
  });
});

function fakeClient(routes) {
  const calls = [];
  const handle = async (path, payload) => {
    calls.push({ path, ...payload });
    const route = routes[path];
    if (route === undefined) throw new Error(`Unexpected call to ${path}`);
    return typeof route === 'function' ? route(payload.body ?? payload.form) : structuredClone(route);
  };
  return {
    calls,
    callsTo: path => calls.filter(call => call.path === path),
    post: async (path, body) => handle(path, { body }),
    postForm: async (path, form) => handle(path, { form }),
  };
}

async function withServer(fake, callback) {
  const server = createMcpServer(fake);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await callback(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test('send_agent_message sends pii_protection as piiprotection, and the reply says what it did', async () => {
  const queued = { result: true, errors: [], messageguid: 'msg-1', status: 'agent_queue', piiprotection: true, piimasked: 1 };
  const fake = fakeClient({ '/UserAgent/Message/Send': queued });
  await withServer(fake, async client => {
    const on = await client.callTool({ name: 'send_agent_message', arguments: { agent: 'agent-guid-1', message: 'Email Ayşe Yılmaz', wait_seconds: 0, pii_protection: true } });
    assert.notEqual(on.isError, true, textOf(on));
    assert.ok(on.structuredContent.notes.some(note => /^PII Protection was on: the agent's AI model read 1 placeholder in place of personal data/.test(note)));
    const off = await client.callTool({ name: 'send_agent_message', arguments: { agent: 'agent-guid-1', message: 'Email Ayşe Yılmaz', wait_seconds: 0, pii_protection: false } });
    assert.notEqual(off.isError, true, textOf(off));
    const unset = await client.callTool({ name: 'send_agent_message', arguments: { agent: 'agent-guid-1', message: 'Email Ayşe Yılmaz', wait_seconds: 0 } });
    assert.notEqual(unset.isError, true, textOf(unset));
  });
  const bodies = fake.callsTo('/UserAgent/Message/Send').map(call => call.body);
  assert.equal(bodies[0].piiprotection, true);
  assert.equal(bodies[1].piiprotection, false);
  assert.equal(Object.hasOwn(bodies[2], 'piiprotection'), false, 'left out, the agent\'s own setting decides');
});

test('a message with attachments sends it as a form field', () => {
  const source = fs.readFileSync(new URL('../src/tools/send-agent-message.ts', import.meta.url), 'utf8');
  const formFields = source.slice(source.indexOf('const fields: Record<string, string> = {'), source.indexOf('response = await callAgentForm('));
  assert.ok(formFields.includes("...(pii_protection !== undefined ? { piiprotection: String(pii_protection) } : {}),"));
});

test('the note: placeholders, nothing found, a warning, and nothing at all when protection was off', () => {
  assert.equal(piiProtectionNote({ piiprotection: true, piimasked: 3 }, 'model'), 'PII Protection was on: the model read 3 placeholders in place of personal data, and what you read back carries the real values.');
  assert.equal(piiProtectionNote({ piiprotection: true, piimasked: 0 }, 'agent'), 'PII Protection was on: Wiro found no personal data to hide from the agent\'s AI model.');
  assert.equal(piiProtectionNote({ piiprotection: true, piiwarning: '  Only part was read.  ' }, 'model'), 'PII Protection was on: Wiro found no personal data to hide from the model. Only part was read.');
  assert.equal(piiProtectionNote({ piiprotection: false, piimasked: 2 }, 'model'), undefined);
  assert.equal(piiProtectionNote({ piimasked: 2 }, 'model'), undefined);
  assert.equal(piiProtectionNote(undefined, 'model'), undefined);
  assert.equal(piiProtectionNote({ piiprotection: true, piimasked: 1.5 }, 'model'), 'PII Protection was on: Wiro found no personal data to hide from the model.');
});
