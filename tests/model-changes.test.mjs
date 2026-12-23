import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../dist/server.js';
import { WiroClient } from '../dist/client.js';

// list_model_changes reads Wiro's public list of model changes (/Tool/Changes): the price changes scheduled or made
// in the last 90 days, and the models being retired with the model to use instead.

const AT = 1797087600; // 2026-12-12 15:00 UTC
const DAY = 86400;

const video = { modelid: '2064', title: 'Uncensored Video', slugowner: 'wiro', slugproject: 'uncensored-video', cleanslugowner: 'wiro', cleanslugproject: 'uncensored-video' };
const image = { modelid: '2100', title: 'GPT Image 2', slugowner: 'openai', slugproject: 'gpt-image-2', cleanslugowner: 'openai', cleanslugproject: 'gpt-image-2' };
const qwen = { modelid: '1938', title: 'Qwen 4 35B A3B', slugowner: 'alibaba', slugproject: 'Qwen-4-35B-A3B', cleanslugowner: 'alibaba', cleanslugproject: 'qwen-4-35b-a3b' };
const pixel = { modelid: '1500', title: 'Pixel Model', slugowner: 'acme', slugproject: 'pixel', cleanslugowner: 'acme', cleanslugproject: 'pixel' };
const llm = { modelid: '1924', title: 'Hosted LLM', slugowner: 'wiro', slugproject: 'hosted-llm', cleanslugowner: 'wiro', cleanslugproject: 'hosted-llm' };

const ANSWER = {
  result: true,
  errors: [],
  retiring: [
    { ...qwen, retiretime: AT + 7 * DAY, successor: image },
    { ...pixel, retiretime: AT + 9 * DAY, successor: null },
  ],
  pricechanges: [
    {
      ...video, id: '51', effectivetime: AT, status: 'scheduled', percent: 20, direction: 'increase',
      prices: [
        { inputs: { resolution: '720p' }, priceMethod: 'per-run', from: { price: 0.3 }, to: { price: 0.36 } },
        { inputs: { resolution: '1080p', inputImage: 'QUANTITY:1' }, priceMethod: 'per-run', from: { price: 0.5 }, to: { price: 0.6 } },
      ],
    },
    {
      ...llm, id: '52', effectivetime: AT + DAY, status: 'scheduled', percent: null, direction: 'decrease',
      prices: [{ inputs: {}, priceMethod: 'per-run-second', from: { price: 0.00095 }, to: { price: 0.0008 } }],
    },
    {
      ...pixel, id: '40', effectivetime: AT - 10 * DAY, status: 'applied', percent: -10, direction: 'decrease',
      prices: [{ inputs: {}, priceMethod: 'per-output-megapixel', from: { price: 0.04, priceExtra: 0.02, priceInput: 0.01 }, to: { price: 0.036, priceExtra: 0.018, priceInput: 0.01 } }],
    },
  ],
};

async function withClient(fake, callback) {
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

test('list_model_changes is a free read in the models group', async () => {
  await withClient({ modelChanges: async () => ANSWER }, async client => {
    const { tools } = await client.listTools();
    const tool = tools.find(candidate => candidate.name === 'list_model_changes');
    assert.ok(tool);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['model']);
    assert.match(tool.description, /A run that starts before a change's time pays the old price/);
  });
  const server = createMcpServer({ modelChanges: async () => ANSWER }, { toolsets: ['agents'] });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  assert.equal(tools.some(tool => tool.name === 'list_model_changes'), false, 'only the models group has it');
  await client.close();
  await server.close();
});

test('it lists upcoming changes, retirements with their successor, and recent changes, in UTC', async () => {
  await withClient({ modelChanges: async () => ANSWER }, async client => {
    const result = await client.callTool({ name: 'list_model_changes', arguments: {} });
    assert.equal(result.isError, undefined);
    const text = result.content[0].text;
    assert.ok(text.includes('### Upcoming Price Changes (2)'), text);
    assert.ok(text.includes('- **Uncensored Video** (`wiro/uncensored-video`): new prices from 2026-12-12 15:00 UTC (+20%)'), text);
    assert.ok(text.includes('  - resolution 720p: $0.3 → $0.36 per run'), text);
    assert.ok(text.includes('  - resolution 1080p, inputImage 1 or more files: $0.5 → $0.6 per run'), text);
    assert.ok(text.includes('- **Hosted LLM** (`wiro/hosted-llm`): new prices from 2026-12-13 15:00 UTC (down)'), text);
    assert.ok(text.includes('  - $0.00095 → $0.0008 per second of run time'), text);
    assert.ok(text.includes('### Retiring Models (2)'), text);
    assert.ok(text.includes('- **Qwen 4 35B A3B** (`alibaba/qwen-4-35b-a3b`): retires 2026-12-19 15:00 UTC. Use `openai/gpt-image-2` (GPT Image 2) instead.'), text);
    assert.ok(text.includes('- **Pixel Model** (`acme/pixel`): retires 2026-12-21 15:00 UTC.'), text);
    assert.ok(text.includes('### Recent Price Changes, last 90 days (1)'), text);
    assert.ok(text.includes('- **Pixel Model** (`acme/pixel`): new prices since 2026-12-02 15:00 UTC (-10%)'), text);
    assert.ok(text.includes('  - $0.04 → $0.036 for the first block of the output image'), text);
    assert.ok(text.includes('  - $0.02 → $0.018 for each further block of the output image'), text);
    assert.ok(!text.includes('per block of each input image'), 'an unchanged price is left out');
    assert.ok(text.includes('A run that starts before a change\'s time pays the old price; a run that starts from then pays the new one.'));
    assert.ok(text.includes('From its retirement time a model refuses new runs and leaves the catalog.'));
    assert.doesNotMatch(text, /per-run|priceMethod|QUANTITY/, 'no method id or raw count reaches the text');

    const data = result.structuredContent;
    assert.deepEqual(data.priceChanges.map(change => [change.model, change.status, change.effectiveAt]), [
      ['wiro/uncensored-video', 'scheduled', '2026-12-12T15:00:00Z'],
      ['wiro/hosted-llm', 'scheduled', '2026-12-13T15:00:00Z'],
      ['acme/pixel', 'applied', '2026-12-02T15:00:00Z'],
    ]);
    assert.deepEqual(data.priceChanges[0].prices[1], { settings: 'resolution 1080p, inputImage 1 or more files', unit: 'per run', from: { price: 0.5 }, to: { price: 0.6 } });
    assert.equal(data.priceChanges[0].percent, 20);
    assert.equal(data.priceChanges[1].percent, null);
    assert.deepEqual(data.retiring[0], { model: 'alibaba/qwen-4-35b-a3b', title: 'Qwen 4 35B A3B', retiresAt: '2026-12-19T15:00:00Z', successor: { model: 'openai/gpt-image-2', title: 'GPT Image 2' } });
    assert.equal(data.retiring[1].successor, null);
  });
});

test('a change of what each input image adds to a price per output file has its own line', async () => {
  const edit = { modelid: '1990', title: 'Image Edit', slugowner: 'acme', slugproject: 'image-edit', cleanslugowner: 'acme', cleanslugproject: 'image-edit' };
  const answer = {
    result: true,
    errors: [],
    retiring: [],
    pricechanges: [{
      ...edit, id: '55', effectivetime: AT, status: 'scheduled', percent: null, direction: 'mixed',
      prices: [
        { inputs: { quality: 'low' }, priceMethod: 'per-output-file', from: { price: 0.01, priceInput: 0.01 }, to: { price: 0.0125, priceInput: 0.0125 } },
        { inputs: { quality: 'high' }, priceMethod: 'per-output-file', from: { price: 0.17, priceInput: 0.01 }, to: { price: 0.17, priceInput: 0.005 } },
      ],
    }],
  };
  await withClient({ modelChanges: async () => answer }, async client => {
    // Listed first, so the client checks the result against the output schema.
    await client.listTools();
    const result = await client.callTool({ name: 'list_model_changes', arguments: {} });
    assert.equal(result.isError, undefined);
    const text = result.content[0].text;
    assert.ok(text.includes([
      '- **Image Edit** (`acme/image-edit`): new prices from 2026-12-12 15:00 UTC',
      '  - quality low: $0.01 → $0.0125 per output file',
      '  - quality low: $0.01 → $0.0125 for each input image, on every output file',
      '  - quality high: $0.01 → $0.005 for each input image, on every output file',
      '',
    ].join('\n')), text);
    assert.doesNotMatch(text, /per-output-file|priceInput/, 'no method id or field name reaches the text');
    assert.deepEqual(result.structuredContent.priceChanges[0].prices[1], { settings: 'quality high', unit: 'per output file', from: { price: 0.17, priceInput: 0.01 }, to: { price: 0.17, priceInput: 0.005 } });
  });
});

test('a price of a fraction of a cent keeps the digits that tell its before and after apart', async () => {
  const tokens = { modelid: '1777', title: 'Token Model', slugowner: 'google', slugproject: 'token-model', cleanslugowner: 'google', cleanslugproject: 'token-model' };
  const answer = {
    result: true,
    errors: [],
    retiring: [],
    pricechanges: [
      {
        ...tokens, id: '60', effectivetime: AT, status: 'scheduled', percent: null, direction: 'increase',
        prices: [
          { inputs: { tier: 'a' }, priceMethod: 'per-total-token', from: { price: 0.0000025 }, to: { price: 0.000003 } },
          { inputs: { tier: 'b' }, priceMethod: 'per-total-token', from: { price: 0.0000015 }, to: { price: 0.0000018 } },
          { inputs: { tier: 'c' }, priceMethod: 'per-total-token', from: { price: 3e-7 }, to: { price: 3.6e-7 } },
          { inputs: { tier: 'd' }, priceMethod: 'per-total-token', from: { price: 0.0000123456 }, to: { price: 0.00001235 } },
          { inputs: { tier: 'e' }, priceMethod: 'per-total-token', from: { price: 0.00001 }, to: { price: 0.0000098 } },
          { inputs: { tier: 'f' }, priceMethod: 'per-total-token', from: { price: 0.0000125 }, to: { price: 0.000015625 } },
          { inputs: { tier: 'g' }, priceMethod: 'per-total-token', from: { price: 0.0000123456 }, to: { price: 0.0000123461 } },
        ],
      },
      {
        ...llm, id: '61', effectivetime: AT + DAY, status: 'scheduled', percent: 15, direction: 'increase',
        prices: [{ inputs: {}, priceMethod: 'per-run-second', from: { price: 0.000585 }, to: { price: 0.0006727 } }],
      },
    ],
  };
  await withClient({ modelChanges: async () => answer }, async client => {
    const result = await client.callTool({ name: 'list_model_changes', arguments: {} });
    const text = result.content[0].text;
    assert.ok(text.includes('  - tier a: $0.0000025 → $0.000003 per input and output token'), text);
    assert.ok(text.includes('  - tier b: $0.0000015 → $0.0000018 per input and output token'), text);
    assert.ok(text.includes('  - tier c: $0.0000003 → $0.00000036 per input and output token'), text);
    assert.ok(text.includes('  - tier d: $0.000012346 → $0.00001235 per input and output token'), text);
    assert.ok(text.includes('  - tier e: $0.00001 → $0.0000098 per input and output token'), text);
    // A new price keeps 5 significant digits, and every one of them shows.
    assert.ok(text.includes('  - tier f: $0.0000125 → $0.000015625 per input and output token'), text);
    assert.ok(text.includes('  - tier g: $0.0000123456 → $0.0000123461 per input and output token'), 'more decimals while the two read the same');
    assert.ok(text.includes('  - $0.000585 → $0.0006727 per second of run time'), text);
    assert.doesNotMatch(text, /\de[-+]\d/, 'no price in exponent notation');
    assert.doesNotMatch(text, /\$0 /, 'no price of a fraction of a cent reads $0');
    assert.equal(result.structuredContent.priceChanges[0].prices[2].to.price, 3.6e-7, 'the structured prices are the numbers themselves');
  });
});

test('a change says up or down with no number when its prices did not all move by the percent', async () => {
  const one = { modelid: '1985', title: 'Image One', slugowner: 'acme', slugproject: 'image-one', cleanslugowner: 'acme', cleanslugproject: 'image-one' };
  const two = { modelid: '1986', title: 'Image Two', slugowner: 'acme', slugproject: 'image-two', cleanslugowner: 'acme', cleanslugproject: 'image-two' };
  const three = { modelid: '1987', title: 'Image Three', slugowner: 'acme', slugproject: 'image-three', cleanslugowner: 'acme', cleanslugproject: 'image-three' };
  const four = { modelid: '1988', title: 'Image Four', slugowner: 'acme', slugproject: 'image-four', cleanslugowner: 'acme', cleanslugproject: 'image-four' };
  const answer = {
    result: true,
    errors: [],
    retiring: [],
    pricechanges: [
      {
        ...one, id: '70', effectivetime: AT, status: 'scheduled', percent: null, direction: 'increase',
        prices: [{ inputs: {}, priceMethod: 'per-run', from: { price: 0.013 }, to: { price: 0.02 } }],
      },
      {
        ...two, id: '71', effectivetime: AT, status: 'scheduled', percent: -10, direction: 'increase',
        prices: [{ inputs: {}, priceMethod: 'per-run', from: { price: 0.028 }, to: { price: 0.03 } }],
      },
      {
        ...three, id: '72', effectivetime: AT, status: 'scheduled', percent: null, direction: 'mixed',
        prices: [
          { inputs: { resolution: '720p' }, priceMethod: 'per-run', from: { price: 0.3 }, to: { price: 0.4 } },
          { inputs: { resolution: '1080p' }, priceMethod: 'per-run', from: { price: 0.6 }, to: { price: 0.5 } },
        ],
      },
      {
        ...four, id: '73', effectivetime: AT - 5 * DAY, status: 'applied', percent: null, direction: 'decrease',
        prices: [{ inputs: {}, priceMethod: 'per-run', from: { price: 0.05 }, to: { price: 0.04 } }],
      },
    ],
  };
  await withClient({ modelChanges: async () => answer }, async client => {
    const result = await client.callTool({ name: 'list_model_changes', arguments: {} });
    const text = result.content[0].text;
    assert.ok(text.includes('- **Image One** (`acme/image-one`): new prices from 2026-12-12 15:00 UTC (up)\n'), text);
    assert.ok(text.includes('- **Image Two** (`acme/image-two`): new prices from 2026-12-12 15:00 UTC (up)\n'), 'a percent the prices did not move by is left out');
    assert.ok(text.includes('- **Image Three** (`acme/image-three`): new prices from 2026-12-12 15:00 UTC\n'), text);
    assert.ok(text.includes('- **Image Four** (`acme/image-four`): new prices since 2026-12-07 15:00 UTC (down)\n'), text);
    assert.ok(text.includes('  - $0.028 → $0.03 per run'), text);
    assert.doesNotMatch(text, /%/, 'no percent is shown');
  });
});

test('model narrows the list to one model, by its owner/model in any case', async () => {
  await withClient({ modelChanges: async () => ANSWER }, async client => {
    const one = await client.callTool({ name: 'list_model_changes', arguments: { model: 'Alibaba/Qwen-4-35B-A3B' } });
    assert.match(one.content[0].text, /^## Model Changes: `Alibaba\/Qwen-4-35B-A3B`/);
    assert.equal(one.structuredContent.priceChanges.length, 0);
    assert.deepEqual(one.structuredContent.retiring.map(entry => entry.model), ['alibaba/qwen-4-35b-a3b']);

    const both = await client.callTool({ name: 'list_model_changes', arguments: { model: 'acme/pixel' } });
    assert.equal(both.structuredContent.priceChanges.length, 1);
    assert.equal(both.structuredContent.retiring.length, 1);

    const none = await client.callTool({ name: 'list_model_changes', arguments: { model: 'google/veo3-1' } });
    assert.equal(none.isError, undefined);
    assert.ok(none.content[0].text.includes('No price change or retirement is scheduled for `google/veo3-1`, and its prices did not change in the last 90 days.'));
    assert.deepEqual(none.structuredContent, { priceChanges: [], retiring: [] });

    const bad = await client.callTool({ name: 'list_model_changes', arguments: { model: 'veo3-1' } });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /`model` must be owner\/model/);
  });
});

test('an empty list says so, and a refusal comes back as an error', async () => {
  await withClient({ modelChanges: async () => ({ result: true, errors: [], retiring: [], pricechanges: [] }) }, async client => {
    const result = await client.callTool({ name: 'list_model_changes', arguments: {} });
    assert.ok(result.content[0].text.includes('No price change or retirement is scheduled, and no price changed in the last 90 days.'));
  });
  await withClient({ modelChanges: async () => ({ result: false, errors: [{ message: 'The list of model changes could not be read, please try again.' }], retiring: [], pricechanges: [] }) }, async client => {
    const result = await client.callTool({ name: 'list_model_changes', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /could not be read, please try again/);
  });
});

test('the client posts an empty body to /Tool/Changes', async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init.body });
    return new Response(JSON.stringify(ANSWER), { status: 200 });
  };
  try {
    const client = new WiroClient({ apiKey: 'key' });
    const answer = await client.modelChanges();
    assert.equal(answer.retiring.length, 2);
    assert.match(calls[0].url, /\/Tool\/Changes$/);
    assert.equal(calls[0].body, '{}');
  } finally {
    globalThis.fetch = original;
  }
});

test('a price the run works out is listed by the percent it moves, with its new rates, before the fixed prices', async () => {
  const seed = { modelid: '1920', title: 'Seed 2.1 Turbo Uncensored', slugowner: 'bytedance', slugproject: 'seed-v2-1-turbo-uncensored', cleanslugowner: 'bytedance', cleanslugproject: 'seed-v2-1-turbo-uncensored' };
  const wan = { modelid: '1972', title: 'Wan 3.0 Uncensored', slugowner: 'wiro-partners', slugproject: 'wan-3-0-uncensored', cleanslugowner: 'wiro-partners', cleanslugproject: 'wan-3-0-uncensored' };
  const live = { modelid: '2095', title: 'Live Voice', slugowner: 'alibaba', slugproject: 'live-voice', cleanslugowner: 'alibaba', cleanslugproject: 'live-voice' };
  const answer = {
    result: true,
    errors: [],
    retiring: [],
    pricechanges: [
      {
        ...seed, id: '80', effectivetime: AT, status: 'scheduled', percent: 25, direction: 'increase', prices: [],
        rates: [{ inputs: {}, priceMethod: 'reported-price', percent: 25, note: 'Input: $0.625 per million tokens. Output: $3.125 per million tokens.' }],
      },
      {
        ...wan, id: '81', effectivetime: AT, status: 'scheduled', percent: 25, direction: 'increase',
        prices: [{ inputs: { resolution: '480p' }, priceMethod: 'per-run', from: { price: 0.25 }, to: { price: 0.31 } }],
        rates: [{ inputs: { resolution: '1080p' }, priceMethod: 'reported-price', percent: 25 }],
      },
      {
        ...live, id: '82', effectivetime: AT - DAY, status: 'applied', percent: -10, direction: 'decrease', prices: [],
        rates: [{ inputs: {}, priceMethod: 'per-realtime-turn', percent: -10 }],
      },
      // An older Wiro answers without rates.
      { ...video, id: '83', effectivetime: AT, status: 'scheduled', percent: 20, direction: 'increase', prices: [{ inputs: {}, priceMethod: 'per-run', from: { price: 0.3 }, to: { price: 0.36 } }] },
    ],
  };
  await withClient({ modelChanges: async () => answer }, async client => {
    const result = await client.callTool({ name: 'list_model_changes', arguments: {} });
    assert.equal(result.isError, undefined);
    const text = result.content[0].text;
    assert.ok(text.includes('- **Seed 2.1 Turbo Uncensored** (`bytedance/seed-v2-1-turbo-uncensored`): new prices from 2026-12-12 15:00 UTC (+25%)\n  - the price set when the run ends goes up by 25% (new rates: Input: $0.625 per million tokens. Output: $3.125 per million tokens.)'), text);
    assert.ok(text.includes('(+25%)\n  - resolution 1080p: the price set when the run ends goes up by 25%\n  - resolution 480p: $0.25 → $0.31 per run'), 'the rate comes before the fixed prices');
    assert.ok(text.includes('new prices since 2026-12-11 15:00 UTC (-10%)\n  - the price per conversation turn goes down by 10%'), text);
    assert.doesNotMatch(text, /reported-price|per-realtime-turn/, 'no method id reaches the text');
    const data = result.structuredContent;
    const byModel = Object.fromEntries(data.priceChanges.map(change => [change.model, change]));
    assert.deepEqual(byModel['bytedance/seed-v2-1-turbo-uncensored'].rates, [{ settings: '', unit: 'set when the run ends', percent: 25, note: 'Input: $0.625 per million tokens. Output: $3.125 per million tokens.' }]);
    assert.deepEqual(byModel['wiro-partners/wan-3-0-uncensored'].rates, [{ settings: 'resolution 1080p', unit: 'set when the run ends', percent: 25 }]);
    assert.deepEqual(byModel['alibaba/live-voice'].rates, [{ settings: '', unit: 'per conversation turn', percent: -10 }]);
    assert.deepEqual(byModel['wiro/uncensored-video'].rates, [], 'an answer without rates lists none');
  });
});
