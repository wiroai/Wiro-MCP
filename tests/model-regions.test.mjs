import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../dist/server.js';
import { WiroClient } from '../dist/client.js';

// list_model_regions reads Wiro's public list of where each model runs (/Tool/Regions): the regions, and the models in
// them by region, category and search.

const region = (id, name, location, hostedby, total) => ({ id, name, location, hostedby, total });
const model = (slug, title, categories, regions) => {
  const [slugowner, slugproject] = slug.split('/');
  return { modelid: slug, title, slugowner, slugproject, cleanslugowner: slugowner.toLowerCase(), cleanslugproject: slugproject.toLowerCase(), categories, regions };
};

const ANSWER = {
  result: true,
  errors: [],
  total: 6,
  regions: [
    region('ist', 'Istanbul', 'Türkiye', 'wiro', 2),
    region('eu-south1', 'EU South 1', 'Madrid, Spain', 'wiro', 2),
    region('provider-us', 'US', 'United States', 'provider', 1),
    region('provider-us-central1', 'US Central 1', 'Iowa, United States', 'provider', 2),
    region('provider-others', 'Other Regions', null, 'provider', 1),
  ],
  models: [
    model('google/Gemini-Live', 'Gemini Live Voice Model', ['speech-to-speech'], ['provider-us-central1', 'provider-others']),
    model('google/veo3-1', 'Veo 3.1', ['text-to-video', 'image-to-video'], ['provider-us-central1']),
    model('tencent/HunyuanVideo-1.5', 'HunyuanVideo 1.5', ['text-to-video'], ['eu-south1']),
    model('google/transcribe', 'Transcribe', ['speech-to-text'], ['provider-us']),
    model('wiro/video-trim', 'Video Trim', ['video-to-video'], ['ist', 'eu-south1']),
    model('alibaba/qwen-4', 'Qwen 4', ['llm'], ['ist']),
  ],
};

const open = [];
after(() => Promise.all(open.map(end => end.close())));

// A server for one answer, its tools listed first so that the client checks each result against the output schema.
async function connect(answer, options) {
  const server = createMcpServer({ modelRegions: async () => answer }, options);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  open.push(client, server);
  const { tools } = await client.listTools();
  return {
    tool: tools.find(candidate => candidate.name === 'list_model_regions'),
    call: args => client.callTool({ name: 'list_model_regions', arguments: args }),
  };
}

const { tool, call } = await connect(ANSWER);

const slugs = result => result.structuredContent.models.map(entry => entry.model);

test('it is a free read in the models group, and says what a provider\'s region means', async () => {
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['region', 'category', 'search', 'start', 'limit']);
  assert.match(tool.description, /the region of the provider's API that Wiro calls; the provider may run a request elsewhere/);
  assert.match(tool.description, /It does not say where data is kept/);
  assert.equal((await connect(ANSWER, { toolsets: ['agents'] })).tool, undefined, 'only the models group has it');
});

test('without an argument it lists the regions with their counts and no model', async () => {
  const result = await call({});
  assert.equal(result.isError, undefined);
  assert.equal(result.content[0].text, [
    '## Model Regions',
    '',
    '### Servers that Wiro operates',
    '',
    '- `ist`: Istanbul (Türkiye), 2 models',
    '- `eu-south1`: EU South 1 (Madrid, Spain), 2 models',
    '',
    '### Model providers (the region of the provider\'s API that Wiro calls; the provider may run a request elsewhere)',
    '',
    '- `provider-us`: US (United States), 1 model',
    '- `provider-us-central1`: US Central 1 (Iowa, United States), 2 models',
    '- `provider-others`: Other Regions, 1 model',
    '',
    '6 models in all; one that runs in several regions counts in each. Give `region`, `category` or `search` to list models.',
  ].join('\n'));
  assert.deepEqual(result.structuredContent.regions[4], { region: 'provider-others', name: 'Other Regions', location: null, hostedBy: 'provider', models: 1 });
  assert.equal(result.structuredContent.total, 6);
  assert.deepEqual([slugs(result), result.structuredContent.nextStart], [[], null]);
});

test('a region is its id, or a word of its name or place', async () => {
  for (const [wanted, expected] of [
    ['ist', ['wiro/video-trim', 'alibaba/qwen-4']],
    ['Istanbul', ['wiro/video-trim', 'alibaba/qwen-4']],
    ['turkiye', ['wiro/video-trim', 'alibaba/qwen-4']],
    ['EU South 1', ['tencent/hunyuanvideo-1.5', 'wiro/video-trim']],
    ['provider-us', ['google/transcribe']],
    ['US', ['google/gemini-live', 'google/veo3-1', 'google/transcribe']],
    ['Iowa', ['google/gemini-live', 'google/veo3-1']],
  ]) {
    assert.deepEqual(slugs(await call({ region: wanted })), expected, wanted);
  }
  const result = await call({ region: 'Mars' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No region is called "Mars"\. Use one of: ist \(Istanbul \(Türkiye\)\), eu-south1/);
  assert.equal((await call({ region: '?!' })).isError, true);
});

test('the category and the search narrow the models, and the counts follow them in every region', async () => {
  const video = await call({ category: 'Text to Video' });
  assert.deepEqual(slugs(video), ['google/veo3-1', 'tencent/hunyuanvideo-1.5']);
  assert.deepEqual(video.structuredContent.regions.map(own => own.models), [0, 1, 0, 1, 0]);
  assert.equal(video.content[0].text, [
    '## Model Regions',
    '',
    '### Models (2)',
    '',
    '- **Veo 3.1** (`google/veo3-1`): US Central 1 (Iowa, United States)',
    '- **HunyuanVideo 1.5** (`tencent/hunyuanvideo-1.5`): EU South 1 (Madrid, Spain)',
    '',
    'On servers that Wiro operates: EU South 1.',
    'At the model\'s provider: US Central 1. It is the region of the provider\'s API that Wiro calls; the provider may run a request elsewhere.',
  ].join('\n'));
  for (const [search, expected] of [
    ['google/veo3-1', ['google/veo3-1']],
    ['veo 3.1', ['google/veo3-1']],
    ['qwen4', ['alibaba/qwen-4']],
    ['hunyuan video', ['tencent/hunyuanvideo-1.5']],
    ['live voice', ['google/gemini-live']],
  ]) {
    assert.deepEqual(slugs(await call({ search })), expected, search);
  }
  const both = await call({ region: 'eu-south1', category: 'text-to-video', search: 'video' });
  assert.deepEqual(slugs(both), ['tencent/hunyuanvideo-1.5']);
});

test('nothing found in a region says where the same search finds something', async () => {
  const result = await call({ region: 'ist', search: 'veo' });
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /^## Model Regions\n\nNo model matches\.\n/);
  assert.match(result.content[0].text, /- `provider-us-central1`: US Central 1 \(Iowa, United States\), 1 model$/);
  assert.doesNotMatch(result.content[0].text, /`ist`/);
  assert.equal((await call({ search: 'no such model' })).content[0].text, '## Model Regions\n\nNo model matches.');
});

test('a long list comes in pages', async () => {
  const long = await connect({ ...ANSWER, models: Array.from({ length: 60 }, (_, index) => model(`acme/model-${index}`, `Model ${index}`, ['llm'], ['ist'])) });
  const page = await long.call({ region: 'ist' });
  assert.equal(slugs(page).length, 50);
  assert.equal(page.structuredContent.nextStart, 50);
  assert.match(page.content[0].text, /Showing 1 to 50 of 60\. For the next ones, call again with `start` 50\.$/);
  const last = await long.call({ region: 'ist', start: 50 });
  assert.deepEqual([slugs(last).length, last.structuredContent.nextStart], [10, null]);
  const past = await long.call({ region: 'ist', start: 90 });
  assert.deepEqual([slugs(past), past.structuredContent.nextStart], [[], null]);
  assert.match(past.content[0].text, /There are 60; `start` 90 is past the last one\./);
});

test('a list Wiro could not read is an error in Wiro\'s words', async () => {
  const broken = await connect({ result: false, errors: [{ message: 'The list of model regions could not be read, please try again.' }], total: 0, regions: [], models: [] });
  const result = await broken.call({});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /could not be read, please try again/);
});

test('the client posts an empty body to /Tool/Regions', async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init.body });
    return new Response(JSON.stringify(ANSWER), { status: 200 });
  };
  try {
    const answer = await new WiroClient({ apiKey: 'key' }).modelRegions();
    assert.equal(answer.models.length, 6);
    assert.match(calls[0].url, /\/Tool\/Regions$/);
    assert.equal(calls[0].body, '{}');
  } finally {
    globalThis.fetch = original;
  }
});
