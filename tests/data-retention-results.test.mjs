import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TaskWaitTimeoutError } from '../dist/client.js';
import { createMcpServer } from '../dist/server.js';
import { formatTaskResult } from '../dist/utils/format.js';
import { toStructuredTaskResult } from '../dist/utils/structured.js';
import { formatStudioRun, structuredStudioRun, toStudioRun } from '../dist/utils/studio-runs.js';
import { formatWorkflowRun, structuredWorkflowRun, toWorkflowRun } from '../dist/utils/workflow.js';

// What a run says when a Data Retention rule of the workspace covers it (data-retention.test.mjs has the rules). Wiro
// keeps the run and empties it, so an old run still reads "completed", with nothing in it. Every tool that shows a
// result says that the content was deleted, so that no assistant takes the empty result for a failure and pays for the
// run again; and while the content is there, how long it stays.

const ENDED = 1797802180; // 2026-12-20T21:29:40Z
const IMAGE = 'https://cdn1.wiro.ai/a.png';
const DELETED = 'its content was deleted by a Data Retention rule';
const DELETED_NOTE = 'The content of this run was deleted on December 20, 2026 at 21:34 UTC by a Data Retention rule of this workspace: '
  + 'what it was given (the prompt, the settings and the files), its answer and its output files. It cannot be brought back. The run itself '
  + 'stays as it ended, with its time, status and price. Do not run it again unless the user asks: a new run is a new charge.';
const LISTED_NOTE = 'What a Data Retention rule deleted cannot be brought back. Run one of those again only when the user asks: a new run is a new charge.';

const textOf = result => result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const linesOf = result => textOf(result).split('\n');

const TASK = {
  id: '1001',
  socketaccesstoken: 'task-token-1001',
  parameters: { prompt: 'A cat on a red chair' },
  status: 'task_postprocess_end',
  pexit: '0',
  debugoutput: '',
  debugerror: '',
  starttime: String(ENDED - 5),
  endtime: String(ENDED),
  elapsedseconds: '5.0000',
  totalcost: '0.030000000000',
  chargedcost: '0.030000000000',
  modelslugowner: 'google',
  modelslugproject: 'nano-banana',
  outputs: [{ name: '0.png', contenttype: 'image/png', size: '10', url: IMAGE }],
};
/** A finished run whose content is still there, kept for so many seconds. */
const kept = (keepseconds, fields = {}) => ({ ...TASK, keepseconds, erasetime: null, ...fields });
/** The same run once Wiro emptied it. */
const erased = (fields = {}) => ({ ...TASK, parameters: {}, outputs: [], keepseconds: 300, erasetime: ENDED + 300, ...fields });

const detail = task => ({ result: true, errors: [], total: '1', tasklist: [task] });

async function withClient(fake, callback, change) {
  const server = createMcpServer(fake);
  const client = new Client({ name: 'retention-test', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    // The client checks every structured result against the output schemas it listed, or against the changed ones.
    const { tools } = await client.listTools();
    if (change) {
      const earlier = structuredClone(tools);
      change(name => earlier.find(tool => tool.name === name).outputSchema);
      client.cacheToolMetadata(earlier);
    }
    await callback(client);
  } finally {
    await client.close();
    await server.close();
  }
}

/** One call of one tool. */
async function call(fake, name, args) {
  let result;
  await withClient(fake, async client => { result = await client.callTool({ name, arguments: args }); });
  assert.notEqual(result.isError, true, `${name}: ${textOf(result)}`);
  return { result, text: textOf(result), lines: linesOf(result), data: result.structuredContent };
}

const taskClient = task => ({
  runModel: async () => ({ result: true, errors: [], taskid: task.id, socketaccesstoken: task.socketaccesstoken }),
  waitForTask: async () => detail(task),
  getTask: async () => detail(task),
});
const TASK_CALLS = [
  ['run_model', { model: 'google/nano-banana', params: { prompt: 'A cat on a red chair' } }],
  ['get_task', { taskid: '1001' }],
  ['wait_for_task', { tasktoken: 'task-token-1001' }],
];

// ----------------------------------------------------------------------------------------------------------- tasks

test('run_model, get_task and wait_for_task say that a finished run\'s content was deleted, and never to run it again', async () => {
  for (const [name, args] of TASK_CALLS) {
    const { text, lines, data } = await call(taskClient(erased()), name, args);
    assert.ok(lines.includes(`**Status:** Completed; ${DELETED}`), `${name}\n${text}`);
    assert.ok(lines.includes(DELETED_NOTE), `${name}\n${text}`);
    assert.ok(lines.includes('**Cost:** $0.03'), 'the run keeps its price');
    assert.doesNotMatch(text, /### Outputs|### Response|Present every generated media/, name);
    assert.equal(data.state, 'completed', name);
    assert.equal(data.task.statusText, `Completed; ${DELETED}`, 'a client that shows only the fields reads it too');
    assert.deepEqual(data.dataRetention, { keepSeconds: 300, contentDeletedAt: '2026-12-20T21:34:40.000Z', note: DELETED_NOTE }, name);
    assert.deepEqual(data.outputs, [], name);
    assert.equal(data.response, undefined, name);
    assert.equal(data.nextAction, undefined, name);
  }
});

test('a run whose content was deleted keeps the way it ended', () => {
  for (const [fields, status] of [
    [{ pexit: '1' }, 'Failed'],
    [{ pexit: null }, 'Finished'],
    [{ status: 'task_cancel', pexit: null }, 'Cancelled'],
  ]) {
    const text = formatTaskResult(erased(fields));
    assert.ok(text.split('\n').includes(`**Status:** ${status}; ${DELETED}`), text);
    assert.ok(text.includes(DELETED_NOTE), text);
  }
  // A row may hold the number as text.
  assert.equal(toStructuredTaskResult(erased({ keepseconds: '0', erasetime: String(ENDED + 30) })).dataRetention.contentDeletedAt, '2026-12-20T21:30:10.000Z');
});

test('while the content is there, the result says how long it stays, beside the whole answer', async () => {
  for (const [name, args] of TASK_CALLS) {
    const { text, lines, data } = await call(taskClient(kept(300)), name, args);
    const note = 'A Data Retention rule of this workspace covers this run: its answer and its files are deleted 5 minutes after the run ended. Save what the user needs now: the links stop working then.';
    assert.ok(lines.includes('**Status:** Completed'), `${name}\n${text}`);
    assert.ok(lines.includes(note), `${name}\n${text}`);
    assert.ok(text.indexOf(note) < text.indexOf('### Outputs'), 'above the outputs');
    assert.ok(text.includes(IMAGE), name);
    assert.deepEqual(data.dataRetention, { keepSeconds: 300, note }, name);
    assert.equal(data.outputs[0].url, IMAGE, name);
  }
  // With days left there is no hurry, and "right away" says what it comes to.
  assert.match(formatTaskResult(kept(604800)), /its files are deleted 7 days after the run ended\. Save what the user needs before that: the links stop working then\./);
  assert.match(formatTaskResult(kept(0)), /its files are deleted right away, about half a minute after the run ended\. Save what the user needs now/);
  // A run that failed with nothing in it has nothing to save.
  const failed = kept(300, { pexit: '1', outputs: [], debugerror: 'The picture could not be read.' });
  assert.doesNotMatch(formatTaskResult(failed), /Data Retention/);
  assert.equal(Object.hasOwn(toStructuredTaskResult(failed), 'dataRetention'), false);
});

test('a workflow\'s step and a run of a comparison name the end their time counts from', async () => {
  const step = kept(300, { workflowrunid: '77' });
  const compared = kept(0, { comparisonid: 5 });
  assert.match(formatTaskResult(step), /its files are deleted 5 minutes after the whole workflow run ends\. Save what the user needs now/);
  assert.match(formatTaskResult(compared), /its files are deleted right away, about half a minute after the last run of its comparison ends\. Save/);
  assert.match(toStructuredTaskResult(step).dataRetention.note, /5 minutes after the whole workflow run ends\./);
  const listed = await call({ listTasks: async () => ({ result: true, errors: [], total: '2', tasklist: [step, compared] }) }, 'list_tasks', {});
  assert.deepEqual(listed.lines.filter(line => line.startsWith('- **Content stays until:**')), [
    '- **Content stays until:** 5 minutes after the whole workflow run ends, by a Data Retention rule',
    '- **Content stays until:** about half a minute after the last run of its comparison ends, by a Data Retention rule',
  ]);
  assert.equal(formatTaskResult(kept(300, { workflowrunid: null, comparisonid: null })), formatTaskResult(kept(300)));
});

test('a turn that ended with tool calls says how long Wiro waits for the next turn', () => {
  const turn = keepseconds => kept(keepseconds, { outputs: [{ contenttype: 'raw', content: {
    prompt: 'What is the weather?', raw: '', thinking: [], answer: [], finishreason: 'tool_calls',
    segments: [{ type: 'function_call', id: 'fc-1', call_id: 'call-1', name: 'weather', arguments: '{"city":"Paris"}', status: 'completed' }],
  } }] });
  const waits = /\. This turn ended with tool calls, so Wiro first waits for the next turn, which takes their results, for an hour at most\.$/m;
  assert.match(formatTaskResult(turn(0)), waits);
  const structured = toStructuredTaskResult(turn(300));
  assert.match(structured.dataRetention.note, waits);
  assert.equal(structured.nextAction.tool, 'run_model');
  // A longer time covers the wait by itself.
  assert.doesNotMatch(formatTaskResult(turn(3600)), /for an hour at most/);
});

test('a run that still goes on says it too, so that its result is collected in time', async () => {
  const note = 'A Data Retention rule of this workspace covers this run: its answer and its files are deleted 1 hour after the run ends. Collect the result before that and save its files, since a later read finds nothing in it.';
  const running = kept(3600, { status: 'task_start', pexit: null, outputs: [], endtime: '0' });
  const read = await call(taskClient(running), 'get_task', { taskid: '1001' });
  assert.ok(read.lines.includes(note), read.text);
  assert.equal(read.data.dataRetention.note, note);
  assert.equal(read.data.nextAction.tool, 'wait_for_task');

  const timedOut = {
    ...taskClient(running),
    waitForTask: async () => { throw new TaskWaitTimeoutError(1000, detail(running)); },
  };
  for (const [name, args] of TASK_CALLS) {
    const pending = await call(timedOut, name, name === 'get_task' ? { ...args, wait_seconds: 1 } : args);
    assert.ok(pending.lines.includes('## Task Still Running'), `${name}\n${pending.text}`);
    assert.ok(pending.lines.includes(note), `${name}\n${pending.text}`);
  }

  // run_model without a wait passes on what Wiro's answer to the run request says, where it says it.
  const submit = answer => call({ runModel: async () => ({ result: true, errors: [], taskid: '1001', socketaccesstoken: 'task-token-1001', ...answer }) },
    'run_model', { model: 'google/nano-banana', params: { prompt: 'A cat' }, wait: false });
  const told = await submit({ keepseconds: 3600 });
  assert.ok(told.lines.includes(note), told.text);
  assert.equal(told.data.dataRetention.keepSeconds, 3600);
  const plain = await submit({});
  assert.doesNotMatch(plain.text, /Data Retention/);
  assert.equal(Object.hasOwn(plain.data, 'dataRetention'), false);
});

test('a run no rule covers reads as before, from an older Wiro API too', () => {
  const before = TASK;
  for (const row of [{ ...TASK, keepseconds: null, erasetime: null }, { ...TASK, keepseconds: '', erasetime: 0 }]) {
    assert.equal(formatTaskResult(row), formatTaskResult(before));
    assert.deepEqual(toStructuredTaskResult(row), toStructuredTaskResult(before));
  }
  assert.doesNotMatch(formatTaskResult(before), /Data Retention/);
  assert.equal(Object.hasOwn(toStructuredTaskResult(before), 'dataRetention'), false);
});

test('list_tasks marks each deleted run, says how long the others stay, and points to one that still has a result', async () => {
  const page = tasks => ({ listTasks: async () => ({ result: true, errors: [], total: String(tasks.length), tasklist: tasks }) });
  const { text, lines, data } = await call(page([erased({ id: '3' }), kept(86400, { id: '2' }), { ...TASK, id: '1' }]), 'list_tasks', {});
  assert.ok(lines.includes(`- **Status:** Completed; ${DELETED}`), text);
  assert.ok(lines.includes('- **Content stays until:** 1 day after the run ends, by a Data Retention rule'), text);
  assert.equal(lines.filter(line => line.startsWith('- **Content stays until:**')).length, 1);
  assert.equal(lines.at(-1), LISTED_NOTE);
  assert.doesNotMatch(text, /taskid: "3"/, 'nothing is left to open in it');
  assert.match(text, /taskid: "2"/);
  assert.equal(data.tasks[0].task.statusText, `Completed; ${DELETED}`);
  // A row's object was strict in earlier versions, so it takes no key of its own for this.
  assert.deepEqual(Object.keys(data.tasks[0]), Object.keys(data.tasks[2]));
  assert.deepEqual(data.nextAction.arguments, { taskid: '2' });

  const onlyDeleted = await call(page([erased()]), 'list_tasks', {});
  assert.equal(onlyDeleted.data.nextAction, undefined);
  const plain = await call(page([TASK]), 'list_tasks', {});
  assert.doesNotMatch(plain.text, /Data Retention/);
});

// ------------------------------------------------------------------------------------------------------- workflows

const CONTENTS = {
  version: '1',
  nodes: {
    'node-img': { type: 'run', id: 'node-img', tool: 'owner/image-model', depends: ['input'], input: {} },
    output: { type: 'display', id: 'output', depends: ['node-img'], input: {}, fields: { image: '$node-img.outputs' } },
  },
};
const STEP = {
  nodeId: 'node-img', tool: 'owner/image-model', kind: 'tool', status: 'completed', tasktoken: 'step-token',
  outputs: [{ url: IMAGE, contenttype: 'image/png', size: '1' }],
};
const RUN = { workflowtoken: 'run-1', workflowslug: 'product-ad-a1B2c', status: 'completed', canresume: false, contents: CONTENTS, totalcost: '1', chargedcost: '1' };
const EMPTY_STEP = { ...STEP, outputs: [] };

/** A client for one workflow run, with the routes it was asked for. */
function runClient(run, nodes = [STEP]) {
  const paths = [];
  return {
    paths,
    post: async path => {
      paths.push(path);
      assert.equal(path, '/Workflow/RunDetail', 'no other route is needed');
      return { result: true, errors: [], workflowrun: { ...RUN, ...run }, workflowrunnodes: nodes };
    },
  };
}

test('wait_for_workflow_run says that a run\'s content was deleted, and offers no resume and no open step', async () => {
  const fake = runClient({ status: 'failed', canresume: true, keepseconds: 3600, erasetime: ENDED + 3600 }, [EMPTY_STEP]);
  const { text, lines, data } = await call(fake, 'wait_for_workflow_run', { workflowtoken: 'run-1', wait_seconds: 0, debug_node_id: 'node-img' });
  assert.ok(lines.includes(`**Status:** failed; ${DELETED}`), text);
  assert.ok(lines.includes('The content of this workflow run was deleted on December 20, 2026 at 22:29 UTC by a Data Retention rule of this workspace: what its steps were given, their answers and their output files. It cannot be brought back. The workflow run itself stays as it ended, with its time, status and price. Do not run it again unless the user asks: a new run is a new charge.'), text);
  assert.ok(lines.includes('A Data Retention rule deleted what this step was given and what it answered.'), 'and its step has no debug text to read');
  assert.doesNotMatch(text, /not available|resume_workflow_run|can be resumed/);
  assert.equal(data.run.canResume, false);
  assert.equal(data.nextAction, undefined);
  assert.equal(data.debug.available, false);
  // The run's object was strict in earlier versions: the reasons of its missing outputs carry it.
  assert.deepEqual(data.run.outputs, {});
  assert.deepEqual(data.run.unresolvedOutputs, [{ field: 'image', reason: 'A Data Retention rule deleted the content of this run' }]);
  assert.equal(Object.hasOwn(data.run, 'retention'), false);
  assert.deepEqual(fake.paths, ['/Workflow/RunDetail']);

  // A run whose graph went with its content still says why there is nothing.
  const bare = toWorkflowRun({ ...RUN, contents: null, keepseconds: 0, erasetime: ENDED + 30 }, []);
  assert.deepEqual(bare.unresolvedOutputs, [{ field: 'outputs', reason: 'A Data Retention rule deleted the content of this run' }]);
});

test('a workflow run that keeps its content for a while says how long, in its text', async () => {
  const ended = await call(runClient({ keepseconds: 604800, erasetime: null }), 'wait_for_workflow_run', { workflowtoken: 'run-1', wait_seconds: 0 });
  assert.ok(ended.lines.includes('A Data Retention rule of this workspace covers this workflow run: its outputs and its files are deleted 7 days after the run ended. Save what the user needs before that: the links stop working then.'), ended.text);
  assert.ok(ended.text.includes(IMAGE));

  const running = await call(runClient({ status: 'running', keepseconds: 0, erasetime: null }, [{ ...STEP, status: 'running', outputs: [] }]), 'wait_for_workflow_run', { workflowtoken: 'run-1', wait_seconds: 0 });
  assert.ok(running.lines.includes('A Data Retention rule of this workspace covers this workflow run: its outputs and its files are deleted right away, about half a minute after the run ends. Collect the result before that and save its files, since a later read finds nothing in it.'), running.text);
  assert.equal(running.data.nextAction.tool, 'wait_for_workflow_run');

  const plain = toWorkflowRun(RUN, [STEP]);
  assert.equal(Object.hasOwn(plain, 'retention'), false);
  assert.equal(structuredWorkflowRun(plain), plain);
  assert.doesNotMatch(formatWorkflowRun(plain), /Data Retention/);
  assert.deepEqual(structuredWorkflowRun(toWorkflowRun({ ...RUN, keepseconds: 300 }, [STEP])), plain, 'its structured form is the one of a run no rule covers');
});

test('list_workflow_runs marks a deleted run, offers no resume of it, and points to one with outputs', async () => {
  const history = rows => ({ post: async path => {
    assert.equal(path, '/Workflow/RunHistory');
    return { result: true, errors: [], total: rows.length, workflowruns: rows };
  } });
  const listed = { workflowtitle: 'Ad', status: 'completed', canresume: false, totalcost: '1', chargedcost: '1', startedAt: String((ENDED - 4) * 1000) };
  const { text, lines, data } = await call(history([
    { ...listed, workflowtoken: 'run-3', status: 'failed', canresume: true, keepseconds: 0, erasetime: ENDED + 30 },
    { ...listed, workflowtoken: 'run-2', keepseconds: 604800, erasetime: null },
    { ...listed, workflowtoken: 'run-1' },
  ]), 'list_workflow_runs', {});
  assert.ok(lines.includes(`- \`Ad\`: failed, $1, started 2026-12-20T21:29:36.000Z (token \`run-3\`); ${DELETED}`), text);
  assert.ok(lines.includes('- `Ad`: completed, $1, started 2026-12-20T21:29:36.000Z (token `run-2`); its outputs stay until 7 days after the run ends'), text);
  assert.ok(lines.includes('- `Ad`: completed, $1, started 2026-12-20T21:29:36.000Z (token `run-1`)'), text);
  assert.equal(lines.at(-1), LISTED_NOTE);
  assert.equal(data.runs[0].canResume, false);
  assert.deepEqual(Object.keys(data.runs[0]), Object.keys(data.runs[2]), 'the text alone says it: a row was strict in earlier versions');
  assert.equal(data.nextAction.arguments.workflowtoken, 'run-2');

  const plain = await call(history([{ ...listed, workflowtoken: 'run-1' }]), 'list_workflow_runs', {});
  assert.doesNotMatch(plain.text, /Data Retention|outputs stay/);
});

// ---------------------------------------------------------------------------------------------------------- Studio

const STUDIO_ROW = {
  id: 7,
  status: 'task_postprocess_end',
  terminal: true,
  success: true,
  model: { slugowner: 'google', slugproject: 'nano-banana' },
  parameters: { prompt: 'A cat' },
  outputs: [{ url: IMAGE, contenttype: 'image/png', size: '1' }],
  totalcost: '0.03',
  chargedcost: '0.03',
  discountamount: '0',
  createtime: String(ENDED - 6),
};

test('list_studio_results marks a deleted model run and says how long the others stay', async () => {
  const { text, lines, data } = await call({ post: async path => {
    assert.equal(path, '/Studio/Tasks');
    return { result: true, errors: [], tasks: [
      { ...STUDIO_ROW, id: 9, parameters: {}, outputs: [], keepseconds: 259200, erasetime: ENDED + 259200 },
      { ...STUDIO_ROW, id: 8, keepseconds: 259200, erasetime: null },
      STUDIO_ROW,
    ] };
  } }, 'list_studio_results', {});
  assert.ok(lines.includes(`- \`google/nano-banana\` completed; ${DELETED} ($0.03) created 2026-12-20T21:29:34.000Z`), text);
  assert.equal(lines.filter(line => line === '  - Content stays until 3 days after the run ends, by a Data Retention rule').length, 1, text);
  assert.equal(data.runs[0].contentDeletedAt, '2026-12-23T21:29:40.000Z');
  assert.deepEqual(data.runs[0].outputs, []);
  for (const run of data.runs.slice(1)) assert.deepEqual(Object.keys(run).filter(key => /keep|delete|retention/i.test(key)), [], 'a run whose content is there takes no new key');

  const plain = toStudioRun(STUDIO_ROW);
  assert.doesNotMatch(formatStudioRun(plain), /Data Retention/);
  assert.equal(structuredStudioRun(plain), plain);
  assert.equal(Object.hasOwn(structuredStudioRun(toStudioRun({ ...STUDIO_ROW, keepseconds: 300 })), 'keepSeconds'), false);
});

// ------------------------------------------------------------------------------------------------ earlier listings

// A client keeps the output schemas it listed and refuses a result with a key they do not name
// (output-schema-new-keys.test.mjs). An object that was strict in an earlier version therefore gets no new key.
test('a client that listed an earlier version takes the results of covered and deleted runs', async () => {
  const fake = {
    ...taskClient(erased()),
    listTasks: async () => ({ result: true, errors: [], total: '2', tasklist: [erased(), kept(300)] }),
    post: async path => (path === '/Workflow/RunDetail'
      ? { result: true, errors: [], workflowrun: { ...RUN, keepseconds: 300, erasetime: ENDED + 300 }, workflowrunnodes: [EMPTY_STEP] }
      : { result: true, errors: [], total: 1, workflowruns: [{ ...RUN, keepseconds: 300, erasetime: ENDED + 300 }] }),
  };
  await withClient(fake, async client => {
    for (const [name, args] of [
      ['get_task', { taskid: '1001' }], ['list_tasks', {}], ['wait_for_workflow_run', { workflowtoken: 'run-1', wait_seconds: 0 }], ['list_workflow_runs', {}],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, `${name}: ${textOf(result)}`);
      assert.match(textOf(result), /its content was deleted by a Data Retention rule/, name);
    }
  }, schemaOf => {
    delete schemaOf('get_task').properties.dataRetention;
    const run = schemaOf('wait_for_workflow_run').properties.run;
    const row = schemaOf('list_workflow_runs').properties.runs.items;
    for (const object of [run, row]) {
      assert.notEqual(object.additionalProperties, false, 'this version\'s own listing takes a key a later version adds');
      object.additionalProperties = false;
    }
  });
});
