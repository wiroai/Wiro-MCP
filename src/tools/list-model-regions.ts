import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import type { ModelRegion, ModelRegionModel } from '../types.js';
import { modelRegionsOutputSchema, strictInput } from './schemas.js';

// Where each model runs: the regions, and the models in them by region, category and search. The same list is on
// wiro.ai/product/model-regions, and a search finds the same models on both.

const PROVIDER_NOTE = 'the region of the provider\'s API that Wiro calls; the provider may run a request elsewhere';

/** owner/model, as runs and the other tools name a model. */
function slugOf(model: ModelRegionModel): string {
  return `${model.cleanslugowner || model.slugowner}/${model.cleanslugproject || model.slugproject}`;
}

/** Lower case, without accents, a space for every sign and between letters and digits: "GPT-5.6" reads "gpt 5 6". */
function plain(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/(\p{L})(?=\p{N})|(\p{N})(?=\p{L})/gu, '$& ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function wordsOf(search: string): string[] {
  return search.split(/\s+/).map(plain).filter(Boolean);
}

/**
 * Every word is in the text from where a word of it starts ("ai" is not in "chain"); one of four signs or more is found
 * anywhere, spaces or not ("video" in HunyuanVideo).
 */
function hasWords(text: string, words: string[]): boolean {
  return words.every(word => {
    const joined = word.replaceAll(' ', '');
    return ` ${text}`.includes(` ${word}`) || (joined.length > 3 && text.replaceAll(' ', '').includes(joined));
  });
}

/** "EU South 1 (Madrid, Spain)"; the name alone when the region has no place. */
function regionText(region: ModelRegion): string {
  return region.location ? `${region.name} (${region.location})` : region.name;
}

/** The region with this id, else every region whose id, name or place has the words: "us" is each region in the US. */
function regionsNamed(wanted: string, regions: ModelRegion[]): ModelRegion[] {
  const id = wanted.toLowerCase();
  const exact = regions.filter(region => region.id === id);
  if (exact.length) return exact;
  const words = plain(wanted).split(' ').filter(Boolean);
  if (!words.length) return [];
  return regions.filter(region => {
    const own = new Set(plain(`${region.id} ${region.name} ${region.location ?? ''}`).split(' '));
    return words.every(word => own.has(word));
  });
}

const modelCount = (count: number): string => (count === 1 ? '1 model' : `${count} models`);

/** The regions with their counts, Wiro's own servers first. */
function regionLines(regions: ModelRegion[], counts: Map<string, number>): string[] {
  const group = (title: string, hostedby: ModelRegion['hostedby']): string[] => {
    const rows = regions.filter(region => region.hostedby === hostedby);
    return rows.length ? ['', title, '', ...rows.map(region => `- \`${region.id}\`: ${regionText(region)}, ${modelCount(counts.get(region.id) ?? 0)}`)] : [];
  };
  return [
    ...group('### Servers that Wiro operates', 'wiro'),
    ...group(`### Model providers (${PROVIDER_NOTE})`, 'provider'),
  ];
}

/** What the regions named in a list of models are: on Wiro's own servers, or at a provider. */
function hostLines(regions: ModelRegion[]): string[] {
  const names = (hostedby: ModelRegion['hostedby']): string => regions.filter(region => region.hostedby === hostedby).map(region => region.name).join(', ');
  const own = names('wiro');
  const provider = names('provider');
  return [
    ...(own ? [`On servers that Wiro operates: ${own}.`] : []),
    ...(provider ? [`At the model's provider: ${provider}. It is ${PROVIDER_NOTE}.`] : []),
  ];
}

function errorResult(text: string) {
  return { content: [{ type: 'text' as const, text: `## Error\n\n${text}` }], isError: true };
}

export function registerListModelRegions(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'list_model_regions',
    {
      title: 'List Wiro model regions',
      description: 'List where Wiro\'s models run. Without an argument: the regions, with how many models each has. With '
        + '`region`, `category` or `search`: the models that match, each with its regions. A region is one of the places '
        + 'where Wiro operates servers or, for a model provider\'s model, the region of the provider\'s API that Wiro '
        + 'calls; the provider may run a request elsewhere. It does not say where data is kept. Free; runs nothing.',
      inputSchema: strictInput({
        region: z.string().max(60).optional()
          .describe('A region\'s id as this tool lists it, such as "eu-south1", or a word of its name or place, such as "Istanbul", "Frankfurt" or "US" (every region in the US).'),
        category: z.string().max(60).optional()
          .describe('Only models with this category, as in search_models, such as "text-to-video".'),
        search: z.string().max(100).optional()
          .describe('Only models with these words in their name, title or categories, such as "flux" or, for one model, "google/veo3-1".'),
        start: z.number().int().min(0).default(0).describe('Pagination offset (default 0).'),
        limit: z.number().int().min(1).max(200).default(50).describe('Maximum models (default 50, max 200).'),
      }),
      outputSchema: modelRegionsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ region, category, search, start, limit }, extra) => {
      try {
        const answer = await client.modelRegions(extra?.signal);
        if (!answer.result) {
          return errorResult(answer.errors?.map(error => error.message).join(', ') || 'The list of model regions could not be read.');
        }
        const regions = answer.regions ?? [];
        const wantedRegion = region?.trim() || '';
        const wantedCategory = category?.trim().toLowerCase().replace(/[\s_]+/g, '-') || '';
        const words = wordsOf(search ?? '');
        const picked = wantedRegion ? regionsNamed(wantedRegion, regions) : regions;
        if (wantedRegion && !picked.length) {
          return errorResult(`No region is called "${wantedRegion}". Use one of: ${regions.map(own => `${own.id} (${regionText(own)})`).join(', ')}.`);
        }

        // What the category and the search leave, before the region: each region's count is of these, as on the page.
        const found = (answer.models ?? []).filter(model =>
          (!wantedCategory || model.categories.includes(wantedCategory))
          && hasWords(plain([slugOf(model), model.slugowner, model.slugproject, model.title, ...model.categories].join(' ')), words));
        const counts = new Map(regions.map(own => [own.id, found.filter(model => model.regions.includes(own.id)).length]));
        const pickedIds = new Set(picked.map(own => own.id));
        const matching = found.filter(model => model.regions.some(id => pickedIds.has(id)));
        const narrowed = Boolean(wantedRegion || wantedCategory || words.length);
        const models = narrowed ? matching.slice(start, start + limit) : [];
        const nextStart = narrowed && start + models.length < matching.length && models.length ? start + models.length : null;

        const lines = ['## Model Regions'];
        if (!narrowed) {
          lines.push(...regionLines(regions, counts), '', `${modelCount(matching.length)} in all; one that runs in several regions counts in each. Give \`region\`, \`category\` or \`search\` to list models.`);
        } else if (!matching.length) {
          lines.push('', 'No model matches.', ...(found.length ? regionLines(regions.filter(own => counts.get(own.id)), counts) : []));
        } else {
          const shown = regions.filter(own => models.some(model => model.regions.includes(own.id)));
          lines.push('', `### Models (${matching.length})`, '');
          for (const model of models) {
            const own = regions.filter(item => model.regions.includes(item.id));
            lines.push(`- **${model.title || slugOf(model)}** (\`${slugOf(model)}\`): ${own.map(regionText).join(', ')}`);
          }
          if (!models.length) lines.push(`There are ${matching.length}; \`start\` ${start} is past the last one.`);
          lines.push('', ...hostLines(shown));
          if (nextStart !== null) lines.push(`Showing ${start + 1} to ${start + models.length} of ${matching.length}. For the next ones, call again with \`start\` ${nextStart}.`);
        }

        return {
          content: [{ type: 'text' as const, text: lines.join('\n').trimEnd() }],
          structuredContent: {
            regions: regions.map(own => ({
              region: own.id,
              name: own.name,
              location: own.location,
              hostedBy: own.hostedby,
              models: counts.get(own.id) ?? 0,
            })),
            total: matching.length,
            models: models.map(model => ({ model: slugOf(model), title: model.title || slugOf(model), categories: model.categories, regions: model.regions })),
            nextStart,
          },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );
}
