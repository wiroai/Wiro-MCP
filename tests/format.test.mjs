import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatModelList,
  formatModelSchema,
  formatPrice,
  formatPricing,
  formatTaskList,
  formatTaskPending,
  formatTaskResult,
  taskStatusText,
} from '../dist/utils/format.js';
import {
  createTaskContent,
  toStructuredModel,
  toStructuredModelDetail,
} from '../dist/utils/structured.js';

test('formatTaskResult renders image outputs directly in chat', () => {
  const text = formatTaskResult({
    id: '123',
    socketaccesstoken: 'task-token',
    parameters: {},
    status: 'task_postprocess_end',
    pexit: '0',
    debugoutput: '',
    starttime: '',
    endtime: '',
    elapsedseconds: '4',
    totalcost: '0.01',
    outputs: [{
      name: 'result.png',
      contenttype: 'image/png',
      size: '2048',
      url: 'https://cdn.example/result.png',
    }],
  });

  assert.match(text, /\*\*Result:\*\* Success/);
  assert.match(text, /!\[result\.png\]\(https:\/\/cdn\.example\/result\.png\)/);
  assert.match(text, /\[Open image\]\(https:\/\/cdn\.example\/result\.png\)/);
});

// A status code told the person nothing: Studio answered "Status: task_postprocess_end" and an agent "status:
// task_output". Every status line says where the task is in words; the code stays in the structured result.
test('task status lines say where the task is in words, never its status code', () => {
  const task = overrides => ({
    id: '123',
    socketaccesstoken: 'task-token',
    parameters: {},
    status: 'task_output',
    pexit: '',
    debugoutput: '',
    starttime: '',
    endtime: '',
    elapsedseconds: '',
    totalcost: '',
    outputs: [],
    ...overrides,
  });
  const words = {
    task_queue: 'Queued: waiting for a worker',
    task_accept: 'Starting: a worker took it',
    task_preprocess_start: 'Starting: preparing its inputs',
    task_preprocess_end: 'Starting: its inputs are ready',
    task_assign: 'Starting: loading the model',
    task_start: 'Running',
    task_output: 'Running: producing output',
    task_error: 'Waiting to run again: an error stopped it before it ran',
    task_output_full: 'Finishing',
    task_error_full: 'Finishing',
    task_end: 'Finishing: the model is done, and its outputs come next',
    task_postprocess_start: 'Finishing: preparing its outputs',
    task_cancel: 'Cancelled',
    task_kill: 'Cancelled',
    task_killed: 'Cancelled',
  };
  for (const [status, text] of Object.entries(words)) assert.equal(taskStatusText({ status }), text, status);
  // A finished task reads by its exit code; one whose code is not known yet reads Finished.
  assert.equal(taskStatusText({ status: 'task_postprocess_end', pexit: '0' }), 'Completed');
  assert.equal(taskStatusText({ status: 'task_postprocess_end', pexit: '1' }), 'Failed');
  assert.equal(taskStatusText({ status: 'task_postprocess_end', pexit: '' }), 'Finished');
  // A status this list does not know is still in progress, as its state says; none at all is unknown.
  assert.equal(taskStatusText({ status: 'task_new_step' }), 'In progress');
  assert.equal(taskStatusText({ status: 'constructor' }), 'In progress');
  assert.equal(taskStatusText({ status: '' }), 'Unknown');
  assert.equal(taskStatusText({}), 'Unknown');

  const done = formatTaskResult(task({ status: 'task_postprocess_end', pexit: '0' }));
  assert.match(done, /\*\*Status:\*\* Completed\n/);
  assert.match(done, /\*\*Result:\*\* Success/);
  const running = formatTaskResult(task());
  assert.match(running, /\*\*Status:\*\* Running: producing output\n/);
  const pending = formatTaskPending({ taskid: '123', status: 'task_queue', timeoutSeconds: 10 });
  assert.match(pending, /\*\*Last Status:\*\* Queued: waiting for a worker\n/);
  const list = formatTaskList([
    task({ status: 'task_cancel' }),
    task({ id: '124', status: 'task_postprocess_end', pexit: '1' }),
  ], 2);
  assert.match(list, /### Task 123\n[^#]*- \*\*Status:\*\* Cancelled\n/);
  assert.match(list, /### Task 124\n[^#]*- \*\*Status:\*\* Failed\n/);
  for (const text of [done, running, pending, list]) assert.doesNotMatch(text, /task_[a-z_]+/, text);
});

test('completed media asks the assistant to present resource links to the user', () => {
  const content = createTaskContent('Task complete.', {
    id: '123',
    socketaccesstoken: 'task-token',
    parameters: {},
    status: 'task_postprocess_end',
    pexit: '0',
    debugoutput: '',
    starttime: '',
    endtime: '',
    elapsedseconds: '4',
    totalcost: '0.01',
    outputs: [{
      name: 'result.png',
      contenttype: 'image/png',
      size: '2048',
      url: 'https://cdn.example/result.png',
    }],
  });

  const deliveryInstruction = content.find(block => block.type === 'text'
    && block.annotations?.audience?.includes('assistant'));
  const media = content.find(block => block.type === 'resource_link');

  assert.match(deliveryInstruction?.text ?? '', /Present every generated media output/);
  assert.deepEqual(deliveryInstruction?.annotations, {
    audience: ['assistant'],
    priority: 1,
  });
  assert.equal(media?.uri, 'https://cdn.example/result.png');
  assert.match(media?.description ?? '', /Present this media/);
  assert.deepEqual(media?.annotations, {
    audience: ['user', 'assistant'],
    priority: 1,
  });
});

test('running tasks do not ask the assistant to present unfinished media', () => {
  const content = createTaskContent('Task running.', {
    id: '123',
    socketaccesstoken: 'task-token',
    parameters: {},
    status: 'task_start',
    pexit: '',
    debugoutput: '',
    starttime: '',
    endtime: '',
    elapsedseconds: '4',
    totalcost: '0.01',
    outputs: [],
  });

  assert.equal(content.some(block => block.type === 'text'
    && block.annotations?.audience?.includes('assistant')), false);
});

test('formatTaskResult keeps DB task_error non-terminal', () => {
  const text = formatTaskResult({
    id: '123',
    socketaccesstoken: 'task-token',
    parameters: {},
    status: 'task_error',
    pexit: '',
    debugoutput: '',
    debugerror: 'User has no output folder',
    starttime: '',
    endtime: '',
    elapsedseconds: '0',
    totalcost: '0',
    outputs: [],
  });

  assert.doesNotMatch(text, /\*\*Result:\*\*/);
  assert.match(text, /User has no output folder/);
});

test('formatTaskPending tells the assistant to resume instead of rerun', () => {
  const text = formatTaskPending({
    taskid: '123',
    tasktoken: 'task-token',
    status: 'task_start',
    timeoutSeconds: 45,
  });

  assert.match(text, /wait_for_task/);
  assert.match(text, /Do not call `run_model` again/);
  assert.match(text, /task-token/);
});

test('formatTaskResult shows the task token and what the wallet was charged', () => {
  const base = {
    id: '123',
    socketaccesstoken: 'task-token',
    parameters: {},
    status: 'task_postprocess_end',
    pexit: '0',
    debugoutput: 'Hello',
    starttime: '',
    endtime: '',
    elapsedseconds: '2',
    totalcost: '0.05',
    outputs: [],
  };
  assert.match(formatTaskResult(base), /\*\*Task Token:\*\* task-token/);
  // A successful task reads as finished a moment before its charge is recorded.
  assert.match(formatTaskResult(base), /\*\*Cost:\*\* \$0\.05 list price; the charged amount is not recorded yet$/m);
  assert.match(formatTaskResult({ ...base, chargedcost: null }), /\$0\.05 list price; the charged amount is not recorded yet/);
  assert.match(formatTaskResult({ ...base, chargedcost: '0.0400000' }), /\*\*Cost:\*\* \$0\.04 charged \(list price \$0\.05\)/);
  assert.match(formatTaskResult({ ...base, chargedcost: '0.05' }), /\*\*Cost:\*\* \$0\.05$/m);
  assert.match(formatTaskResult({ ...base, pexit: '1', chargedcost: '0' }), /\*\*Cost:\*\* \$0 \(not charged\)/);
  // A cancelled task can still be charged when work it had started ends.
  const cancelled = formatTaskResult({ ...base, status: 'task_cancel', pexit: '', chargedcost: '0' });
  assert.match(cancelled, /\*\*Cost:\*\* no charge recorded yet/);
  assert.doesNotMatch(cancelled, /not charged/);
});

test('formatTaskResult calls a task cancelled while queued free, and only that one', () => {
  const cancelled = {
    id: '123',
    socketaccesstoken: 'task-token',
    parameters: {},
    status: 'task_cancel',
    pexit: '',
    debugoutput: '',
    starttime: '0',
    endtime: '',
    elapsedseconds: '0',
    totalcost: '0.05',
    chargedcost: '0',
    outputs: [],
  };
  // No worker took it, so it never ran.
  assert.match(formatTaskResult({ ...cancelled, accepttime: '0' }), /\*\*Cost:\*\* \$0 \(cancelled while queued, not charged\)$/m);
  assert.match(formatTaskResult({ ...cancelled, accepttime: 0, chargedcost: undefined }), /\*\*Cost:\*\* \$0 \(cancelled while queued, not charged\)$/m);
  // Stopped after a worker took it, even before it started: a charge can still come.
  const running = formatTaskResult({ ...cancelled, accepttime: '1761700000' });
  assert.match(running, /\*\*Cost:\*\* no charge recorded yet/);
  assert.doesNotMatch(running, /not charged/);
  // A row without accepttime is never shown as free.
  const missing = formatTaskResult(cancelled);
  assert.match(missing, /\*\*Cost:\*\* no charge recorded yet/);
  assert.doesNotMatch(missing, /not charged/);
  // A charge Wiro reports still shows.
  assert.match(formatTaskResult({ ...cancelled, accepttime: '0', chargedcost: '0.05' }), /\*\*Cost:\*\* \$0\.05$/m);
});

test('formatTaskList keeps history concise and points to get_task', () => {
  const text = formatTaskList([{
    id: '123',
    socketaccesstoken: 'task-token',
    parameters: { prompt: 'must not be rendered' },
    status: 'task_postprocess_end',
    pexit: '0',
    debugoutput: 'must not be rendered',
    starttime: '2026-08-01T10:00:00Z',
    endtime: '2026-08-01T10:00:04Z',
    elapsedseconds: '4',
    totalcost: '0.01',
    modelslugowner: 'owner',
    modelslugproject: 'model',
    outputs: [{
      name: 'result.png',
      contenttype: 'image/png',
      size: '2048',
      url: 'https://cdn.example/result.png',
    }],
  }], 1, 0);

  assert.match(text, /Task History \(1 total\)/);
  assert.match(text, /owner\/model/);
  assert.match(text, /get_task/);
  assert.doesNotMatch(text, /must not be rendered/);
});

// A catalog row with its price fields as Tool/Detail returns them.
function catalogModel(slug, dynamicprice) {
  const [owner, project] = slug.split('/');
  return {
    cleanslugowner: owner,
    cleanslugproject: project,
    title: slug,
    categories: ['tool'],
    parameters: null,
    dynamicprice,
    approximatelycost: 0,
    cps: 0,
  };
}

const searchPricingLine = model => formatModelList([model])
  .split('\n')
  .find(line => line.startsWith('- **Pricing:**'));

// The Pricing section, up to the next section (Parameters or Usage).
function schemaPricing(model) {
  const text = formatModelSchema(model);
  const start = text.indexOf('### Pricing');
  return text.slice(start, text.indexOf('\n### ', start)).trim();
}

const NANO_NOTE = 'Pricing is token-based: input $0.2 per 1M tokens, output $1.25 per 1M tokens. Image inputs are billed as input tokens. If web search is enabled, each search call costs an additional $0.01. Final cost depends on your prompt, attached images, and response length.';

test('a price set when the run ends shows the rates from its note instead of $0', () => {
  const model = catalogModel('openai/gpt-5-4-nano', [{ inputs: {}, price: 0, priceMethod: 'reported-price', note: NANO_NOTE }]);
  const pricing = `Set when the run ends: ${NANO_NOTE}`;

  assert.equal(formatPricing(model), pricing);
  assert.equal(searchPricingLine(model), `- **Pricing:** ${pricing}`);
  assert.equal(schemaPricing(model), `### Pricing\n${pricing}`);
  assert.doesNotMatch(`${formatModelList([model])}\n${formatModelSchema(model)}`, /\$0 \/|model-reported|usage-based/);

  const structured = toStructuredModel(model);
  assert.equal(structured.pricing, pricing);
  assert.equal(structured.estimatedCostUsd, null);
  assert.equal(toStructuredModelDetail(model).model.estimatedCostUsd, null);
  assert.deepEqual(toStructuredModelDetail(model).model.pricingNotes, [NANO_NOTE]);

  // The note is shown on one line, without the spaces around it.
  const spaced = catalogModel('openai/gpt-5-4-nano', [{ inputs: {}, price: 0, priceMethod: 'reported-price', note: `\n  ${NANO_NOTE.replace('tokens. Image', 'tokens.\n\n   Image')}  ` }]);
  assert.equal(formatPricing(spaced), pricing);
});

test('a price set when the run ends without a note says the finished task shows the cost', () => {
  for (const note of [undefined, '', '  \n ']) {
    const row = { inputs: {}, price: 0, priceMethod: 'reported-price', ...(note === undefined ? {} : { note }) };
    const model = catalogModel('openai/gpt-5-4-nano', JSON.stringify([row]));
    const pricing = 'Set when the run ends. The finished task shows the cost.';

    assert.equal(formatPricing(model), pricing);
    assert.equal(schemaPricing(model), `### Pricing\n${pricing}`);
    assert.doesNotMatch(`${formatModelList([model])}\n${formatModelSchema(model)}`, /\$0/);
    assert.equal(toStructuredModel(model).pricing, pricing);
    assert.equal(toStructuredModel(model).estimatedCostUsd, null);
  }
});

test('a live model is priced by the rates in its note, never as $0 per turn', () => {
  const note = "Voice session $0.05 per minute, billed per second. When the voice model delegates, the backend model's tokens are billed separately at the selected backend model's rate. Each web search costs an additional $0.01.";
  const model = catalogModel('openai/gpt-live-1', [{ inputs: {}, price: 0, priceMethod: 'per-realtime-turn', note }]);
  const pricing = `Billed turn by turn during the live session. Rates: ${note}`;

  assert.equal(formatPricing(model), pricing);
  assert.equal(searchPricingLine(model), `- **Pricing:** ${pricing}`);
  assert.equal(schemaPricing(model), `### Pricing\n${pricing}`);
  assert.equal(toStructuredModel(model).pricing, pricing);
  assert.equal(toStructuredModelDetail(model).model.pricing, pricing);
  assert.equal(toStructuredModel(model).estimatedCostUsd, null);
  assert.doesNotMatch(`${formatModelList([model])}\n${formatModelSchema(model)}`, /\$0 \/|per (conversation )?turn\b/);

  // Without a note, a live model still has no $0 price.
  const bare = catalogModel('openai/gpt-live-1', JSON.stringify([{ inputs: {}, price: 0, priceMethod: 'per-realtime-turn' }]));
  assert.equal(formatPricing(bare), 'Billed turn by turn during the live session. No fixed price per run.');
  assert.equal(schemaPricing(bare), '### Pricing\nBilled turn by turn during the live session. No fixed price per run.');
});

const PIXEL_RULES = 'Pixels are counted in blocks of 1024 x 1024 (1,048,576 pixels), and part of a block counts as a whole one: 1000 x 1050 is 2 blocks. Only the first output image is measured.';

test('a model priced per output megapixel shows its extra block and input image prices', () => {
  const model = catalogModel('black-forest-labs/flux-2-max', [
    { inputs: { inputImage: 'QUANTITY:0' }, price: 0.07, priceMethod: 'per-output-megapixel', priceExtra: 0.03, priceInput: 0 },
    { inputs: { inputImage: 'QUANTITY:1' }, price: 0.07, priceMethod: 'per-output-megapixel', priceExtra: 0.03, priceInput: 0.03 },
  ]);
  const pricing = '$0.07 per run for an output image up to 1024 x 1024 pixels, plus $0.03 per further 1024 x 1024 block, '
    + 'plus $0.03 per 1024 x 1024 block of each input image (at most 4 blocks per image)';

  assert.equal(formatPricing(model), pricing);
  assert.equal(searchPricingLine(model), `- **Pricing:** ${pricing}`);
  assert.equal(toStructuredModel(model).pricing, pricing);
  assert.equal(toStructuredModelDetail(model).model.pricing, `${pricing}. ${PIXEL_RULES}`);
  assert.equal(schemaPricing(model), [
    '### Pricing (per output megapixel)',
    PIXEL_RULES,
    '- No `inputImage`: $0.07 for the first block of the output image, plus $0.03 for each further block.',
    '- With `inputImage`: $0.07 for the first block of the output image, plus $0.03 for each further block, plus $0.03 per block of each input image, at most 4 blocks ($0.12) per image.',
    '- Example: a 1440 x 1440 output with no input image is 2 blocks, so $0.1.',
  ].join('\n'));
  assert.doesNotMatch(`${formatModelList([model])}\n${formatModelSchema(model)}`, /per pixel\b|qty:/);
  assert.equal(toStructuredModel(model).estimatedCostUsd, null);
  assert.equal(toStructuredModelDetail(model).model.estimatedCostUsd, null);
});

test('a row priced per output megapixel without extra prices shows only the first block', () => {
  for (const extras of [{}, { priceExtra: 0, priceInput: 0 }]) {
    const model = catalogModel('black-forest-labs/flux-2-max', [{ inputs: {}, price: 0.07, priceMethod: 'per-output-megapixel', ...extras }]);
    const pricing = '$0.07 per run for an output image up to 1024 x 1024 pixels';

    assert.equal(formatPricing(model), pricing);
    assert.equal(toStructuredModel(model).pricing, pricing);
    assert.equal(toStructuredModelDetail(model).model.pricing, `${pricing}. ${PIXEL_RULES}`);
    assert.equal(schemaPricing(model), [
      '### Pricing (per output megapixel)',
      PIXEL_RULES,
      '- Every run: $0.07 for the first block of the output image.',
      '- Example: a 1440 x 1440 output with no input image is 2 blocks, so $0.07.',
    ].join('\n'));
  }
});

test('per-run prices keep their range and table', () => {
  const model = catalogModel('blackforestlabs/flux-3', [
    { inputs: { resolution: 'hd', duration: '5' }, price: 0.85, priceMethod: 'per-run' },
    { inputs: { resolution: 'fhd', duration: '20' }, price: 5.8, priceMethod: 'per-run' },
  ]);

  assert.equal(formatPricing(model), '$0.85 to $5.8 / per run');
  assert.equal(schemaPricing(model), [
    '### Pricing (per run)',
    '| resolution | duration | Price |',
    '| --- | --- | --- |',
    '| hd | 5 | $0.85 |',
    '| fhd | 20 | $5.8 |',
  ].join('\n'));
  assert.equal(toStructuredModel(model).estimatedCostUsd, null);
});

test('a price table shows row values that are numbers', () => {
  const model = catalogModel('ace-step/text-to-song-ace-step1-5', [
    { inputs: { duration: 10 }, price: 0.005, priceMethod: 'per-run' },
    { inputs: { duration: 30 }, price: 0.015, priceMethod: 'per-run' },
  ]);

  assert.equal(formatPricing(model), '$0.005 to $0.015 / per run');
  assert.equal(schemaPricing(model), [
    '### Pricing (per run)',
    '| duration | Price |',
    '| --- | --- |',
    '| 10 | $0.005 |',
    '| 30 | $0.015 |',
  ].join('\n'));
});

test('estimatedCostUsd is a run estimate only when there is one above 0', () => {
  const estimated = { ...catalogModel('qwen/qwen-image-2-1'), approximatelycost: 0.051095 };
  assert.equal(formatPricing(estimated), '~$0.051095 per run (estimated)');
  assert.equal(toStructuredModel(estimated).estimatedCostUsd, 0.051095);

  // A model without finished runs has 0, which is no estimate.
  assert.equal(toStructuredModel(catalogModel('iic/cosyvoice-300m')).estimatedCostUsd, null);

  const { approximatelycost, ...unsent } = catalogModel('qwen/qwen-image-2-1');
  assert.equal('estimatedCostUsd' in toStructuredModel(unsent), false);
});

// One test per price method. Rows the run bills by their own price print it with
// its unit; their notes are added.
test('per-run, per-output-file and per-output-video-second prices print with their unit and the notes of their rows', () => {
  const nano = catalogModel('google/nano-banana-pro', '[{"inputs":{"resolution":"1K"},"price":0.14,"priceMethod":"per-output-file"},{"inputs":{"resolution":"2K"},"price":0.14,"priceMethod":"per-output-file"},{"inputs":{"resolution":"4K"},"price":0.24,"priceMethod":"per-output-file"}]');
  assert.equal(searchPricingLine(nano), '- **Pricing:** $0.14 to $0.24 / per output file');
  assert.equal(schemaPricing(nano), '### Pricing (per output file)\n| resolution | Price |\n| --- | --- |\n| 1K | $0.14 |\n| 2K | $0.14 |\n| 4K | $0.24 |');

  const avatar = catalogModel('pruna/p-video-avatar', '[{"inputs":{"resolution":"720p"},"price":0.025,"priceMethod":"per-output-video-second"},{"inputs":{"resolution":"1080p"},"price":0.045,"priceMethod":"per-output-video-second"}]');
  assert.equal(searchPricingLine(avatar), '- **Pricing:** $0.025 to $0.045 / per second of output video');
  assert.equal(schemaPricing(avatar), '### Pricing (per second of output video)\n| resolution | Price |\n| --- | --- |\n| 720p | $0.025 |\n| 1080p | $0.045 |');

  // Notes that differ by row get a column, as the model's page shows them.
  const mesh = catalogModel('tencent/hunyuan3d-2-1', '[{"inputs":{"generate_texture":"true"},"price":0.9,"priceMethod":"per-run","note":"$0.9 for textured mesh"},{"inputs":{"generate_texture":"false"},"price":0.3,"priceMethod":"per-run","note":"$0.30 for untextured white mesh."}]');
  assert.equal(searchPricingLine(mesh), '- **Pricing:** $0.3 to $0.9 / per run');
  assert.equal(schemaPricing(mesh), [
    '### Pricing (per run)',
    '| generate_texture | Price | Note |',
    '| --- | --- | --- |',
    '| true | $0.9 | $0.9 for textured mesh |',
    '| false | $0.3 | $0.30 for untextured white mesh. |',
  ].join('\n'));
  assert.deepEqual(toStructuredModelDetail(mesh).model.pricingNotes, ['$0.9 for textured mesh', '$0.30 for untextured white mesh.']);

  // A $0 price per run is the charge, and its note follows it.
  const free = catalogModel('xiaomimimo/mimo-2-5-tts', '[{"inputs":{},"price":0,"priceMethod":"per-run","note":"Xiaomi currently offers this model for free. Price might change"}]');
  assert.equal(searchPricingLine(free), '- **Pricing:** $0 / per run');
  assert.equal(schemaPricing(free), '### Pricing (per run)\n$0 / per run\nNote: Xiaomi currently offers this model for free. Price might change');
  assert.equal(toStructuredModel(free).pricing, '$0 / per run');

  // A note shared by every row is shown once, after the table.
  const shared = catalogModel('acme/video', [
    { inputs: { resolution: '720p' }, price: 0.1, priceMethod: 'per-run', note: 'Same | note.' },
    { inputs: { resolution: '1080p' }, price: 0.2, priceMethod: 'per-run', note: 'Same | note.' },
  ]);
  assert.equal(schemaPricing(shared), '### Pricing (per run)\n| resolution | Price |\n| --- | --- |\n| 720p | $0.1 |\n| 1080p | $0.2 |\n\nNote: Same | note.');
  assert.equal('pricingNotes' in toStructuredModelDetail(nano).model, false);
});

test('a price per second of run time says so', () => {
  const model = catalogModel('acme/upscaler', [{ inputs: {}, price: 0.0006, priceMethod: 'per-run-second' }]);
  assert.equal(formatPricing(model), '$0.0006 / per second of run time');
  assert.equal(schemaPricing(model), '### Pricing (per second of run time)\n$0.0006 / per second of run time');
});

test('a price per token says input and output tokens count together, with its note', () => {
  const model = catalogModel('google/gemini-2-5-tts', '[{"inputs":{},"price":0.00001,"priceMethod":"per-total-token","note":"Final costs are determined after the task is finished. Cost per token is $0.00001"}]');
  const rule = 'Input and output tokens count together, and generated audio counts as output tokens, so the total is known only when the run ends.';

  assert.equal(searchPricingLine(model), '- **Pricing:** $0.00001 / per input and output token');
  assert.equal(schemaPricing(model), [
    '### Pricing (per input and output token)',
    '$0.00001 / per input and output token',
    rule,
    'Note: Final costs are determined after the task is finished. Cost per token is $0.00001',
  ].join('\n'));
  assert.equal(toStructuredModelDetail(model).model.pricing, `$0.00001 / per input and output token. ${rule}`);
});

test('a price per prompt character counts the whole prompt value', () => {
  const rule = 'Every character of the `prompt` value counts, including the brackets, keys and quotes of a JSON prompt.';
  const dialogue = catalogModel('elevenlabs/eleven-v4-dialogue', '[{"inputs":{},"price":0.00008,"priceMethod":"per-input-character"}]');
  assert.equal(formatPricing(dialogue), '$0.00008 / per prompt character');
  assert.equal(schemaPricing(dialogue), `### Pricing (per prompt character)\n$0.00008 / per prompt character\n${rule}`);

  // After a table, a blank line keeps the rule out of it.
  const speech = catalogModel('elevenlabs/text-to-speech', '[{"inputs":{"model":"eleven_flash_v2_5"},"price":0.00005,"priceMethod":"per-input-character"},{"inputs":{"model":"eleven_flash_v2"},"price":0.00005,"priceMethod":"per-input-character"},{"inputs":{"model":"eleven_multilingual_v2"},"price":0.0001,"priceMethod":"per-input-character"},{"inputs":{"model":"eleven_v3"},"price":0.0001,"priceMethod":"per-input-character"}]');
  assert.equal(formatPricing(speech), '$0.00005 to $0.0001 / per prompt character');
  assert.match(schemaPricing(speech), new RegExp(`\\| eleven_v3 \\| \\$0\\.0001 \\|\\n\\n${rule.replace(/[.`]/g, '\\$&')}$`));
});

const AUDIO_INPUTS = 'Every audio input counts for its length: `inputAudio`, `inputAudioUrl` and each file of `inputAudioUrlMultiple`.';
const VIDEO_INPUTS = 'Every video input counts for its length: `inputVideo`, `inputVideoUrl` and each file of `inputVideoMultiple` and `inputVideoUrlMultiple`.';

test('a price per second of input audio names the inputs it measures', () => {
  const music = catalogModel('wiro/video-background-music-v2', '[{"inputs":{},"price":0.008,"priceMethod":"per-input-audio-second"}]');
  assert.equal(searchPricingLine(music), '- **Pricing:** $0.008 / per second of input audio');
  assert.equal(schemaPricing(music), `### Pricing (per second of input audio)\n$0.008 / per second of input audio\n${AUDIO_INPUTS}`);
  assert.equal(toStructuredModelDetail(music).model.pricing, `$0.008 / per second of input audio. ${AUDIO_INPUTS}`);

  // A cap counts each input at most that long.
  const capped = catalogModel('acme/transcribe', [{ inputs: {}, price: 0.0005, priceMethod: 'per-input-audio-second', maxSeconds: 600 }]);
  assert.equal(schemaPricing(capped), `### Pricing (per second of input audio)\n$0.0005 / per second of input audio\n${AUDIO_INPUTS}\nEach input counts at most 600 seconds.`);
});

test('a price per second of input video names the inputs it measures and the cap on each one', () => {
  const vsr = catalogModel('kandinskylab/kandinsky-6-0-vsr-2-0', '[{"inputs":{"resolution":"720p"},"price":0.015,"priceMethod":"per-input-video-second","maxSeconds":60},{"inputs":{"resolution":"1080p"},"price":0.025,"priceMethod":"per-input-video-second","maxSeconds":60}]');
  assert.equal(searchPricingLine(vsr), '- **Pricing:** $0.015 to $0.025 / per second of input video');
  assert.equal(schemaPricing(vsr), [
    '### Pricing (per second of input video)',
    '| resolution | Price |',
    '| --- | --- |',
    '| 720p | $0.015 |',
    '| 1080p | $0.025 |',
    '',
    VIDEO_INPUTS,
    'Each input counts at most 60 seconds.',
  ].join('\n'));
  assert.equal(toStructuredModelDetail(vsr).model.pricing, `$0.015 to $0.025 / per second of input video. ${VIDEO_INPUTS} Each input counts at most 60 seconds.`);
  assert.equal(toStructuredModel(vsr).estimatedCostUsd, null);

  // Caps that differ go with their rows.
  const split = catalogModel('acme/vsr', [
    { inputs: { resolution: '1080p' }, price: 0.025, priceMethod: 'per-input-video-second', maxSeconds: 60 },
    { inputs: { resolution: '2160p' }, price: 0.05, priceMethod: 'per-input-video-second', maxSeconds: 20 },
  ]);
  assert.match(schemaPricing(split), /\| 1080p \| \$0\.025, each input at most 60 seconds \|\n\| 2160p \| \$0\.05, each input at most 20 seconds \|\n\n/);
  assert.doesNotMatch(schemaPricing(split), /^Each input counts/m);
  assert.equal(toStructuredModelDetail(split).model.pricing, `$0.025 to $0.05 / per second of input video. ${VIDEO_INPUTS} Each input counts at most 20 or 60 seconds, depending on the settings.`);

  // A row without a cap counts the whole input.
  const some = catalogModel('acme/vsr', [
    { inputs: { resolution: '1080p' }, price: 0.025, priceMethod: 'per-input-video-second' },
    { inputs: { resolution: '2160p' }, price: 0.05, priceMethod: 'per-input-video-second', maxSeconds: 20 },
  ]);
  assert.match(schemaPricing(some), /\| 1080p \| \$0\.025 \|\n\| 2160p \| \$0\.05, each input at most 20 seconds \|/);
  assert.match(toStructuredModelDetail(some).model.pricing, / With some settings each input counts at most 20 seconds\.$/);

  // Without a cap nothing is said about one; a cap on another method means nothing.
  for (const rows of [
    [{ inputs: {}, price: 0.015, priceMethod: 'per-input-video-second' }],
    [{ inputs: {}, price: 0.015, priceMethod: 'per-input-video-second', maxSeconds: 0 }],
    [{ inputs: {}, price: 0.015, priceMethod: 'per-output-video-second', maxSeconds: 60 }],
  ]) {
    assert.doesNotMatch(`${formatModelList([catalogModel('acme/video', rows)])}\n${formatModelSchema(catalogModel('acme/video', rows))}`, /at most/);
  }
});

const IMAGE_INPUTS = 'Every image in `inputImage`, `inputImageUrl`, `inputImageMultiple` and `inputImageUrlMultiple` counts, but a mask or a markup does not.';

test('a price per output file gives what each input image adds and how the run adds up', () => {
  const total = `A run costs output files x (price + input images x $0.01). ${IMAGE_INPUTS}`;
  const edits = catalogModel('acme/edit', '[{"inputs":{"quality":"low"},"price":0.006,"priceMethod":"per-output-file","priceInput":0.01},{"inputs":{"quality":"high"},"price":0.211,"priceMethod":"per-output-file","priceInput":0.01}]');
  const line = '$0.006 to $0.211 / per output file, plus $0.01 per input image, on every output file';
  assert.equal(searchPricingLine(edits), `- **Pricing:** ${line}`);
  assert.equal(toStructuredModel(edits).pricing, line);
  // An amount every row shares is said once, after the table.
  assert.equal(schemaPricing(edits), [
    '### Pricing (per output file)',
    '| quality | Price |',
    '| --- | --- |',
    '| low | $0.006 |',
    '| high | $0.211 |',
    '',
    'Each input image adds $0.01 to every output file.',
    total,
  ].join('\n'));
  assert.equal(toStructuredModelDetail(edits).model.pricing, `${line}. ${total}`);

  // One price for every run. The amount may be text, as Wiro's row model allows.
  const flat = catalogModel('acme/edit', [{ inputs: {}, price: 0.05, priceMethod: 'per-output-file', priceInput: '0.01', note: 'Up to 16 images.' }]);
  assert.equal(schemaPricing(flat), `### Pricing (per output file)\n$0.05 / per output file\nEach input image adds $0.01 to every output file.\n${total}\nNote: Up to 16 images.`);

  // Amounts that differ go with their rows.
  const split = catalogModel('acme/edit', [
    { inputs: { resolution: '1k' }, price: 0.05, priceMethod: 'per-output-file' },
    { inputs: { resolution: '2k' }, price: 0.08, priceMethod: 'per-output-file', priceInput: 0.01 },
    { inputs: { resolution: '4k' }, price: 0.1, priceMethod: 'per-output-file', priceInput: 0.02 },
  ]);
  assert.equal(searchPricingLine(split), '- **Pricing:** $0.05 to $0.1 / per output file, plus $0 to $0.02 per input image, on every output file');
  assert.equal(schemaPricing(split), [
    '### Pricing (per output file)',
    '| resolution | Price |',
    '| --- | --- |',
    '| 1k | $0.05 |',
    '| 2k | $0.08, plus $0.01 per input image, on every output file |',
    '| 4k | $0.1, plus $0.02 per input image, on every output file |',
    '',
    `A run costs output files x (price + input images x that amount). ${IMAGE_INPUTS}`,
  ].join('\n'));

  // So does an amount beside a row of another method, whose price it does not touch.
  const mixed = catalogModel('acme/edit', [
    { inputs: { mode: 'images' }, price: 0.05, priceMethod: 'per-output-file', priceInput: 0.01 },
    { inputs: { mode: 'poster' }, price: 0.2, priceMethod: 'per-run' },
  ]);
  assert.equal(formatPricing(mixed), '$0.05 / per output file, plus $0.01 per input image, on every output file; $0.2 / per run');
  assert.equal(schemaPricing(mixed), [
    '### Pricing',
    '| mode | Price |',
    '| --- | --- |',
    '| images | $0.05 / per output file, plus $0.01 per input image, on every output file |',
    '| poster | $0.2 / per run |',
    '',
    `A run priced per output file costs output files x (price + input images x $0.01). ${IMAGE_INPUTS}`,
  ].join('\n'));

  // Without an amount the price reads as before; an amount on a method that charges none means nothing.
  for (const row of [
    { inputs: {}, price: 0.05, priceMethod: 'per-output-file' },
    { inputs: {}, price: 0.05, priceMethod: 'per-output-file', priceInput: 0 },
    { inputs: {}, price: 0.05, priceMethod: 'per-output-file', priceInput: null },
    { inputs: {}, price: 0.05, priceMethod: 'per-run', priceInput: 0.01 },
  ]) {
    const model = catalogModel('acme/edit', [row]);
    const unit = row.priceMethod === 'per-run' ? 'per run' : 'per output file';
    assert.equal(formatPricing(model, true), `$0.05 / ${unit}`, JSON.stringify(row));
    assert.equal(schemaPricing(model), `### Pricing (${unit})\n$0.05 / ${unit}`, JSON.stringify(row));
  }
});

// The charge worked out as an assistant does it: from the two amounts and the formula in the text.
test('the text of a price per output file adds up to what the run is charged', () => {
  for (const { name, price, priceInput, images, files, charge } of [
    { name: 'no image, one file', price: 0.006, priceInput: 0.01, images: 0, files: 1, charge: 0.006 },
    { name: 'one image, one file', price: 0.006, priceInput: 0.01, images: 1, files: 1, charge: 0.016 },
    { name: 'two images, three files', price: 0.006, priceInput: 0.01, images: 2, files: 3, charge: 0.078 },
    { name: 'three images, one file', price: 0.025, priceInput: 0.01, images: 3, files: 1, charge: 0.055 },
    { name: 'the same image twice is two', price: 0.025, priceInput: 0.01, images: 2, files: 1, charge: 0.045 },
    { name: 'one image, four files', price: 0.05, priceInput: 0.01, images: 1, files: 4, charge: 0.24 },
    { name: '16 images, 10 files', price: 0.211, priceInput: 0.01, images: 16, files: 10, charge: 3.71 },
    { name: 'the model decides how many files: one at least', price: 0.03, priceInput: 0.01, images: 1, files: 1, charge: 0.04 },
    { name: 'the model decides how many files: four at most', price: 0.03, priceInput: 0.01, images: 1, files: 4, charge: 0.16 },
    { name: 'no amount for input images', price: 0.03, images: 2, files: 2, charge: 0.06 },
  ]) {
    const model = catalogModel('acme/edit', [{ inputs: {}, price, priceMethod: 'per-output-file', ...(priceInput ? { priceInput } : {}) }]);
    for (const text of [toStructuredModelDetail(model).model.pricing, schemaPricing(model)]) {
      const shown = Number(/\$([\d.]+) \/ per output file/.exec(text)[1]);
      const added = Number(/output files x \(price \+ input images x \$([\d.]+)\)/.exec(text)?.[1] ?? 0);
      assert.equal(Number((files * (shown + images * added)).toFixed(12)), charge, name);
    }
  }
});

test('every price method shows its plain words after the price, never its id', () => {
  const words = {
    'per-run': 'per run',
    'per-run-second': 'per second of run time',
    'per-output-file': 'per output file',
    'per-total-token': 'per input and output token',
    'per-input-character': 'per prompt character',
    'per-input-audio-second': 'per second of input audio',
    'per-input-video-second': 'per second of input video',
    'per-output-video-second': 'per second of output video',
  };
  for (const [method, label] of Object.entries(words)) {
    const model = catalogModel('acme/model', [{ inputs: {}, price: 0.5, priceMethod: method }]);
    assert.equal(formatPricing(model), `$0.5 / ${label}`, method);
    assert.equal(schemaPricing(model).split('\n').slice(0, 2).join('\n'), `### Pricing (${label})\n$0.5 / ${label}`, method);
    assert.ok(!`${formatModelList([model])}\n${formatModelSchema(model)}`.includes(method), method);
  }
  // The other three are described in full: by blocks of output, by the run's own report, by the live session's rates.
  for (const [method, text] of [['per-output-megapixel', /^\$0\.5 per run for an output image up to 1024 x 1024 pixels$/], ['reported-price', /^Set when the run ends \(listed estimate \$0\.5\)\./], ['per-realtime-turn', /^Billed turn by turn during the live session\./]]) {
    const model = catalogModel('acme/model', [{ inputs: {}, price: 0.5, priceMethod: method }]);
    assert.match(formatPricing(model), text, method);
    assert.ok(!`${formatModelList([model])}\n${formatModelSchema(model)}`.includes(method), method);
  }
});

test('the ids price rows carried before are unknown: no fixed price, never the id', () => {
  for (const old of ['cpr', 'cps', 'cpo', 'cpt', 'cp-pixel', 'cp-promptlength', 'cp-audiosecondslength', 'cp-outputVideoLength', 'cp-realtimeturn', 'cp-readoutput', 'cp', 'cp-request', 'cp-image', 'cp-frame', 'cp-byte']) {
    const model = catalogModel('acme/model', [{ inputs: {}, price: 0.5, priceMethod: old, note: 'A note.' }]);
    assert.equal(formatPricing(model), 'No fixed price: the charge follows the time the run takes and is set when it ends', old);
    assert.ok(!`${formatModelList([model])}\n${formatModelSchema(model)}`.includes(old), old);
  }
});

test('a price per output megapixel gives each row its own extra and input rates', () => {
  const model = catalogModel('black-forest-labs/flux-2-klein-9b', '[{"inputs":{"inputImage":"QUANTITY:0"},"price":0.015,"priceMethod":"per-output-megapixel","priceExtra":0.015,"priceInput":0},{"inputs":{"inputImage":"QUANTITY:1"},"price":0.015,"priceMethod":"per-output-megapixel","priceExtra":0.002,"priceInput":0.002}]');
  assert.equal(formatPricing(model), '$0.015 per run for an output image up to 1024 x 1024 pixels, plus $0.002 to $0.015 per further 1024 x 1024 block, plus $0.002 per 1024 x 1024 block of each input image (at most 4 blocks per image)');
  const schema = schemaPricing(model);
  assert.match(schema, /- No `inputImage`: \$0\.015 for the first block of the output image, plus \$0\.015 for each further block\./);
  assert.match(schema, /- With `inputImage`: \$0\.015 for the first block of the output image, plus \$0\.002 for each further block, plus \$0\.002 per block of each input image, at most 4 blocks \(\$0\.008\) per image\./);
  assert.match(schema, /- Example: a 1440 x 1440 output with no input image is 2 blocks, so \$0\.03\.$/);

  // Counts past the first: each row covers the counts up to the next one.
  const counted = catalogModel('acme/edit', [
    { inputs: { inputImage: 'QUANTITY:0' }, price: 0.01, priceMethod: 'per-output-megapixel' },
    { inputs: { inputImage: 'QUANTITY:1' }, price: 0.02, priceMethod: 'per-output-megapixel' },
    { inputs: { inputImage: 'QUANTITY:3' }, price: 0.03, priceMethod: 'per-output-megapixel' },
  ]);
  assert.match(schemaPricing(counted), /- 1 to 2 `inputImage` files: \$0\.02 for the first block of the output image\.\n- 3 or more `inputImage` files: \$0\.03/);
});

test('a price set when the run ends keeps a listed estimate and notes without token rates', () => {
  const omni = catalogModel('google/gemini-omni-flash-r2v', '[{"inputs":{},"price":1.1,"priceMethod":"reported-price","note":"Approximate. Final price is metered from actual token usage (input images/video + generated video length) when the task completes."}]');
  const pricing = 'Set when the run ends (listed estimate $1.1): Approximate. Final price is metered from actual token usage (input images/video + generated video length) when the task completes.';
  assert.equal(searchPricingLine(omni), `- **Pricing:** ${pricing}`);
  assert.equal(schemaPricing(omni), `### Pricing\n${pricing}`);
  assert.equal(toStructuredModel(omni).estimatedCostUsd, 1.1);
  assert.equal(toStructuredModelDetail(omni).model.estimatedCostUsd, 1.1);

  // A note with per-second rates, not per-1M token rates, is the price as written.
  const video = catalogModel('pruna/p-video', '[{"inputs":{},"price":0,"priceMethod":"reported-price","note":"The price is calculated per second of output video based on resolution and draft mode: 720p costs $0.02/s (or $0.005/s with draft on), and 1080p costs $0.04/s (or $0.01/s with draft on)."}]');
  assert.equal(formatPricing(video), 'Set when the run ends: The price is calculated per second of output video based on resolution and draft mode: 720p costs $0.02/s (or $0.005/s with draft on), and 1080p costs $0.04/s (or $0.01/s with draft on).');
  assert.equal(toStructuredModel(video).estimatedCostUsd, null);
});

const NO_FIXED = 'No fixed price: the charge follows the time the run takes and is set when it ends';

test('rows of an unknown price method show no fixed price, never the method or the row price', () => {
  const tiered = catalogModel('acme/clip', '[{"inputs":{"resolution":"1080P"},"price":0.06,"priceMethod":"cp","note":"Per second $0.06 for 1080P"},{"inputs":{"resolution":"1440P"},"price":0.12,"priceMethod":"cp","note":"Per second $0.12 for 1440P"},{"inputs":{"resolution":"2160P"},"price":0.24,"priceMethod":"cp","note":"Per second $0.24 for 2160P"}]');
  const single = catalogModel('acme/translate', '[{"inputs":{},"price":0.05,"priceMethod":"cp"}]');
  for (const model of [tiered, single]) {
    assert.equal(formatPricing(model), NO_FIXED);
    assert.equal(toStructuredModel(model).pricing, NO_FIXED);
    assert.equal(toStructuredModelDetail(model).model.pricing, NO_FIXED);
    assert.equal(schemaPricing(model), `### Pricing\n${NO_FIXED}.`);
    assert.doesNotMatch(`${formatModelList([model])}\n${formatModelSchema(model)}`, /\/ cp\b|\(cp\)|\$0\.(06|12|24|05)\b|Per second/);
    assert.equal('pricingNotes' in toStructuredModelDetail(model).model, false);
  }

  const mixed = catalogModel('acme/mixed', [
    { inputs: { r: 'a' }, price: 0.1, priceMethod: 'per-run' },
    { inputs: { r: 'b' }, price: 0.2, priceMethod: 'cp' },
  ]);
  assert.equal(formatPricing(mixed), '$0.1 / per run, other settings have no fixed price');
  assert.match(schemaPricing(mixed), /\| a \| \$0\.1 \|\n\| b \| No fixed price, charged for run time \|/);
});

// A model as Tool/Detail returns it, with the settings that its price rows name.
function detailModel(slug, dynamicprice, items) {
  return { ...catalogModel(slug, dynamicprice), parameters: [{ title: '', items }] };
}

test('get_model_schema shows no fixed price when no run can match the price rows', () => {
  // Rows keyed to a setting the model does not have.
  const keyed = detailModel('acme/image','[{"inputs":{"size":"1K"},"price":0.05,"priceMethod":"per-output-file"},{"inputs":{"size":"2K"},"price":0.085,"priceMethod":"per-output-file"}]',
    [{ id: 'resolution', type: 'select', label: 'Resolution', required: true, defaultvalue: '1K', optionsLoad: '', options: [{ value: '1K', text: '1K' }, { value: '2K', text: '2K' }] }]);
  // Rows keyed to values the setting does not offer.
  const valued = detailModel('acme/talking-video','[{"inputs":{"resolution":"480P"},"price":0.045,"priceMethod":"per-run"},{"inputs":{"resolution":"580P"},"price":0.07,"priceMethod":"per-run"},{"inputs":{"resolution":"720P"},"price":0.095,"priceMethod":"per-run"}]',
    [{ id: 'resolution', type: 'select', label: 'resolution', defaultvalue: '832*480', optionsLoad: '', options: [{ value: '832*480', text: '480P (16:9)' }, { value: '1280*720', text: '720P (16:9)' }] }]);
  for (const model of [keyed, valued]) {
    assert.equal(schemaPricing(model), `### Pricing\n${NO_FIXED}.`);
    assert.equal(toStructuredModelDetail(model).model.pricing, NO_FIXED);
  }
  // Search rows carry no settings, so they keep the price list.
  assert.equal(formatPricing(keyed), '$0.05 to $0.085 / per output file');
  assert.equal(toStructuredModel(keyed).pricing, '$0.05 to $0.085 / per output file');
});

test('get_model_schema names the offered values that no price row covers', () => {
  const model = detailModel('acme/song', '[{"inputs":{"duration":10},"price":0.005,"priceMethod":"per-run"},{"inputs":{"duration":30},"price":0.015,"priceMethod":"per-run"},{"inputs":{"duration":60},"price":0.03,"priceMethod":"per-run"},{"inputs":{"duration":90},"price":0.045,"priceMethod":"per-run"},{"inputs":{"duration":120},"price":0.06,"priceMethod":"per-run"},{"inputs":{"duration":180},"price":0.09,"priceMethod":"per-run"}]',
    [{ id: 'duration', type: 'select', label: 'Duration', defaultvalue: '60', optionsLoad: '', options: ['10', '30', '60', '90', '120', '180', '240'].map(value => ({ value, text: value })) }]);
  assert.match(schemaPricing(model), /\| 180 \| \$0\.09 \|\n\nOther values of `duration` \(`240`\): no fixed price; the charge follows the time the run takes\.$/);
  assert.equal(toStructuredModelDetail(model).model.pricing, '$0.005 to $0.09 / per run. Other values of `duration` (`240`): no fixed price; the charge follows the time the run takes.');
  // Search rows carry no settings, so they keep the range alone.
  assert.equal(toStructuredModel(model).pricing, '$0.005 to $0.09 / per run');

  // A row that leaves the key out prices every value of it, unless no run can match that row.
  const typeItem = { id: 'outputType', type: 'select', label: 'Output', optionsLoad: '', options: ['image', 'video'].map(value => ({ value, text: value })) };
  const durationItem = { id: 'duration', type: 'select', label: 'Duration', optionsLoad: '', options: ['5', '10'].map(value => ({ value, text: value })) };
  const effects = detailModel('acme/effects', [{ inputs: { outputType: 'image' }, price: 0.1, priceMethod: 'per-run' }, { inputs: { outputType: 'video', duration: '5' }, price: 0.5, priceMethod: 'per-run' }], [typeItem, durationItem]);
  assert.match(schemaPricing(effects), /\| image \| - \| \$0\.1 \|\n\| video \| 5 \| \$0\.5 \|$/);
  const fallback = detailModel('acme/fallback', [{ inputs: { duration: '5' }, price: 0.5, priceMethod: 'per-run' }, { inputs: {}, price: 0.2, priceMethod: 'per-run' }], [durationItem]);
  assert.doesNotMatch(schemaPricing(fallback), /Other values/);
  const unmatched = detailModel('acme/unmatched', [{ inputs: { size: '1K' }, price: 0.1, priceMethod: 'per-run' }, { inputs: { duration: '5' }, price: 0.5, priceMethod: 'per-run' }], [durationItem]);
  assert.match(schemaPricing(unmatched), /Other values of `duration` \(`10`\)/);

  // Count rows, settings without options and options loaded for each account are not checked.
  const pro = detailModel('black-forest-labs/flux-2-pro', '[{"inputs":{"inputImage":"QUANTITY:0"},"price":0.03,"priceMethod":"per-output-megapixel","priceExtra":0.015,"priceInput":0},{"inputs":{"inputImage":"QUANTITY:1"},"price":0.03,"priceMethod":"per-output-megapixel","priceExtra":0.015,"priceInput":0.015}]',
    [{ id: 'inputImage', type: 'combinefileinput', label: 'Input Image', optionsLoad: '' }]);
  assert.match(schemaPricing(pro), /^### Pricing \(per output megapixel\)/);
  const loaded = detailModel('acme/lora', [{ inputs: { selectedModel: '42' }, price: 0.2, priceMethod: 'per-run' }],
    [{ id: 'selectedModel', type: 'select', label: 'Model', optionsLoad: ['LIST:categories=x'], options: [{ value: '7', text: 'Seven' }] }]);
  assert.match(schemaPricing(loaded), /\| 42 \| \$0\.2 \|/);
});

test('a model billed by run time shows its rate', () => {
  // Without its own rate, a run is billed per second of run time at quegroupcps.
  const pixart = { ...catalogModel('wiro/pixart-sigma'), dynamicprice: null, cps: '0.000000000000', quegroupcps: '0.000600000000' };
  assert.equal(searchPricingLine(pixart), '- **Pricing:** $0.0006 per second of run time');
  assert.equal(schemaPricing(pixart), '### Pricing\n- **Rate:** $0.0006 per second of run time');
  assert.equal(toStructuredModel(pixart).estimatedCostUsd, null);

  // An empty price list is billed by run time too; the search line points to
  // get_model_schema, which gives the rate and the estimate.
  const listed = catalogModel('fishaudio/s2-pro', '[]');
  assert.equal(searchPricingLine(listed), '- **Pricing:** per second of run time; `get_model_schema` gives the rate');
  const detail = { ...catalogModel('fishaudio/s2-pro', []), cps: '0.000000000000', quegroupcps: '0.000600000000', approximatelycost: 0.07137073170731707 };
  assert.equal(schemaPricing(detail), '### Pricing\n- **Rate:** $0.0006 per second of run time\n- **Estimated cost:** ~$0.071371 per run');
  assert.equal(toStructuredModelDetail(detail).model.estimatedCostUsd, 0.07137073170731707);

  const own = { ...catalogModel('acme/trainer'), cps: '0.0012' };
  assert.equal(formatPricing(own), '$0.0012 per second of run time');
});

test('a model shows the caller\'s discount when Wiro returns one', () => {
  const rows = '[{"inputs":{"resolution":"1K"},"price":0.14,"priceMethod":"per-output-file"},{"inputs":{"resolution":"4K"},"price":0.24,"priceMethod":"per-output-file"}]';
  for (const discount of [20, '20.00']) {
    const model = { ...catalogModel('google/nano-banana-pro', rows), discount };
    assert.match(formatModelList([model]), /- \*\*Pricing:\*\* \$0\.14 to \$0\.24 \/ per output file\n- \*\*Your discount:\*\* 20% off the part of a charge paid from deposits\n/);
    assert.match(formatModelSchema(model), /\| 4K \| \$0\.24 \|\n\n\*\*Your discount:\*\* 20% off the part of a charge paid from deposits\. Charges use coupon credit and store revenue first, at the list price\.\n/);
    assert.equal(toStructuredModel(model).discountPercent, 20);
    assert.equal(toStructuredModelDetail(model).model.discountPercent, 20);
    // Prices stay list prices.
    assert.equal(toStructuredModel(model).pricing, '$0.14 to $0.24 / per output file');
  }
  // At 100% a run is free: nothing comes from coupon credit or store revenue
  // either, and the run starts with any balance (Wiro, 2026-12-12).
  for (const discount of [100, '100.00', '100%']) {
    const model = { ...catalogModel('google/nano-banana-pro', rows), discount };
    const list = formatModelList([model]);
    const detail = formatModelSchema(model);
    assert.match(list, /- \*\*Pricing:\*\* \$0\.14 to \$0\.24 \/ per output file\n- \*\*Your discount:\*\* 100%, so a run is free: nothing is taken from any balance\n/);
    assert.match(detail, /\| 4K \| \$0\.24 \|\n\n\*\*Your discount:\*\* 100%, so a run of this model is free\. Nothing is taken from deposits, coupon credit or store revenue, and the run starts with any balance, an empty one included\.\n/);
    assert.doesNotMatch(`${list}\n${detail}`, /paid from deposits|first, at the list price/);
    assert.equal(toStructuredModel(model).discountPercent, 100);
    assert.equal(toStructuredModelDetail(model).model.discountPercent, 100);
    // Prices stay list prices.
    assert.equal(toStructuredModel(model).pricing, '$0.14 to $0.24 / per output file');
  }
  // 99.99% is not free: the below-100 rule applies.
  const almost = { ...catalogModel('google/nano-banana-pro', rows), discount: 99.99 };
  assert.match(formatModelList([almost]), /- \*\*Your discount:\*\* 99\.99% off the part of a charge paid from deposits\n/);
  assert.match(formatModelSchema(almost), /\*\*Your discount:\*\* 99\.99% off the part of a charge paid from deposits\. Charges use coupon credit and store revenue first, at the list price\.\n/);
  for (const discount of [null, undefined, 0, -5, 150, '', 'n/a']) {
    const model = { ...catalogModel('google/nano-banana-pro', rows), discount };
    assert.doesNotMatch(`${formatModelList([model])}\n${formatModelSchema(model)}`, /Your discount/);
    assert.equal('discountPercent' in toStructuredModel(model), false);
  }
});

test('estimatedCostUsd is null whenever there is no positive estimate', () => {
  const kling = catalogModel('klingai/kling-v4', '[{"inputs":{"duration":"5","resolution":"720p"},"price":0.785,"priceMethod":"per-run"},{"inputs":{"duration":"30","resolution":"1080p"},"price":7.05,"priceMethod":"per-run"}]');
  assert.equal(toStructuredModel(kling).estimatedCostUsd, null);
  assert.equal(toStructuredModel(kling).pricing, '$0.785 to $7.05 / per run');
  assert.equal(toStructuredModel({ ...catalogModel('acme/model'), approximatelycost: -1 }).estimatedCostUsd, null);
  assert.equal(toStructuredModel({ ...catalogModel('acme/model'), approximatelycost: 'n/a' }).estimatedCostUsd, null);
  assert.equal(toStructuredModel({ ...catalogModel('qwen/qwen3-8-27b'), approximatelycost: 0.01950320415013732 }).estimatedCostUsd, 0.01950320415013732);
});

test('get_model_schema leaves out a hidden parameter, such as a file input\'s former URL field', () => {
  // wiro/text-removal after its file input took URLs itself: inputImageUrl is
  // kept for callers that already send it, and the model page hides it.
  const model = {
    ...catalogModel('wiro/text-removal', '[{"inputs":{},"price":0.04,"priceMethod":"per-run"}]'),
    parameters: [
      {
        title: '',
        items: [
          { id: 'inputImage', type: 'combinefileinput', label: 'Image', defaultvalue: 'wiro-text-removal.jpeg', maxinputlength: 1 },
          { id: 'inputImageUrl', type: 'text', label: 'Image URL', hidden: true },
          { id: 'outputFormat', type: 'select', label: 'Output Format', defaultvalue: 'jpeg', options: [{ value: 'jpeg', text: 'jpeg' }, { value: 'png', text: 'png' }] },
        ],
      },
      // A group with nothing but hidden items is not shown at all.
      { title: 'Legacy', items: [{ id: 'inputVideoUrlMultiple', type: 'text', label: 'Video URLs', hidden: 'true' }] },
      { title: 'Shown', items: [{ id: 'seed', type: 'text', label: 'seed', hidden: false }] },
    ],
  };

  const text = formatModelSchema(model);
  assert.match(text, /- \*\*`inputImage`\*\* \(combinefileinput\)/);
  assert.match(text, /- \*\*`outputFormat`\*\* \(select\)/);
  assert.match(text, /#### Shown/);
  assert.doesNotMatch(text, /inputImageUrl|inputVideoUrlMultiple|Image URL|#### Legacy/);

  const detail = toStructuredModelDetail(model);
  assert.deepEqual(
    detail.model.parameters.map(group => [group.title, group.items.map(item => item.id)]),
    [['', ['inputImage', 'outputFormat']], ['Shown', ['seed']]]
  );
});

// SenseNova Realita V1.0 as Tool/Detail returns it: a recording priced per second of input audio, or typed lines
// priced per run by length and resolution. Each voice has its own fields, which apply only while it is chosen.
const REALITA_ROWS = [
  { inputs: { voice: 'Audio', resolution: '544p' }, price: 0.04, priceMethod: 'per-input-audio-second', maxSeconds: 60 },
  { inputs: { voice: 'Audio', resolution: '768p' }, price: 0.07, priceMethod: 'per-input-audio-second', maxSeconds: 60 },
  ...[['5', 0.2, 0.25], ['10', 0.4, 0.5], ['15', 0.6, 0.75], ['20', 0.8, 1], ['30', 1.2, 1.5]].flatMap(([length, low, high]) => [
    { inputs: { voice: 'Text', resolution: '544p', length }, price: low, priceMethod: 'per-run' },
    { inputs: { voice: 'Text', resolution: '768p', length }, price: high, priceMethod: 'per-run' },
  ]),
];
const REALITA_ITEMS = [
  { id: 'inputImage', type: 'combinefileinput', label: 'Character', required: true, defaultvalue: 'realita-sampleinput-1.jpeg', maxinputlength: 1 },
  { id: 'voice', type: 'radio', label: 'Voice', required: false, defaultvalue: 'Audio', value: 'Audio', optionsLoad: '', options: [{ value: 'Audio', text: 'Audio' }, { value: 'Text', text: 'Text' }] },
  { id: 'inputAudio', type: 'combinefileinput', label: 'Voice', required: true, defaultvalue: 'realita-sampleinput-3.wav', maxinputlength: 1, showwhen: { voice: 'Audio' } },
  { id: 'directions', type: 'textarea', label: 'Directions', required: false, defaultvalue: '', timeline: 'inputAudio', showwhen: { voice: 'Audio' } },
  { id: 'lines', type: 'textarea', label: 'Lines', required: true, defaultvalue: '', showwhen: { voice: 'Text' } },
  { id: 'referenceAudio', type: 'combinefileinput', label: 'Voice to use', required: true, defaultvalue: '', maxinputlength: 1, showwhen: { voice: 'Text' } },
  { id: 'length', type: 'select', label: 'Length', required: false, defaultvalue: '10', optionsLoad: '', options: ['5', '10', '15', '20', '30'].map(value => ({ value, text: `${value} seconds` })), showwhen: { voice: 'Text' } },
  { id: 'resolution', type: 'select', label: 'Resolution', required: false, advanced: true, defaultvalue: '768p', optionsLoad: '', options: [{ value: '544p', text: '544P' }, { value: '768p', text: '768P' }] },
];
const REALITA_LINE = '$0.04 to $0.07 / per second of input audio; $0.2 to $1.5 / per run';
const REALITA_TABLE = [
  '### Pricing',
  '| voice | resolution | length | Price |',
  '| --- | --- | --- | --- |',
  '| Audio | 544p | - | $0.04 / per second of input audio |',
  '| Audio | 768p | - | $0.07 / per second of input audio |',
  '| Text | 544p | 5 | $0.2 / per run |',
  '| Text | 768p | 5 | $0.25 / per run |',
  '| Text | 544p | 10 | $0.4 / per run |',
  '| Text | 768p | 10 | $0.5 / per run |',
  '| Text | 544p | 15 | $0.6 / per run |',
  '| Text | 768p | 15 | $0.75 / per run |',
  '| Text | 544p | 20 | $0.8 / per run |',
  '| Text | 768p | 20 | $1 / per run |',
  '| Text | 544p | 30 | $1.2 / per run |',
  '| Text | 768p | 30 | $1.5 / per run |',
  '',
  AUDIO_INPUTS,
  'Each input counts at most 60 seconds.',
].join('\n');

// Realita's search line read "$0.04 to $1.5 / per second of input audio": up to $90 for a 60-second recording, when
// a recording costs at most $4.20 and the typed lines $1.50.
test('rows of two price methods give one range per method, each with its own unit', () => {
  for (const model of [catalogModel('sensenova/sensenova-realita-v1-0', REALITA_ROWS), detailModel('sensenova/sensenova-realita-v1-0', REALITA_ROWS, REALITA_ITEMS)]) {
    assert.equal(formatPricing(model), REALITA_LINE);
    assert.equal(searchPricingLine(model), `- **Pricing:** ${REALITA_LINE}`);
    assert.equal(toStructuredModel(model).pricing, REALITA_LINE);
    assert.equal(toStructuredModelDetail(model).model.pricing, `${REALITA_LINE}. ${AUDIO_INPUTS} Each input counts at most 60 seconds.`);
    // The table's header names no unit, so each price names its own.
    assert.equal(schemaPricing(model), REALITA_TABLE);
    assert.doesNotMatch(`${formatModelList([model])}\n${formatModelSchema(model)}`, /\$0\.04 to \$1\.5|\(per second of input audio\)/);
  }

  // The methods come in the order of the rows, and a method with one price shows that price.
  const ordered = catalogModel('acme/clip', [
    { inputs: { mode: 'fast' }, price: 0.1, priceMethod: 'per-run' },
    { inputs: { mode: 'long' }, price: 0.002, priceMethod: 'per-input-video-second', maxSeconds: 120 },
    { inputs: { mode: 'slow' }, price: 0.3, priceMethod: 'per-run' },
  ]);
  assert.equal(formatPricing(ordered), '$0.1 to $0.3 / per run; $0.002 / per second of input video');
  assert.equal(toStructuredModelDetail(ordered).model.pricing, `$0.1 to $0.3 / per run; $0.002 / per second of input video. ${VIDEO_INPUTS} Each input counts at most 120 seconds.`);
  assert.equal(schemaPricing(ordered), [
    '### Pricing',
    '| mode | Price |',
    '| --- | --- |',
    '| fast | $0.1 / per run |',
    '| long | $0.002 / per second of input video |',
    '| slow | $0.3 / per run |',
    '',
    VIDEO_INPUTS,
    'Each input counts at most 120 seconds.',
  ].join('\n'));

  // A row priced per output megapixel among other methods brings the pixel rules; a row set when the run ends, its own words.
  const pixel = catalogModel('acme/studio', [
    { inputs: { output: 'image' }, price: 0.03, priceMethod: 'per-output-megapixel', priceExtra: 0.01 },
    { inputs: { output: 'video' }, price: 0.5, priceMethod: 'per-run' },
    { inputs: { output: 'audio' }, price: 0, priceMethod: 'reported-price', note: 'Billed from the seconds of audio made.' },
  ]);
  assert.equal(formatPricing(pixel), '$0.5 / per run; $0.03 per run for an output image up to 1024 x 1024 pixels, plus $0.01 per further 1024 x 1024 block; Set when the run ends: Billed from the seconds of audio made.');
  assert.equal(schemaPricing(pixel), [
    '### Pricing',
    '| output | Price |',
    '| --- | --- |',
    '| image | $0.03 for the first block of the output image, plus $0.01 for each further block |',
    '| video | $0.5 / per run |',
    '| audio | Set when the run ends: Billed from the seconds of audio made. |',
    '',
    PIXEL_RULES,
  ].join('\n'));

  // Rows of one method keep their header and their bare prices; rows of an unknown method are not a second method.
  assert.match(schemaPricing(catalogModel('acme/song', [
    { inputs: { duration: '10' }, price: 0.005, priceMethod: 'per-run' },
    { inputs: { duration: '30' }, price: 0.015, priceMethod: 'per-run' },
  ])), /^### Pricing \(per run\)\n\| duration \| Price \|\n\| --- \| --- \|\n\| 10 \| \$0\.005 \|\n\| 30 \| \$0\.015 \|$/);
  assert.match(schemaPricing(catalogModel('acme/mixed', [
    { inputs: { r: 'a' }, price: 0.1, priceMethod: 'per-run' },
    { inputs: { r: 'b' }, price: 0.2, priceMethod: 'cp' },
  ])), /^### Pricing \(per run\)\n/);
});

test('get_model_schema says when a parameter applies, from its showwhen', () => {
  const model = detailModel('sensenova/sensenova-realita-v1-0', REALITA_ROWS, REALITA_ITEMS);
  const text = formatModelSchema(model);
  const block = id => {
    const start = text.indexOf(`- **\`${id}\`**`);
    const end = text.indexOf('\n- **', start + 1);
    return text.slice(start, end < 0 ? text.indexOf('\n\n', start) : end);
  };

  assert.match(block('inputImage'), /^- \*\*`inputImage`\*\* \(combinefileinput\) \*\*\(required\)\*\*/);
  assert.doesNotMatch(block('inputImage'), /Applies only/);
  assert.doesNotMatch(block('voice'), /required|Applies only/);
  assert.match(block('inputAudio'), /^- \*\*`inputAudio`\*\* \(combinefileinput\) \*\*\(required when `voice` is `Audio`\)\*\*/);
  assert.match(block('inputAudio'), /\n {2}Applies only when `voice` is `Audio`; leave it out otherwise\./);
  for (const id of ['lines', 'referenceAudio']) {
    assert.match(block(id), new RegExp(`^- \\*\\*\`${id}\`\\*\\* \\((textarea|combinefileinput)\\) \\*\\*\\(required when \`voice\` is \`Text\`\\)\\*\\*`), id);
    assert.match(block(id), /\n {2}Applies only when `voice` is `Text`; leave it out otherwise\./, id);
  }
  // An optional parameter that applies only to one voice says so too, with its default.
  assert.match(block('length'), /^- \*\*`length`\*\* \(select\) \(default: `10`\)\n/);
  assert.match(block('length'), /\n {2}Applies only when `voice` is `Text`; leave it out otherwise\./);
  assert.match(block('directions'), /\n {2}Applies only when `voice` is `Audio`; leave it out otherwise\./);
  assert.doesNotMatch(text, /\*\*\(required\)\*\*[^\n]*\n(?: {2}[^\n]*\n)* {2}Applies only/);

  const items = Object.fromEntries(toStructuredModelDetail(model).model.parameters.flatMap(group => group.items).map(item => [item.id, item]));
  assert.deepEqual(
    Object.fromEntries(Object.values(items).map(item => [item.id, [item.required, item.showWhen]])),
    {
      inputImage: [true, undefined],
      voice: [false, undefined],
      inputAudio: [true, { voice: ['Audio'] }],
      directions: [false, { voice: ['Audio'] }],
      lines: [true, { voice: ['Text'] }],
      referenceAudio: [true, { voice: ['Text'] }],
      length: [false, { voice: ['Text'] }],
      resolution: [false, undefined],
    },
  );
  assert.equal('showWhen' in items.inputImage, false);
});

test('a showwhen reads as Wiro reads it: lists, numbers, several fields, text, and none it cannot read', () => {
  const schemaOf = showwhen => {
    const model = detailModel('acme/form', '[{"inputs":{},"price":0.1,"priceMethod":"per-run"}]', [
      { id: 'mode', type: 'select', label: 'Mode', options: ['a', 'b', 'c'].map(value => ({ value, text: value })) },
      { id: 'field', type: 'text', label: 'Field', required: true, showwhen },
    ]);
    const item = toStructuredModelDetail(model).model.parameters[0].items[1];
    const line = formatModelSchema(model).split('\n').find(entry => entry.startsWith('- **`field`**'));
    return { showWhen: item.showWhen, line, applies: formatModelSchema(model).match(/ {2}Applies only when ([^\n]*); leave it out otherwise\./)?.[1] };
  };

  assert.deepEqual(schemaOf({ mode: ['b', 'c'] }), { showWhen: { mode: ['b', 'c'] }, line: '- **`field`** (text) **(required when `mode` is `b` or `c`)**', applies: '`mode` is `b` or `c`' });
  assert.deepEqual(schemaOf({ mode: 'a', count: 5 }), { showWhen: { mode: ['a'], count: ['5'] }, line: '- **`field`** (text) **(required when `mode` is `a` and `count` is `5`)**', applies: '`mode` is `a` and `count` is `5`' });
  assert.deepEqual(schemaOf('{"mode":"a","flag":true}'), { showWhen: { mode: ['a'], flag: ['true'] }, line: '- **`field`** (text) **(required when `mode` is `a` and `flag` is `true`)**', applies: '`mode` is `a` and `flag` is `true`' });
  assert.deepEqual(schemaOf({ mode: ['', 'a'] }), { showWhen: { mode: ['', 'a'] }, line: '- **`field`** (text) **(required when `mode` is empty or `a`)**', applies: '`mode` is empty or `a`' });
  // Entries it cannot read are dropped; with none left, the parameter always applies.
  assert.deepEqual(schemaOf({ mode: 'a', other: { nested: true }, empty: [], bad: [null, Number.NaN] }), { showWhen: { mode: ['a'] }, line: '- **`field`** (text) **(required when `mode` is `a`)**', applies: '`mode` is `a`' });
  for (const showwhen of [undefined, null, '', 'not json', '["a"]', [], ['mode'], {}, { mode: [] }, { mode: null }, { mode: { a: 1 } }, 5, true]) {
    assert.deepEqual(schemaOf(showwhen), { showWhen: undefined, line: '- **`field`** (text) **(required)**', applies: undefined }, JSON.stringify(showwhen));
  }
  // An id such as __proto__ stays a plain key.
  const proto = schemaOf(JSON.parse('{"__proto__":"x"}'));
  assert.deepEqual(Object.keys(proto.showWhen), ['__proto__']);
  assert.equal(Object.getPrototypeOf(proto.showWhen), Object.prototype);
});

// Wiro moves a price by the percent asked and keeps 5 significant digits of it: every one of them shows, with no
// trailing zeros and no exponent.
test('formatPrice shows a price\'s first 5 significant digits under a cent, 6 decimals above it', () => {
  assert.equal(formatPrice(0.0010925), '0.0010925');
  assert.equal(formatPrice(0.000015625), '0.000015625');
  assert.equal(formatPrice(0.00000012345), '0.00000012345');
  assert.equal(formatPrice(0.0006), '0.0006');
  assert.equal(formatPrice(0.025), '0.025');
  assert.equal(formatPrice(0.81), '0.81');
  assert.equal(formatPrice(0.123456), '0.123456');
  assert.equal(formatPrice(20), '20');
  assert.equal(formatPrice(-12.5), '-12.5');
  assert.equal(formatPrice(0), '0');
});
